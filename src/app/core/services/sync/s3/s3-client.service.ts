import { Injectable, inject } from '@angular/core';
import type {
    S3Client,
    GetBucketCorsCommandOutput
} from '@aws-sdk/client-s3';
import { I18nService } from '@app/core/i18n';
import { WINDOW } from '@app/core/tokens/window.token';
import { S3Config } from '../sync.types';
import { META_LAST_ACTIVE } from '../layout/sync-paths';
import { S3ConfigService } from './s3-config.service';
import { corsRulesToWrite, withCorsHint } from './s3-cors.util';
import { S3NoAnswerError, describeUnexplained, limitWaiting } from './s3-request.util';

type AwsSdk = typeof import('@aws-sdk/client-s3');

/** The configured path prefix as object keys start with it; empty without one. */
function keyPrefixOf({ prefix }: S3Config): string {
    return prefix ? prefix.replace(/^\/+|\/+$/g, '') + '/' : '';
}

/**
 * Owns the S3 client lifecycle: lazy SDK import, single-flight init,
 * config-fingerprint tracking, and one-shot CORS auto-apply. Lives
 * separate from S3SyncBackend so that:
 *   - The SyncBackend itself is a thin pass-through to BlobStore + Repos
 *     (no SDK chunk imported eagerly into the backend file).
 *   - BlobStore impl can ask `getClient() / getSdk()` without owning
 *     auth lifecycle.
 *   - PR4 (GenericSyncBackend) can take a `ClientLifecycle` strategy
 *     and S3ClientService satisfies that contract.
 */
@Injectable({ providedIn: 'root' })
export class S3ClientService {
    private readonly cfg = inject(S3ConfigService);
    private readonly win = inject(WINDOW);
    private readonly i18n = inject(I18nService);

    /** Lazily-imported AWS SDK module. `import type` only at top; runtime
     *  `import()` happens on first `initAsync()`. */
    private sdk: AwsSdk | null = null;
    private client: S3Client | null = null;
    private bucket = '';
    private prefix = '';
    private extraOrigins: readonly string[] = [];
    private corsAttempted = false;
    private corsOk = false;
    private fingerprint = '';
    private initPromise: Promise<void> | null = null;

    isReady(): boolean {
        return this.cfg.isConfigured();
    }

    isAuthenticated(): boolean {
        return true; // Stateless: SigV4 signs each request from creds.
    }

    async authenticate(): Promise<void> {
        // No-op; AWS SDK signs each request with provided creds.
    }

    configFingerprint(): string {
        const c = this.cfg.config();
        return c ? JSON.stringify(c) : '';
    }

    /**
     * Idempotent. First call dynamically imports the AWS SDK and builds
     * an S3Client; subsequent calls no-op unless the config fingerprint
     * changed (then rebuild + reset CORS-attempt cache).
     *
     * Single-flight: concurrent callers share the same in-flight init
     * promise so a second caller can't destroy a client a first caller
     * just constructed.
     */
    initAsync(): Promise<void> {
        if (this.initPromise) return this.initPromise;
        this.initPromise = this.doInit().finally(() => { this.initPromise = null; });
        return this.initPromise;
    }

    private async doInit(): Promise<void> {
        const c = this.cfg.config();
        if (!c) throw new Error('S3 backend is not configured.');
        const fp = JSON.stringify(c);
        if (this.client && this.fingerprint === fp) return;
        if (!this.sdk) this.sdk = await import('@aws-sdk/client-s3');
        // Tear down the previous client (releases keep-alive HTTP handler
        // + aborts pending requests) before swapping in one bound to new
        // creds; otherwise the old socket pool can leak across config
        // changes.
        this.client?.destroy();
        this.bucket = c.bucket;
        this.prefix = keyPrefixOf(c);
        this.extraOrigins = c.extraOrigins ?? [];
        this.client = this.createClient(this.sdk, c);
        this.fingerprint = fp;
        this.corsAttempted = false;
        this.corsOk = false;
    }

