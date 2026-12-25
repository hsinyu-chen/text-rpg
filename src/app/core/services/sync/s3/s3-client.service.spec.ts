import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { CORSRule, S3Client } from '@aws-sdk/client-s3';
import { WINDOW } from '@app/core/tokens/window.token';
import { KVStore } from '../../kv/kv-store';
import { InMemoryKVStore } from '../../../testing/in-memory-kv-store';
import type { S3Config } from '../sync.types';
import { S3ClientService } from './s3-client.service';
import { S3ConfigService } from './s3-config.service';

type AwsSdk = typeof import('@aws-sdk/client-s3');

const ORIGIN = 'https://127.0.0.1:4700';
const SDK_LOAD_TIMEOUT_MS = 30_000;
const CONFIG: S3Config = {
    endpoint: 'https://s3.example.test',
    region: 'us-east-1',
    bucket: 'spec-bucket',
    accessKeyId: 'spec-access',
    secretAccessKey: 'spec-secret',
    forcePathStyle: true,
};

let sdk: AwsSdk;

// The SDK's first dynamic import can take longer than a test's timeout under a full suite's load; later imports hit the module cache.
beforeAll(async () => {
    sdk = await import('@aws-sdk/client-s3');
}, SDK_LOAD_TIMEOUT_MS);

/** The real client service over `config`, in English, on {@link ORIGIN}. */
async function setup(config: S3Config = CONFIG): Promise<{ service: S3ClientService; client: S3Client }> {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
        providers: [
            { provide: KVStore, useValue: new InMemoryKVStore({ app_interface_language: 'en' }) },
            { provide: WINDOW, useValue: { location: { origin: ORIGIN } } },
        ],
    });
    TestBed.inject(S3ConfigService).save(config);
    const service = TestBed.inject(S3ClientService);
    await service.initAsync();
    return { service, client: service.getClient() };
}

describe('S3ClientService requests that get no response', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('fail with a TypeError whose message names CORS and this origin, the browser\'s error as its cause', async () => {
        const { client } = await setup();
        const blocked = new TypeError('Failed to fetch');
        vi.spyOn(client.config.requestHandler, 'handle').mockRejectedValue(blocked);

        const error = await client.send(new sdk.HeadBucketCommand({ Bucket: CONFIG.bucket })).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(TypeError);
        expect((error as TypeError).message).toMatch(/^Failed to fetch — No response arrived: .*CORS.*https:\/\/127\.0\.0\.1:4700.*"Other allowed origins"/);
        expect((error as TypeError).cause).toBe(blocked);
    });

    it('leave any other failure as it is', async () => {
        const { client } = await setup();
        const failure = new Error('socket hang up');
        vi.spyOn(client.config.requestHandler, 'handle').mockRejectedValue(failure);

        await expect(client.send(new sdk.HeadBucketCommand({ Bucket: CONFIG.bucket }))).rejects.toBe(failure);
    });
});

/** Has every client made from now on send its requests to `answer` instead of a server. */
function serve(answer: (request: { query: Record<string, string> }, options: { abortSignal: AbortSignal }) => Promise<unknown>): Mock {
    const handler = Object.getPrototypeOf(new sdk.S3Client({ region: 'us-east-1' }).config.requestHandler) as { handle: typeof answer };
    return vi.spyOn(handler, 'handle').mockImplementation(answer);
}

describe('S3ClientService requests the server does not answer', () => {
    let asked: Mock;

    beforeEach(() => {
        vi.restoreAllMocks();
        asked = serve((_request, { abortSignal }) => new Promise((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => reject(new Error('aborted')));
        }));
    });

    afterEach(() => vi.useRealTimers());

    it.each<[string, (service: S3ClientService) => Promise<unknown>]>([
        ['a listing', service => service.getClient().send(new sdk.ListObjectsV2Command({ Bucket: CONFIG.bucket }))],
        ['the CORS rules, which a sync reads first', service => service.ensureCorsApplied()],
        ['a test of the settings', service => service.testConfig(CONFIG)],
    ])('%s: one request, then the reason', async (_what, ask) => {
        const { service } = await setup();
        vi.useFakeTimers();

        const outcome = ask(service).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(30_000);

        await expect(outcome).resolves.toMatchObject({ message: 'No answer from the server after 30 seconds.' });
        expect(asked).toHaveBeenCalledOnce();
    });

    it('asks for the CORS rules again next time', async () => {
        const { service } = await setup();
        vi.useFakeTimers();
        for (const times of [1, 2]) {
            const outcome = service.ensureCorsApplied().catch((e: unknown) => e);
            await vi.advanceTimersByTimeAsync(30_000);
            await expect(outcome).resolves.toBeInstanceOf(Error);
            expect(asked).toHaveBeenCalledTimes(times);
        }
    });
});

