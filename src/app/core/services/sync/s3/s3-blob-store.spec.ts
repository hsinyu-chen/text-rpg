import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { WINDOW } from '@app/core/tokens/window.token';
import { KVStore } from '../../kv/kv-store';
import { InMemoryKVStore } from '../../../testing/in-memory-kv-store';
import { S3BlobStore } from './s3-blob-store';
import { S3ClientService } from './s3-client.service';
import { S3ConfigService } from './s3-config.service';

type AwsSdk = typeof import('@aws-sdk/client-s3');

const PREFIX = 'spec-prefix/';
const SDK_LOAD_TIMEOUT_MS = 30_000;

let sdk: AwsSdk;

// The SDK's first dynamic import can take longer than a test's timeout under a full suite's load; later imports hit the module cache.
beforeAll(async () => {
    sdk = await import('@aws-sdk/client-s3');
}, SDK_LOAD_TIMEOUT_MS);

describe('S3BlobStore looking for an object', () => {
    let store: S3BlobStore;
    let client: S3ClientService;

    const answerWith = (answer: (command: unknown) => unknown) =>
        vi.spyOn(client.getClient(), 'send').mockImplementation(async (command: unknown) => answer(command));
    const s3Error = (name: string, httpStatusCode: number) => new sdk.S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode } });

    beforeEach(async () => {
        TestBed.configureTestingModule({
            providers: [
                { provide: KVStore, useValue: new InMemoryKVStore() },
                { provide: WINDOW, useValue: { location: { origin: 'http://localhost' } } },
            ],
        });
        TestBed.inject(S3ConfigService).save({
            endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'spec-bucket', prefix: PREFIX,
            accessKeyId: 'spec-access', secretAccessKey: 'spec-secret', forcePathStyle: true,
        });
        client = TestBed.inject(S3ClientService);
        await client.initAsync();
        store = TestBed.inject(S3BlobStore);
    });

    it('adds a CORS rule first on a bucket whose rules leave this origin out', async () => {
        let allowed = false;
        answerWith(command => {
            if (command instanceof sdk.GetBucketCorsCommand) throw s3Error('NoSuchCORSConfiguration', 404);
            if (command instanceof sdk.PutBucketCorsCommand) allowed = true;
            else if (!allowed) throw new TypeError('Failed to fetch');
            return { Contents: [{ Key: `${PREFIX}location.json` }] };
        });

        await expect(store.exists('location.json')).resolves.toBe(true);
    });

    it.each([
        ['is not there', [], false],
        ['is there', ['location.json'], true],
        ['is not there, only one whose name begins with its own', ['location.json.bak'], false],
    ])('tells with a key that may list only under the prefix that it %s', async (_what, names, there) => {
        vi.spyOn(client, 'ensureCorsApplied').mockResolvedValue(true);
        answerWith(command => {
            if (command instanceof sdk.HeadObjectCommand) throw s3Error('Forbidden', 403);
            return { Contents: names.map(name => ({ Key: PREFIX + name })) };
        });

        await expect(store.exists('location.json')).resolves.toBe(there);
    });
});
