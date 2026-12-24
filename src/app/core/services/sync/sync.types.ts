export type SyncBackendId = 'gdrive' | 's3' | 'file';

export type SyncResource = 'book' | 'collection';

/**
 * Per-backend auto-sync setting persisted via KVStore (key
 * `sync_auto_<backendId>`). Legacy boolean values from before this enum
 * existed are migrated on read by SyncBackendResolver: `'1'` → `'two-way'`,
 * anything else (including missing) → `'off'`.
 */
export type AutoSyncMode = 'off' | 'two-way' | 'pull-only' | 'push-only';

/**
 * Reconciler direction. `two-way` matches legacy behaviour; the one-way
 * modes are asymmetric on purpose (see plan):
 *   - `pull-only`: cloud is source of truth for existence. Local deletes
 *     don't propagate; the pending tombstone queue is kept for a later run
 *     that writes the cloud, less the Books whose cloud version this device
 *     has not seen, which no direction deletes. Local-only entries are NOT uploaded (cloud may
 *     have just deleted them from another device).
 *   - `push-only`: local is source of truth for what we own. Cloud
 *     tombstones are ignored. Remote-only entries are NOT deleted from
 *     cloud (they may belong to another device), and a Book changed on both
 *     sides is left as it is on both.
 */
export type SyncDirection = 'two-way' | 'pull-only' | 'push-only';

export interface SyncError {
    resource: SyncResource;
    id: string;
    op: 'upload' | 'download' | 'delete' | 'list';
    message: string;
}

/** The copy a sync kept this device's version of a Book in. */
export interface ConflictCopy {
    readonly id: string;
    readonly name: string;
}

/** A Book whose version on this device neither replaced the cloud's nor gave way to it, and what became of it. */
export type SyncConflict = { readonly bookId: string; readonly name: string } & (
    /** The Book holds the cloud's version now, the copy this device's. */
    | { readonly outcome: 'kept'; readonly copy: ConflictCopy }
    /** The Book was deleted elsewhere; the copy holds what this device had not uploaded. */
    | { readonly outcome: 'deleted'; readonly copy: ConflictCopy }
    /** A push-only sync left both sides as they were. */
    | { readonly outcome: 'left' }
);

export interface SyncReport {
    uploaded: number;
    downloaded: number;
    deleted: number;
    errors: SyncError[];
    conflicts: SyncConflict[];
}

export interface ForcePushReport { uploaded: number; deletedRemote: number; errors: SyncError[]; }
export interface ForcePullReport { downloaded: number; deletedLocal: number; errors: SyncError[]; }

export interface RestoreReport extends ForcePullReport {
    /** The names of the Books that stay on this device because the snapshot does not have them, the last played first. */
    readonly keptHere: readonly string[];
}

export interface Tombstone {
    id: string;
    /**
     * Device-clock timestamp at which the entity was deleted (set by the
     * device that performed the delete). Compared against `local.lastActiveAt`
     * on every sync to decide whether the local entity should be deleted
     * (tombstone newer) or whether it represents a post-delete edit on
     * another device that should propagate as upload (local newer). A Book
     * it deletes that holds changes not uploaded goes on as a copy.
     * For a Book it is the time of the version deleted when that is later.
     */
    deletedAt: number;
}

export interface RemoteEntry {
    id: string;
    /**
     * Device-clock `lastActiveAt` recovered from the cloud object's user
     * metadata. **This is the only timestamp the sync decision logic reads.**
     * If the backend has no metadata for this object yet (legacy upload from
     * before this scheme), fall back to `modifiedAt`.
     */
    lastActiveAt: number;
    /** Server-assigned wall-clock time. UI / file-viewer only; never used for sync decisions. */
    modifiedAt: number;
    etag?: string;
    /** Optional byte size of the remote object, when the backend can report it cheaply. */
    size?: number;
}

export interface SyncBackend {
    readonly id: SyncBackendId;
    readonly label: string;
    /**
     * True if the backend can run sync without user interaction (no auth popups,
     * no token refresh prompts). Auto-sync UI should only expose backends with this set.
     */
    readonly supportsBackgroundSync: boolean;

    /**
     * Localized label for the "Grant Permission / Authenticate" action.
     * Used in UI prompts like SnackBar or dialogs.
     */
    readonly authActionLabel: string;

