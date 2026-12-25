import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { describeUnexplained, limitWaiting } from './s3-request.util';

type RequestHandler = S3Client['config']['requestHandler'];

describe('limitWaiting', () => {
    /** The signal each request went out with. */
    let signals: AbortSignal[];
    let answer: (value: unknown) => void;
    let fail: (error: unknown) => void;
    let send: (bytes: number) => Promise<unknown>;

    beforeEach(() => {
        vi.useFakeTimers();
        signals = [];
        const handler = {
            handle: (_request: unknown, options: { abortSignal: AbortSignal }) => new Promise((resolve, reject) => {
                signals.push(options.abortSignal);
                answer = resolve;
                fail = reject;
                options.abortSignal.addEventListener('abort', () => reject(new Error('Request aborted')));
            }),
        } as unknown as RequestHandler;
        limitWaiting(handler, seconds => `waited ${seconds}`);
        send = bytes => handler.handle({ headers: bytes ? { 'content-length': String(bytes) } : {} } as never);
    });

    afterEach(() => vi.useRealTimers());

    it.each<[string, number, number]>([
        ['a request without a body', 0, 30],
        ['a small upload', 1000, 31],
        ['a large upload', 8 * 1024 * 1024, 286],
    ])('aborts %s that gets no answer in time and says how long it waited', async (_what, bytes, seconds) => {
        const outcome = send(bytes).catch((e: unknown) => e);

        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
        expect(signals[0].aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(signals[0].aborted).toBe(true);
        await expect(outcome).resolves.toMatchObject({ name: 'S3NoAnswerError', message: `waited ${seconds}` });
    });

    it('leaves an answered request alone, whose body may take as long as it needs', async () => {
        const outcome = send(0);
        answer('response');

        await expect(outcome).resolves.toBe('response');
        await vi.advanceTimersByTimeAsync(600_000);
        expect(signals[0].aborted).toBe(false);
    });

    it('leaves another failure of the request as it is', async () => {
        const failure = new TypeError('Failed to fetch');
        const outcome = send(0);
        fail(failure);

        await expect(outcome).rejects.toBe(failure);
    });
});

describe('describeUnexplained', () => {
    class Refusal extends Error {}

    it.each<[string, Error, string]>([
        ['an answer that is no S3 answer', new Error('char \'<\' is not expected'), 'status 200'],
        ['a refusal without a reason', new Refusal('UnknownError'), 'status 200'],
        ['a refusal with one', new Refusal('Access Denied.'), 'Access Denied.'],
        ['a connection lost while the body was read', new TypeError('network error'), 'network error'],
        ['a body whose reading was stopped', new DOMException('stopped', 'AbortError'), 'stopped'],
    ])('leaves the right message on %s', (_what, error, message) => {
        Object.assign(error, { $metadata: { httpStatusCode: 200 } });

        describeUnexplained(error, Refusal as unknown as typeof S3ServiceException, status => `status ${status}`);

        expect(error.message).toBe(message);
    });
});
