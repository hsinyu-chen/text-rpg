import type { S3Client, S3ServiceException } from '@aws-sdk/client-s3';

/** How long a server may take to begin its answer; a NAS whose disks sleep needs a good part of it to wake. */
const ANSWER_LIMIT_MS = 30_000;
/** An upload slower than this counts as stuck. Low because a snapshot sends several over the same line at once. */
const SLOWEST_UPLOAD_BYTES_PER_SECOND = 32 * 1024;

type RequestHandler = S3Client['config']['requestHandler'];

/** The server did not begin to answer in time. The SDK's retries leave it alone: another wait as long would tell the user no more. */
export class S3NoAnswerError extends Error {
    override readonly name = 'S3NoAnswerError';
}

/** Aborts each request of `handler` that gets no answer in time and fails it with an {@link S3NoAnswerError} saying what `describe` makes of the seconds waited. */
export function limitWaiting(handler: RequestHandler, describe: (seconds: number) => string): void {
    const handle = handler.handle.bind(handler);
    handler.handle = async (request, options) => {
        const uploadSeconds = Number(request.headers['content-length'] ?? 0) / SLOWEST_UPLOAD_BYTES_PER_SECOND;
        const limitMs = ANSWER_LIMIT_MS + Math.ceil(uploadSeconds) * 1000;
        const limit = new AbortController();
        const timer = setTimeout(() => limit.abort(), limitMs);
        try {
            // No command is sent with an abort signal of its own, so this one takes the place of none.
            return await handle(request, { ...options, abortSignal: limit.signal });
        } catch (e: unknown) {
            throw limit.signal.aborted ? new S3NoAnswerError(describe(limitMs / 1000)) : e;
        } finally {
            clearTimeout(timer);
        }
    };
}

/**
 * Has `error` say what `describe` makes of the HTTP status when the server answered without a reason the SDK can read, such as a
 * proxy's web page. The error stays the same object, which its status and class are read from.
 */
export function describeUnexplained(error: unknown, Refusal: typeof S3ServiceException, describe: (status: number) => string): void {
    // The browser's own errors, such as a connection lost while the body is read, say what happened, and a `DOMException` has no message to set.
    if (!(error instanceof Error) || error instanceof TypeError || error instanceof DOMException) return;
    const status = (error as Partial<S3ServiceException>).$metadata?.httpStatusCode;
    if (status === undefined || (error instanceof Refusal && error.message !== 'UnknownError')) return;
    error.message = describe(status);
}