    /**
     * Idempotent setup. Resolver calls this before every `getActiveBackend`
     * use; lazy backends (S3) do their dynamic import + client construction
     * here, eager ones (GDrive / File) early-return.
     *
     * May throw if the backend has hard prerequisites that can be checked
     * synchronously at init time (e.g. S3 needs persisted config). Backends
     * whose readiness is gesture-bound (File needs a fresh user gesture,
     * Drive needs an OAuth popup) early-return here and surface failure
     * later from `authenticate()`.
     *
     * Implementations must tolerate being called repeatedly with the same
     * inputs (no-op) and rebuild internal state when inputs change.
     */
    initAsync(): Promise<void>;
    /**
     * True iff this backend currently has the prerequisites to run
     * (config persisted / handle bound / etc). UI uses this to gate
     * "switch to this backend" actions.
     */
    isReady(): boolean;

    /**
     * Opaque fingerprint of the backend's configuration. Bumps whenever
     * something that would invalidate prior auth attempts changes (S3
     * creds, OAuth tokens, FSA handle bind). Read inside an effect by
     * AutoSyncScheduler to reset the failure circuit breaker on config
     * change — old failures shouldn't keep auto-sync disabled against
     * new credentials. Implementations must read from signals so the
     * effect rebuilds the dependency graph correctly.
     */
    configFingerprint(): string;

    isAuthenticated(): boolean;
    authenticate(): Promise<void>;

    /**
     * The sync location's own id, which a baseline belongs to. Without one, `create` stores a new random id
     * in the location and resolves it; resolves `null` otherwise, and when the location refuses to store it.
     */
    locationId(create: boolean): Promise<string | null>;

    list(resource: SyncResource): Promise<RemoteEntry[]>;
    read(resource: SyncResource, id: string): Promise<string>;
    /**
     * Persists `json` and stamps `lastActiveAt` into user metadata
     * (`Metadata` on S3, `appProperties` on Drive). The caller passes the
     * device-clock `lastActiveAt` of the body it's uploading; backends just
     * round-trip it.
     */
    write(resource: SyncResource, id: string, json: string, lastActiveAt: number): Promise<void>;
    remove(resource: SyncResource, id: string): Promise<void>;

    /**
     * Tombstone API for cross-device delete propagation. A tombstone is a
     * separate cloud object stamped with `deletedAt`. On sync, listTombstones()
     * lets each device discover entities deleted elsewhere and apply the
     * delete locally. Tombstones are never auto-removed (cheap to keep) so
     * that a long-offline device still gets the message when it comes back.
     */
    listTombstones(resource: SyncResource): Promise<Tombstone[]>;
    writeTombstone(resource: SyncResource, id: string, deletedAt: number): Promise<void>;
    /**
     * Wipes all tombstones for a resource. Only used by Force Push (local
     * is the source of truth; we don't want stale tombstones to come back
     * and delete the entities we just re-uploaded).
     */
    clearTombstones(resource: SyncResource): Promise<void>;

    readSettings(): Promise<string | null>;
    writeSettings(content: string): Promise<void>;
    readPrompts(): Promise<string | null>;
    writePrompts(content: string): Promise<void>;

    // Snapshot primitives — point-in-time backups of books + collections +
    // tombstones (settings/prompts intentionally excluded). See
    // SnapshotManifest for the on-cloud layout. Caller (service layer)
    // generates the snapshotId; backends only consume it. Backends must
    // validate id shape via `assertSnapshotId` before any I/O.
    listSnapshots(): Promise<SnapshotMeta[]>;
    readSnapshotManifest(snapshotId: string): Promise<SnapshotManifest>;
    /**
     * Snapshots the current cloud (live) tree into `snapshots/<id>/` via
     * server-side copy — no body bytes traverse the client. Used for
     * `forcePush` (rescue cloud before overwrite), `manual` (capture the
     * shared cloud state), and `preRestore` (rescue cloud before restore
     * rewrites it).
     */
    createSnapshotFromCloud(snapshotId: string, meta: SnapshotMetaInput): Promise<SnapshotManifest>;
    /**
     * Snapshots a caller-supplied (local IDB) payload into `snapshots/<id>/`
     * by uploading each object directly. Used for `forcePull` — the cloud
     * is about to overwrite local, so the rescue point must mirror local,
     * not cloud. Caller is responsible for cleaning bodies (cleanBookForSync /
     * cleanCollectionForSync) and supplying `lastActiveAt` per entry.
     */
    createSnapshotFromLocal(
        snapshotId: string,
        meta: SnapshotMetaInput,
        payload: SnapshotLocalPayload
    ): Promise<SnapshotManifest>;
    /**
     * Restores live state to match the snapshot's manifest:
     *   - books / collections in manifest are written to live with the body's
     *     own time and metadata `last-active` both stamped to
     *     `Date.now()` (a new version to every other device, and nothing to self-heal).
     *   - tombstones in manifest are written with `deletedAt = Date.now()`.
     *   - Live entries not in the manifest are deleted (write-then-diff order).
     *
     * **Cross-device atomicity is NOT guaranteed.** The service layer must
     * quiesce auto-sync before/after restore; otherwise another device
     * pushing in mid-restore can leak its state into the restored result.
     */
    restoreSnapshot(snapshotId: string): Promise<void>;
    deleteSnapshot(snapshotId: string): Promise<void>;
    /**
     * Overwrites the `note` field on an existing snapshot's manifest.json.
     * `note` is metadata only (not part of the historical record), so an
     * in-place rewrite is acceptable here even though manifest entries are
     * otherwise immutable.
     */
    updateSnapshotNote(snapshotId: string, note: string): Promise<void>;
}