    /**
     * A client for `config` whose failures say why in the user's language where the
     * SDK does not: a request the browser could not make carries the CORS hint
     * naming this origin once the SDK's retries are spent, one the server leaves
     * unanswered ends after a while, and an answer without a reason names its status.
     */
    private createClient(sdk: AwsSdk, config: S3Config): S3Client {
        const client = new sdk.S3Client({
            endpoint: config.endpoint,
            region: config.region || 'us-east-1',
            credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey
            },
            forcePathStyle: config.forcePathStyle ?? true
        });
        limitWaiting(client.config.requestHandler, seconds => this.i18n.translate('sync.s3.noAnswer', { seconds }));
        client.middlewareStack.add(
            next => async args => {
                try {
                    return await next(args);
                } catch (e) {
                    describeUnexplained(e, sdk.S3ServiceException, status => this.i18n.translate('sync.s3.noReason', { status }));
                    throw withCorsHint(e, this.i18n.translate('sync.s3.corsBlockedHint', { origin: this.win.location.origin }));
                }
            },
            { step: 'initialize', priority: 'high', name: 'failureReasonMiddleware' }
        );
        return client;
    }

    /** Throws if not yet initialised. Callers must `await initAsync()` first. */
    getClient(): S3Client {
        if (!this.client) throw new Error('S3 client not initialised — call initAsync() first.');
        return this.client;
    }
    getSdk(): AwsSdk {
        if (!this.sdk) throw new Error('S3 SDK not loaded — call initAsync() first.');
        return this.sdk;
    }
    getBucket(): string { return this.bucket; }
    getPrefix(): string { return this.prefix; }

    /**
     * Test arbitrary config without binding the singleton. Used by the
     * settings UI's "Test connection" button before saving. Builds a
     * throwaway client; doesn't touch instance state. Lists under the
     * prefix, as a sync starts: a HEAD's refusal has no body to read a reason from.
     *
     * Also runs the CORS auto-apply step (best-effort) so the user gets
     * the manual-fix hint at Test time, not silently on the first sync.
     */
    async testConfig(config: S3Config): Promise<void> {
        const sdk = this.sdk ?? (this.sdk = await import('@aws-sdk/client-s3'));
        const client = this.createClient(sdk, config);
        try {
            await client.send(new sdk.ListObjectsV2Command({ Bucket: config.bucket, Prefix: keyPrefixOf(config), MaxKeys: 1 }));
            const ok = await this.applyCorsToBucket(sdk, client, config.bucket, config.extraOrigins ?? []);
            if (!ok) {
                console.warn(
                    '[S3] Bucket reachable, but CORS auto-apply failed. Sync ' +
                    'will use the slower GET-body fallback for last-active ' +
                    'recovery. To enable the fast path, manually add ' +
                    '`x-amz-meta-last-active` to the bucket\'s CORS ExposeHeaders.'
                );
            }
        } finally {
            client.destroy();
        }
    }

    /**
     * Idempotent best-effort: GET current bucket CORS and, when a rule is
     * missing for this origin or the configured extra origins, or a rule
     * does not expose `x-amz-meta-last-active`, write the rules
     * {@link corsRulesToWrite} gives. Cached per backend-instance
     * lifetime — once we've decided yes or no, we don't retry until the
     * config changes.
     *
     * Returns true if the bucket is in a usable state at the end of this
     * call. Returns false if the rules could not be read (for a reason other
     * than there being none) or could not be written — sync stays correct via
     * the GET-body fallback in BlobStore.list, just slower. Rejects when the
     * server does not answer, which no fallback helps, and asks again next time.
     */
    async ensureCorsApplied(): Promise<boolean> {
        if (this.corsAttempted) return this.corsOk;
        this.corsAttempted = true;
        if (!this.sdk || !this.client) {
            this.corsOk = false;
            return false;
        }
        try {
            this.corsOk = await this.applyCorsToBucket(this.sdk, this.client, this.bucket, this.extraOrigins);
        } catch (e) {
            this.corsAttempted = false;
            throw e;
        }
        return this.corsOk;
    }

    private async applyCorsToBucket(sdk: AwsSdk, client: S3Client, bucket: string, extraOrigins: readonly string[]): Promise<boolean> {
        // Many backends 404 on GET when no CORS is configured: the bucket has no rules then.
        let existingRules: NonNullable<GetBucketCorsCommandOutput['CORSRules']> = [];
        try {
            const got = await client.send(new sdk.GetBucketCorsCommand({ Bucket: bucket }));
            existingRules = got.CORSRules ?? [];
        } catch (e) {
            if (e instanceof S3NoAnswerError) throw e;
            if (!(e instanceof sdk.S3ServiceException && (e.name === 'NoSuchCORSConfiguration' || e.$metadata?.httpStatusCode === 404))) {
                // Rules that could not be read are not written over: that would drop the origins other devices added.
                console.warn('[S3] GetBucketCors failed; the bucket\'s CORS rules are left as they are.', e);
                return false;
            }
        }

        const rules = corsRulesToWrite(existingRules, [this.win.location.origin, ...extraOrigins], 'x-amz-meta-' + META_LAST_ACTIVE);
        if (!rules) return true;

        try {
            await client.send(new sdk.PutBucketCorsCommand({
                Bucket: bucket,
                CORSConfiguration: { CORSRules: rules }
            }));
            return true;
        } catch (e) {
            console.error(
                '[S3] PutBucketCors failed. The browser SDK will not see ' +
                '`x-amz-meta-last-active` on HEAD; sync falls back to ' +
                'GET-body for each entry (correct but slower).',
                e
            );
            return false;
        }
    }
}