describe('S3ClientService requests the server refuses', () => {
    const answerWith = (statusCode: number, body: string) => serve(async () => ({ response: { statusCode, headers: {}, body: new TextEncoder().encode(body) } }));

    beforeEach(() => vi.restoreAllMocks());

    it('says the server\'s own reason when the settings are tested, which list under the prefix as a sync does', async () => {
        const { service } = await setup();
        const asked = answerWith(403, '<Error><Code>SignatureDoesNotMatch</Code><Message>Check your key.</Message></Error>');

        await expect(service.testConfig({ ...CONFIG, prefix: '/saves/' })).rejects.toMatchObject({ name: 'SignatureDoesNotMatch', message: 'Check your key.' });

        expect(asked.mock.calls[0][0].query).toMatchObject({ 'list-type': '2', prefix: 'saves/' });
    });

    it.each<[string, number, string]>([
        ['nothing', 404, ''],
        ['a proxy\'s web page', 413, '<html><head><title>413</title></head><body><center><h1>413</h1></center><hr></body></html>'],
    ])('names the status when the answer holds %s, and can still be told apart by it', async (_what, status, body) => {
        answerWith(status, body);
        const { client } = await setup();

        const error = await client.send(new sdk.GetObjectCommand({ Bucket: CONFIG.bucket, Key: 'k' })).catch((e: unknown) => e);

        expect((error as Error).message).toMatch(new RegExp(`^The server answered HTTP ${status} without a reason`));
        expect((error as { $metadata: { httpStatusCode: number } }).$metadata.httpStatusCode).toBe(status);
    });
});

describe('S3ClientService CORS rules', () => {
    const existing: CORSRule = { AllowedOrigins: [ORIGIN], AllowedMethods: ['GET'], ExposeHeaders: ['x-amz-meta-last-active'] };

    /** Answers GetBucketCors with `existing` and records the rules each PutBucketCors writes. */
    function answer(client: S3Client): CORSRule[][] {
        const written: CORSRule[][] = [];
        vi.spyOn(client, 'send').mockImplementation(async (command: unknown) => {
            if (command instanceof sdk.GetBucketCorsCommand) return { CORSRules: [existing] };
            if (command instanceof sdk.PutBucketCorsCommand) written.push(command.input.CORSConfiguration?.CORSRules ?? []);
            return {};
        });
        return written;
    }

    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('adds a rule for the configured extra origins the bucket does not allow, keeping its rule as it is', async () => {
        const { service, client } = await setup({ ...CONFIG, extraOrigins: [ORIGIN, 'tauri://localhost'] });
        const written = answer(client);

        await expect(service.ensureCorsApplied()).resolves.toBe(true);

        expect(written).toHaveLength(1);
        expect(written[0][0]).toBe(existing);
        expect(written[0].slice(1).map(rule => rule.AllowedOrigins)).toEqual([['tauri://localhost']]);
    });

    it('writes nothing when the bucket already allows this origin and exposes the header', async () => {
        const { service, client } = await setup();
        const written = answer(client);

        await expect(service.ensureCorsApplied()).resolves.toBe(true);

        expect(written).toEqual([]);
    });

    it('writes its first rule when the bucket has no CORS configuration', async () => {
        const { service, client } = await setup();
        const written = answer(client);
        vi.mocked(client.send).mockImplementationOnce(async () => {
            throw new sdk.S3ServiceException({ name: 'NoSuchCORSConfiguration', $fault: 'client', $metadata: { httpStatusCode: 404 } });
        });

        await expect(service.ensureCorsApplied()).resolves.toBe(true);

        expect(written.map(rules => rules.map(rule => rule.AllowedOrigins))).toEqual([[[ORIGIN]]]);
    });

    it('writes nothing over rules it could not read', async () => {
        const { service, client } = await setup();
        const written = answer(client);
        vi.mocked(client.send).mockImplementationOnce(async () => {
            throw new sdk.S3ServiceException({ name: 'AccessDenied', $fault: 'client', $metadata: { httpStatusCode: 403 } });
        });
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        await expect(service.ensureCorsApplied()).resolves.toBe(false);

        expect(written).toEqual([]);
    });
});