export type SnapshotTrigger = 'forcePush' | 'forcePull' | 'manual' | 'preRestore';

export interface SnapshotSkipped {
    resource: SyncResource;
    id: string;
    reason: string;
}

export interface SnapshotMeta {
    id: string;
    /** Device-clock time when caller initiated createSnapshot. */
    createdAt: number;
    trigger: SnapshotTrigger;
    note?: string;
    deviceId?: string;
    // Backend-filled (caller-supplied values are ignored on createSnapshot):
    bookCount: number;
    collectionCount: number;
    tombstoneCount: number;
    sizeBytes?: number;
    /** Entries the backend tried to copy but couldn't (e.g. 404 mid-snapshot). */
    skippedIds?: SnapshotSkipped[];
}

/** What the caller is responsible for filling in createSnapshot. */
export type SnapshotMetaInput = Pick<SnapshotMeta, 'createdAt' | 'trigger' | 'note' | 'deviceId'>;

/**
 * Payload for `createSnapshotFromLocal`. Caller (service layer) reads local
 * IDB, applies the same body cleaning used for upload, and hands over the
 * full set of objects to capture. Backends MUST NOT mutate this payload.
 */
export interface SnapshotLocalEntry {
    id: string;
    /** Device-clock lastActiveAt to stamp on the snapshot object's metadata. */
    lastActiveAt: number;
    /** Already-cleaned JSON body to upload verbatim. */
    json: string;
}

export interface SnapshotLocalTombstone {
    resource: SyncResource;
    id: string;
    deletedAt: number;
}

export interface SnapshotLocalPayload {
    books: SnapshotLocalEntry[];
    collections: SnapshotLocalEntry[];
    tombstones: SnapshotLocalTombstone[];
}

export interface SnapshotEntryRef {
    id: string;
    /** Original device-clock lastActiveAt at snapshot time. NOT createdAt. */
    lastActiveAt: number;
    etag?: string;
    size?: number;
}

export interface SnapshotTombstoneRef {
    resource: SyncResource;
    id: string;
    /** Original deletedAt at snapshot time. */
    deletedAt: number;
}

export interface SnapshotManifest extends SnapshotMeta {
    version: 1;
    entries: {
        book: SnapshotEntryRef[];
        collection: SnapshotEntryRef[];
        /**
         * Already deduped at createSnapshot time: if the same id appears in
         * `book[]` (or `collection[]`), its tombstone is omitted here. The
         * "book wins" rule lives in createSnapshot, not in restoreSnapshot.
         */
        tombstone: SnapshotTombstoneRef[];
    };
}

const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Backends MUST call this on every public snapshot method before touching
 * the cloud. Caller-supplied ids that contain `/` or `..` would otherwise
 * escape the snapshot subtree and corrupt live data.
 */
export function assertSnapshotId(snapshotId: string): void {
    if (!snapshotId || !SNAPSHOT_ID_RE.test(snapshotId)) {
        throw new Error(`Invalid snapshotId: ${JSON.stringify(snapshotId)}. Must match ${SNAPSHOT_ID_RE}.`);
    }
}

export interface S3Config {
    endpoint: string;          // e.g. https://s3.example.com
    region: string;            // e.g. us-east-1, or 'auto'
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    prefix?: string;           // optional path prefix within the bucket
    forcePathStyle?: boolean;  // true for SeaweedFS / MinIO; default true
    extraOrigins?: string[];   // origins the bucket's CORS rules allow besides this app's, each scheme://host[:port]
}
