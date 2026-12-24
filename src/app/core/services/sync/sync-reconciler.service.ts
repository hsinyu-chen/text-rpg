import { Injectable, inject } from '@angular/core';
import { Book, ROOT_COLLECTION_ID } from '@app/core/models/types';
import {
    SyncBackend, SyncResource, SnapshotLocalPayload, SyncDirection, SyncError,
    SyncReport, ForcePushReport, ForcePullReport, RestoreReport, RemoteEntry
} from './sync.types';
import { BookRepository } from '../storage/book.repository';
import { errMsg } from './error.util';
import { PendingDeletion, SyncTombstoneTracker } from './tombstone-tracker.service';
import { ResourceAdapter, ResourceAdapterRegistry, SyncEntity, UnusableBodyError, readBody } from './resource-adapter';
import { BookBackupService } from './book-backup.service';
import { hasDamagedPart, holdsAllOf } from './book-containment';
import { BookPair, deletionTime, judgeTimes, judgeVersions, mergeLabels, timeAfter, type BookLabels } from './book-direction';
import { cleanBookForSync } from './clean.util';
import { UNJUDGED_REMOTE, UNSEEN_REMOTE, baselineOf, type SyncBaseline } from './sync-baseline.store';

/** A Book whose version on this device must be kept as a copy, as the sync listed it. */
export interface BookConflict {
    readonly id: string;
    readonly name: string;
    /** This device's `lastActiveAt`. */
    readonly local: number;
    /** The cloud's version and the time it is listed with; `null` when the Book was deleted elsewhere. */
    readonly cloud: { readonly book: Book; readonly listedAt: number } | null;
}

export interface ReconcileResult {
    totals: SyncReport;
    /** The Books of which this device now holds the cloud's version in place of its own; a conflict is not one of them. */
    downloadedBookIds: Set<string>;
    deletedBookIds: Set<string>;
    /** Left as they were on this device; `totals.conflicts` is for whoever settles them. */
    conflicts: BookConflict[];
}

/** One `reconcileAll` run, shared by its resources. */
interface Round {
    readonly backend: SyncBackend;
    readonly direction: SyncDirection;
    readonly baseline: SyncBaseline;
    readonly downloadedBookIds: Set<string>;
    readonly deletedBookIds: Set<string>;
    readonly conflicts: BookConflict[];
    readonly inUse: (bookId: string) => boolean;
}

function emptyReport(): SyncReport {
    return { uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] };
}

/** Uploads `entity` and, with a `baseline`, which only Books have, records it as matched at the time it sent; rejects when the write fails. */
export async function writeToCloud(
    backend: SyncBackend, adapter: ResourceAdapter, resource: SyncResource, entity: SyncEntity, baseline: SyncBaseline | null,
): Promise<void> {
    const { json, lastActiveAt } = adapter.serialize(entity);
    await backend.write(resource, entity.id, json, lastActiveAt);
    baseline?.set(entity.id, baselineOf(entity as Book, lastActiveAt));
}

export interface PullResult<R extends ForcePullReport> {
    readonly report: R;
    readonly activeBookGone: boolean;
    readonly activeBookOverwritten: boolean;
}

/** What {@link SyncReconciler.pullOver} did, and what it found. */
interface PulledOver {
    readonly report: ForcePullReport;
    readonly activeBookOverwritten: boolean;
    readonly remoteBookIds: ReadonlySet<string>;
    /** What the cloud does not have. */
    readonly onlyHere: Readonly<Record<SyncResource, readonly SyncEntity[]>>;
}

type PendingDeletions = Readonly<Record<SyncResource, readonly PendingDeletion[]>>;

function idsOf(entities: readonly SyncEntity[]): string[] {
    return entities.map(e => e.id);
}

const RESOURCES: readonly SyncResource[] = ['collection', 'book'] as const;

// Compile-time exhaustiveness: adding a new SyncResource forces this
// Record literal to grow, which is a signal to update RESOURCES too.
// Order in RESOURCES still matters (collection before book — root-collection
// rebuild guard depends on it), so we keep them as separate declarations.
const _RESOURCES_EXHAUSTIVE: Record<SyncResource, true> = {
    book: true,
    collection: true
};
void _RESOURCES_EXHAUSTIVE;

/**
 * Sync reconciliation engine: writes this device's IndexedDB and the cloud.
 * Carries out the direction of each Book (`book-direction.ts`) and newer-wins
 * for collections, the tombstone two-phase apply, the drift self-heal loop,
 * and keeping the version of a Book before its writes replace it (BookBackupService).
 * Stateless across runs except for the `selfHealedIds` per-process cap; the
 * baselines are the caller's.
 *
 * Doesn't touch the active session, the auto-sync scheduler, or the
 * inFlight mutex — those are SyncService concerns. Conflicts are only
 * detected here and handed back. Caller passes a ready-to-use backend
 * (already authenticated) and gets back the reconciliation result;
 * SyncService translates that into UI side-effects.
 */
@Injectable({ providedIn: 'root' })
export class SyncReconciler {
    private tombstones = inject(SyncTombstoneTracker);
    private adapters = inject(ResourceAdapterRegistry);
    private backups = inject(BookBackupService);
    private books = inject(BookRepository);

    /**
     * Per-process cap on self-heal re-uploads. If a backend mutates the
     * `last-active` metadata it round-trips (truncation, precision change,
     * proxy rewrite, etc.) we'd otherwise loop forever: download → mismatch
     * → re-upload → next sync's list() reports the mutated value again →
     * mismatch → re-upload. Once we've self-healed an id this session, we
     * trust it; any *real* drift that re-emerges later will flow through
     * the regular direction decision on the next process restart.
     */
    private selfHealedIds = new Set<string>();

    /**
     * Books are judged against `baseline`, which takes each one as soon as it is written; collections stay newer-wins.
     * A deletion elsewhere of a Book that is `inUse` waits for a later sync.
     */
    async reconcileAll(
        backend: SyncBackend, direction: SyncDirection, baseline: SyncBaseline, inUse: (bookId: string) => boolean,
    ): Promise<ReconcileResult> {
        const totals = emptyReport();
        const round: Round = { backend, direction, baseline, downloadedBookIds: new Set(), deletedBookIds: new Set(), conflicts: [], inUse };

        for (const resource of RESOURCES) {
            const r = await this.syncResource(round, resource);
            totals.uploaded += r.uploaded;
            totals.downloaded += r.downloaded;
            totals.deleted += r.deleted;
            totals.errors.push(...r.errors);
        }

        return { totals, downloadedBookIds: round.downloadedBookIds, deletedBookIds: round.deletedBookIds, conflicts: round.conflicts };
    }

    /**
     * Records each Book it uploads in `baseline` and, once the Books are pushed, forgets the Books this device
     * does not have; a resource it aborts leaves `baseline` as it was.
     */
    async forcePushAll(backend: SyncBackend, baseline: SyncBaseline): Promise<ForcePushReport> {
        const report: ForcePushReport = { uploaded: 0, deletedRemote: 0, errors: [] };
        const pending = this.pendingDeletions();

        for (const resource of RESOURCES) {
            const adapter = this.adapters.get(resource);
            const bookBaseline = resource === 'book' ? baseline : null;
            const localList = await adapter.list();
            const localIds = new Set(localList.map(l => l.id));
            const remoteList = await backend.list(resource);
            const now = Date.now();

            // Wipe pre-existing tombstones first — local is the source of
            // truth, so any "this was deleted" record from another device
            // shouldn't keep haunting our entities. Then write fresh
            // tombstones below for entities we're deleting from the cloud
            // so other devices receive the message.
            //
            // Abort the resource if cleanup fails. Stale tombstones from
            // other devices typically lose to our fresh upload's lastActiveAt,
            // but if the user is force-pushing a restored-from-
            // snapshot entity its lastActiveAt may be older than the stale
            // tombstone's deletedAt — in which case other devices would
            // delete it on next sync. Force-push is destructive on intent;
            // failing loudly beats silent cross-device data loss.
            try {
                await backend.clearTombstones(resource);
            } catch (e) {
                console.error(`[Sync] forcePush: failed to clear tombstones for ${resource}, aborting resource`, e);
                report.errors.push({ resource, id: '', op: 'delete', message: errMsg(e) });
                continue;
            }

            for (const remote of remoteList) {
                if (localIds.has(remote.id)) continue;
                try {
                    await backend.remove(resource, remote.id);
                    // Tombstone so other devices learn this id was removed
                    // and don't resurrect it via local-only upload.
                    await backend.writeTombstone(resource, remote.id, now);
                    report.deletedRemote++;
                } catch (e) {
                    console.error(`[Sync] forcePush: failed to delete remote ${resource} ${remote.id}`, e);
                    report.errors.push({ resource, id: remote.id, op: 'delete', message: errMsg(e) });
                }
            }

            for (const local of localList) {
                try {
                    await writeToCloud(backend, adapter, resource, local, bookBaseline);
                    report.uploaded++;
                } catch (e) {
                    console.error(`[Sync] forcePush: failed to upload ${resource} ${local.id}`, e);
                    report.errors.push({ resource, id: local.id, op: 'upload', message: errMsg(e) });
                }
            }
            bookBaseline?.retainOnly(localIds);
        }

        this.settleAll(pending);

        return report;
    }

    /**
     * Makes this device hold what the cloud holds, and nothing else: {@link pullOver}, then {@link deleteHere} for what
     * only this device has. Once the Books are pulled, `baseline` forgets those the cloud does not have.
     */
    async forcePullAll(backend: SyncBackend, activeBookId: string | null, baseline: SyncBaseline): Promise<PullResult<ForcePullReport>> {
        const pending = this.pendingDeletions();
        const { report, activeBookOverwritten, remoteBookIds, onlyHere } = await this.pullOver(backend, activeBookId, baseline);
        baseline.retainOnly(remoteBookIds);
        const activeBookGone = await this.deleteHere(idsOf(onlyHere.collection), idsOf(onlyHere.book), activeBookId, report, pending);
        return { report, activeBookGone, activeBookOverwritten };
    }

    /**
     * Takes over a cloud that was just restored from a snapshot: {@link pullOver}, then {@link deleteHere} for what the
     * cloud records as deleted. Everything else only this device has stays, a Book with its baseline, as in a sync.
     */
    async pullRestored(backend: SyncBackend, activeBookId: string | null, baseline: SyncBaseline): Promise<PullResult<RestoreReport>> {
        const pending = this.pendingDeletions();
        // Before anything here changes: without them nothing tells what is to go.
        const deletedIds = async (resource: SyncResource) => new Set((await backend.listTombstones(resource)).map(t => t.id));
        const deletedCollections = await deletedIds('collection');
        const deletedBooks = await deletedIds('book');

        const { report, activeBookOverwritten, remoteBookIds, onlyHere } = await this.pullOver(backend, activeBookId, baseline);
        const { timestampOf } = this.adapters.get('book');
        const kept = onlyHere.book.filter(b => !deletedBooks.has(b.id)).sort((a, b) => timestampOf(b) - timestampOf(a));
        baseline.retainOnly(new Set([...remoteBookIds, ...idsOf(kept)]));
        const activeBookGone = await this.deleteHere(
            idsOf(onlyHere.collection).filter(id => deletedCollections.has(id)),
            idsOf(onlyHere.book).filter(id => deletedBooks.has(id)),
            activeBookId, report, pending,
        );
        return { report: { ...report, keptHere: kept.map(b => b.name) }, activeBookGone, activeBookOverwritten };
    }

    /**
     * Writes every version in the cloud over the one here. A Book is replaced only once it is kept, when the cloud's version
     * lacks a part of it; one that is not kept, or that changed since, stays as it is and is an error in the report.
     *
     * Records each Book it downloads in `baseline`, and each one it leaves for the next sync to download
     * ({@link UNSEEN_REMOTE}); one whose version here it changes is no longer matched at any other location. What `baseline`
     * forgets is up to the caller. A list that fails leaves `baseline` as it was.
     */
    private async pullOver(backend: SyncBackend, activeBookId: string | null, baseline: SyncBaseline): Promise<PulledOver> {
        const report: ForcePullReport = { downloaded: 0, deletedLocal: 0, errors: [] };
        const onlyHere: Record<SyncResource, SyncEntity[]> = { collection: [], book: [] };
        let remoteBookIds: ReadonlySet<string> = new Set();
        let activeBookOverwritten = false;

        for (const resource of RESOURCES) {
            const adapter = this.adapters.get(resource);
            const remoteList = await backend.list(resource);
            const remoteIds = new Set(remoteList.map(r => r.id));
            onlyHere[resource] = (await adapter.list()).filter(l => !remoteIds.has(l.id));

            for (const { id, lastActiveAt } of remoteList) {
                try {
                    const json = await backend.read(resource, id);
                    const before = await this.storedTime(resource, id);
                    const written = await this.storeOver(resource, adapter.parseRemote(id, json), before);
                    if (!written) throw new Error('Changed on this device during the pull');
                    report.downloaded++;
                    if (resource === 'book') {
                        const pulled = baselineOf(written as Book, lastActiveAt);
                        if (pulled.local === before) baseline.set(id, pulled);
                        else baseline.setReplaced(id, pulled);
                        if (id === activeBookId) activeBookOverwritten = true;
                    }
                } catch (e) {
                    this.fail(report, { resource, id, op: 'download' }, 'Force pull: left as it was', e);
                    // A body that is no version of the Book is nothing to download later either.
                    if (resource === 'book' && !(e instanceof UnusableBodyError)) await this.leaveToNextSync(id, baseline);
                }
            }
            if (resource === 'book') remoteBookIds = remoteIds;
        }
        return { report, activeBookOverwritten, remoteBookIds, onlyHere };
    }

    /**
     * Ends a pull: deletes `bookIds` here, each once it is kept, and those of `collectionIds` no Book is in, and drops
     * `pending`, the deletions waiting as the pull began. A Book that is not kept, or that changed since, stays as it is
     * and is an error in `report`. Resolves whether the Book `activeBookId` is gone.
     */
    private async deleteHere(
        collectionIds: readonly string[], bookIds: readonly string[], activeBookId: string | null, report: ForcePullReport, pending: PendingDeletions,
    ): Promise<boolean> {
        let activeBookGone = false;
        for (const id of bookIds) {
            if (await this.removeOnlyHere('book', id, report) && id === activeBookId) activeBookGone = true;
        }
        // After the Books: one that stays keeps its Collection. The root one is not in every cloud.
        const inUse = new Set([ROOT_COLLECTION_ID, ...(await this.adapters.get('book').list() as Book[]).map(b => b.collectionId)]);
        for (const id of collectionIds) if (!inUse.has(id)) await this.removeOnlyHere('collection', id, report);

        this.settleAll(pending);

        return activeBookGone;
    }

    /** The deletions waiting now: a forced push or pull and the pull of a restore go before them, and drop them once done. */
    private pendingDeletions(): PendingDeletions {
        return { collection: this.tombstones.read('collection'), book: this.tombstones.read('book') };
    }

    private settleAll(pending: PendingDeletions): void {
        for (const resource of RESOURCES) this.tombstones.settle(resource, pending[resource]);
    }

    /** Deletes what a pull found only on this device; resolves whether it is gone, the report telling of a failure. */
    private async removeOnlyHere(resource: SyncResource, id: string, report: ForcePullReport): Promise<boolean> {
        try {
            const stored = await this.storedTime(resource, id);
            if (stored === null) return true;
            if (!await this.removeOver(resource, id, stored)) throw new Error('Changed on this device during the pull');
            report.deletedLocal++;
            return true;
        } catch (e) {
            this.fail(report, { resource, id, op: 'delete' }, 'Force pull: not deleted here', e);
            return false;
        }
    }

    /** Has the next sync find Book `id` unchanged here since, and changed in the cloud. */
    private async leaveToNextSync(id: string, baseline: SyncBaseline): Promise<void> {
        try {
            const local = await this.storedTime('book', id);
            if (local !== null) baseline.set(id, { local, remote: UNSEEN_REMOTE });
        } catch (e) {
            console.error(`[Sync book ${id.slice(0, 8)}] Failed to leave the download to the next sync`, e);
        }
    }

    /**
     * Reads local IDB books / collections (cleaned for sync) and pending
     * deletions, packaged for `createSnapshotFromLocal`. Lives here because
     * it depends on the same timestamp / cleaning rules and the tombstone
     * tracker — keeping it in SyncService would force re-importing both.
     */
    async collectLocalSnapshotPayload(): Promise<SnapshotLocalPayload> {
        const buildEntries = async (resource: SyncResource) => {
            const adapter = this.adapters.get(resource);
            const items = await adapter.list();
            return items.map(item => ({ id: item.id, ...adapter.serialize(item) }));
        };
        const [bookEntries, collectionEntries] = await Promise.all([
            buildEntries('book'),
            buildEntries('collection')
        ]);
        return {
            books: bookEntries,
            collections: collectionEntries,
            tombstones: this.tombstones.readAll()
        };
    }

    private async syncResource(round: Round, resource: SyncResource): Promise<SyncReport> {
        const { backend, direction } = round;
        const report = emptyReport();
        const adapter = this.adapters.get(resource);
        const baseline = this.baselineFor(round, resource);

        let localList: SyncEntity[] = await adapter.list();
        const remoteList = await backend.list(resource);
        const remoteById = new Map(remoteList.map(r => [r.id, r]));
        const localById = new Map(localList.map(l => [l.id, l]));

        if (baseline) this.dropSparedDeletions(remoteById, baseline);

        // `pull-only` treats local as a read-only mirror of cloud: pending
        // local deletes don't propagate this run, but the queue is
        // preserved so a later two-way run can still honour the
        // user's original intent. Don't seed justDeletedIds: cloud still
        // has the entity and the main loop will re-download it (matches
        // "刪本地 = 清快取,下次同步又會回來").
        const justDeletedIds = new Set<string>();
        if (direction === 'pull-only') {
            // No-op on the pending queue. Intentionally not consuming and
            // intentionally not clearing.
        } else {
            // Pending deletions: write a tombstone (or update the existing one)
            // so other devices see the deletion, then drop the live object. Only
            // remove from the local tracking list once both succeed.
            // Use the deletedAt captured at delete-time — NOT Date.now() — so a
            // retry doesn't advance the timestamp and clobber a legitimate
            // post-delete edit on another device; a Book's is moved only as
            // far as the version it deletes (`deletionTime`).
            const pending = this.tombstones.read(resource);
            const settled: PendingDeletion[] = [];
            // Pre-seed with every pending id so the main loop won't resurrect
            // them even if writeTombstone fails — local already removed the
            // entity at delete-time, so a "remote-only → download" path would
            // bring it back. Items where tombstone *did* succeed are also in
            // here; that's a no-op skip.
            for (const p of pending) justDeletedIds.add(p.id);
            for (const entry of pending) {
                let tombstoneWritten = false;
                const remote = remoteById.get(entry.id);
                const known = baseline?.get(entry.id);
                const deletedAt = (baseline && remote && deletionTime(entry.deletedAt, remote.lastActiveAt, known)) ?? entry.deletedAt;
                if (baseline && remote && !known) {
                    // Without a baseline nothing tells whether this device has seen the version it deletes.
                    try {
                        if (!await this.keepCloudVersion(backend, entry.id)) throw new Error('The cloud version cannot be read as this Book');
                    } catch (e) {
                        this.fail(report, { resource, id: entry.id, op: 'delete' }, 'The cloud version is not kept, its deletion waits for the next sync', e);
                        continue;
                    }
                }
                try {
                    await backend.writeTombstone(resource, entry.id, deletedAt);
                    tombstoneWritten = true;
                } catch (e) {
                    console.error(`[Sync] Failed to write tombstone for ${resource} ${entry.id}, will retry`, e);
                    report.errors.push({ resource, id: entry.id, op: 'delete', message: errMsg(e) });
                }

                let removeOk = true;
                if (tombstoneWritten && remoteById.has(entry.id)) {
                    try {
                        await backend.remove(resource, entry.id);
                        remoteById.delete(entry.id);
                        report.deleted++;
                    } catch (e) {
                        console.error(`[Sync] Failed to remove remote ${resource} ${entry.id}, will retry`, e);
                        report.errors.push({ resource, id: entry.id, op: 'delete', message: errMsg(e) });
                        removeOk = false;
                    }
                }

                if (tombstoneWritten && removeOk) settled.push(entry);
            }
            this.tombstones.settle(resource, settled);
        }

        // Apply remote tombstones. Skipped in `push-only` — cloud's delete
        // intent doesn't affect a device that's only pushing. For each
        // tombstone, compute the newest surviving timestamp on either side —
        // if NEITHER side beat the tombstone, both sides are pre-delete and
        // need to go (deleting only local would leave the cloud copy to
        // resurrect on the next sync). If either side is newer, that's a
        // post-delete restore/edit — keep it, let the main loop pick the
        // direction.
        if (direction !== 'push-only') {
            let tombstones;
            try {
                tombstones = await backend.listTombstones(resource);
            } catch (e) {
                // Abort the resource sync. Without a tombstone list we can't
                // tell whether a local-only item was deleted on another device,
                // so the main loop would resurrect it on cloud. Better to surface
                // the failure and retry next sync than silently undo a delete.
                console.error(`[Sync] Failed to list tombstones for ${resource}, aborting resource sync`, e);
                report.errors.push({ resource, id: '', op: 'list', message: errMsg(e) });
                return report;
            }
            for (const tomb of tombstones) {
                if (justDeletedIds.has(tomb.id)) continue;
                const local = localById.get(tomb.id);
                const remote = remoteById.get(tomb.id);
                if (!local && !remote) continue;
                const localTime = local ? adapter.timestampOf(local) : -Infinity;
                const remoteTime = remote ? remote.lastActiveAt : -Infinity;
                if (localTime > tomb.deletedAt || remoteTime > tomb.deletedAt) continue;
                // Mark as just-deleted *before* attempting any I/O so the
                // main loop skips this id even on storage/backend
                // failure. Without this, a failed local delete would leave the
                // entity in localById and the main loop would re-upload it,
                // resurrecting on cloud. `deletedBookIds` is the opposite — it
                // only counts entries actually removed from IDB (caller uses it
                // to decide active-book reload).
                justDeletedIds.add(tomb.id);
                const known = baseline?.get(tomb.id);
                try {
                    if (local && known && known.local !== localTime) {
                        console.warn(`[Sync ${resource} ${tomb.id.slice(0, 8)}] deleted elsewhere, with changes here not uploaded → conflict (local=${localTime}, deletedAt=${tomb.deletedAt})`);
                        round.conflicts.push({ id: tomb.id, name: local.name, local: localTime, cloud: null });
                    } else if (local && resource === 'book' && round.inUse(tomb.id)) {
                        console.log(`[Sync book ${tomb.id.slice(0, 8)}] deleted elsewhere, but in use here → judged again next sync`);
                        continue;
                    } else if (local) {
                        // Kept too when it matches the baseline: that does not mean that it still is anywhere else.
                        if (!await this.removeOver(resource, tomb.id, localTime)) {
                            console.log(`[Sync ${resource} ${tomb.id.slice(0, 8)}] changed here since the listing → tombstone not applied, judged again next sync`);
                            continue;
                        }
                        if (resource === 'book') round.deletedBookIds.add(tomb.id);
                        localById.delete(tomb.id);
                        report.deleted++;
                    }
                    // Orphan-cleanup write to cloud: only in two-way. In
                    // pull-only we never write to cloud, so a residual remote
                    // (tombstone-and-object both present) stays — next two-
                    // way sync from any device fixes it.
                    if (remote && direction === 'two-way') {
                        if (resource === 'book' && known?.remote !== remoteTime) await this.keepCloudVersion(backend, tomb.id);
                        await backend.remove(resource, tomb.id);
                        remoteById.delete(tomb.id);
                        report.deleted++;
                    }
                    console.log(`[Sync ${resource} ${tomb.id.slice(0, 8)}] tombstone wins → delete (local=${localTime}, remote=${remoteTime}, deletedAt=${tomb.deletedAt}, direction=${direction})`);
                } catch (e) {
                    console.error(`[Sync] Failed to apply tombstone for ${resource} ${tomb.id}`, e);
                    report.errors.push({ resource, id: tomb.id, op: 'delete', message: errMsg(e) });
                }
            }
        }

        // Refresh localList in case tombstones removed entries.
        localList = Array.from(localById.values());

        // One loop over the union of local + remote ids.
        const allIds = new Set<string>([
            ...localList.map(l => l.id),
            ...remoteById.keys()
        ]);

        const canUpload = direction !== 'pull-only';
        const canDownload = direction !== 'push-only';

        for (const id of allIds) {
            // SeaweedFS GET-after-DELETE consistency guard: don't try to read
            // an object we just removed within the same sync run, even if
            // it's still in the cached remoteList array. Also skips entities
            // we just locally-deleted via tombstone application.
            if (justDeletedIds.has(id)) continue;

            const local = localById.get(id);
            const remote = remoteById.get(id);

            if (local && !remote) {
                // pull-only: cloud may have just deleted this from another
                // device; uploading would resurrect it. push-only / two-way:
                // local is authoritative, upload.
                if (!canUpload) continue;
                console.log(`[Sync ${resource} ${id.slice(0, 8)}] local-only → upload (local=${adapter.timestampOf(local)})`);
                await this.uploadEntity(round, resource, local, report);
                continue;
            }
            if (!local && remote) {
                // push-only: cloud may have entries from another device we
                // don't own — leave them alone (and don't delete the cloud
                // orphan either; the user explicitly asked for push-only).
                if (!canDownload) continue;
                console.log(`[Sync ${resource} ${id.slice(0, 8)}] remote-only → download (remote=${remote.lastActiveAt})`);
                await this.downloadEntity(round, resource, remote, null, report);
                continue;
            }
            if (local && remote && resource === 'book') {
                await this.syncBookPair(round, local as Book, remote, report);
                continue;
            }
            if (local && remote) {
                const localTime = adapter.timestampOf(local);
                const remoteTime = remote.lastActiveAt;
                if (localTime > remoteTime) {
                    if (!canUpload) continue;
                    console.log(`[Sync ${resource} ${id.slice(0, 8)}] local newer → upload (local=${localTime}, remote=${remoteTime}, Δ=${localTime - remoteTime}ms)`);
                    await this.uploadEntity(round, resource, local, report);
                } else if (remoteTime > localTime) {
                    if (!canDownload) continue;
                    console.log(`[Sync ${resource} ${id.slice(0, 8)}] remote newer → download (local=${localTime}, remote=${remoteTime}, Δ=${remoteTime - localTime}ms)`);
                    await this.downloadEntity(round, resource, remote, localTime, report);
                }
            }
        }

        // A deletion still waiting is judged by what this device had last matched, also after the Book was gone from the cloud.
        baseline?.retainOnly(new Set([...localById.keys(), ...remoteById.keys(), ...this.tombstones.read('book').map(p => p.id)]));
        return report;
    }

    /**
     * Forgets each pending deletion of a Book whose cloud version this device has not seen, in every direction:
     * a pull-only sync downloads that version, which would make it a seen one for the next sync that deletes.
     */
    private dropSparedDeletions(remoteById: ReadonlyMap<string, RemoteEntry>, baseline: SyncBaseline): void {
        const spared = this.tombstones.read('book').filter(({ id, deletedAt }) => {
            const remote = remoteById.get(id);
            return remote && deletionTime(deletedAt, remote.lastActiveAt, baseline.get(id)) === null;
        });
        if (spared.length === 0) return;
        console.warn(`[Sync book] ${spared.length} deletion(s) not carried out: the cloud has a version this device has not seen`);
        this.tombstones.settle('book', spared);
    }

    /** Moves a Book both sides hold the way `book-direction.ts` judges it; a cloud version it cannot read moves nothing. */
    private async syncBookPair(round: Round, local: Book, remote: RemoteEntry, report: SyncReport): Promise<void> {
        const { id } = local;
        const pair: BookPair = {
            local: this.adapters.get('book').timestampOf(local),
            remote: remote.lastActiveAt,
            known: round.baseline.get(id),
            direction: round.direction,
        };
        const times = `local=${pair.local}, remote=${pair.remote}, baseline=${pair.known ? `${pair.known.local}/${pair.known.remote}` : 'none'}`;
        const log = (what: string) => console.log(`[Sync book ${id.slice(0, 8)}] ${what} (${times})`);

        // A baseline that does not tell what the Book was is filled in while both versions still are the ones it is of:
        // older builds record the time here also for a cloud version they never matched.
        if (pair.known?.local === pair.local && pair.known.remote === pair.remote) this.recordMatch(round, local, pair.remote);

        switch (judgeTimes(pair)) {
            case 'matched':
                this.recordMatch(round, local, pair.remote);
                return;
            case 'none':
                return;
            case 'assumeOwn':
                round.baseline.set(id, { local: pair.local, remote: UNJUDGED_REMOTE });
                return;
            case 'upload':
                log('changed here → upload');
                await this.uploadEntity(round, 'book', local, report);
                return;
            case 'read':
                break;
        }

        let json: string;
        try {
            json = await round.backend.read('book', id);
        } catch (e) {
            this.fail(report, { resource: 'book', id, op: 'download' }, 'Failed to read the cloud version, neither side changed', e);
            return;
        }
        let cloud: Book;
        try {
            cloud = readBody(json, cleanBookForSync);
        } catch (e) {
            // A body that does not parse holds nothing to protect, but only a version the cloud has not had replaces it.
            if (round.direction !== 'pull-only' && pair.local !== pair.known?.local) await this.uploadEntity(round, 'book', local, report);
            else this.fail(report, { resource: 'book', id, op: 'download' }, 'Neither side changed', e);
            return;
        }

        if (hasDamagedPart(local) || hasDamagedPart(cloud)) {
            this.fail(report, { resource: 'book', id, op: 'download' }, 'Neither side changed', new Error('One of the two versions has a damaged message or file'));
            return;
        }

        switch (judgeVersions(pair, cleanBookForSync(local), cloud)) {
            case 'matched':
                this.recordMatch(round, local, pair.remote);
                return;
            case 'none':
                return;
            case 'keepCloudThenUpload':
                try {
                    await this.backups.keep(cloud, 'remote');
                } catch (e) {
                    this.fail(report, { resource: 'book', id, op: 'upload' }, 'Failed to keep the cloud version, not uploaded', e);
                    return;
                }
                log('newer here, the cloud version kept on this device → upload');
                await this.uploadMerged(round, local, cloud, report);
                return;
            case 'upload':
                log('this device has the content to go on with → upload');
                await this.uploadMerged(round, local, cloud, report);
                return;
            case 'download':
                log('the cloud version is the one to have → download');
                await this.downloadMerged(round, local, remote, json, report);
                return;
            case 'conflict':
                try {
                    this.adapters.get('book').parseRemote(id, json);
                } catch (e) {
                    this.fail(report, { resource: 'book', id, op: 'download' }, 'Neither side changed', e);
                    return;
                }
                console.warn(`[Sync book ${id.slice(0, 8)}] neither version may replace the other → conflict (${times})`);
                round.conflicts.push({ id, name: local.name, local: pair.local, cloud: { book: cloud, listedAt: pair.remote } });
        }
    }

    /**
     * The labels `kept`, the version whose content stays, takes from `other`; `null` when they are its own. A folder not on this
     * device is not taken: the Book stays in that of `kept` or, when that is not here either, goes to the root one.
     */
    private async mergedLabels(round: Round, kept: Book, other: Book): Promise<BookLabels | null> {
        const { name, collectionId } = mergeLabels(round.baseline.get(kept.id)?.matched, kept, other);
        const folder = collectionId === kept.collectionId
            ? collectionId
            : await this.folderHere(collectionId) ?? await this.folderHere(kept.collectionId) ?? ROOT_COLLECTION_ID;
        return name === kept.name && folder === kept.collectionId ? null : { name, collectionId: folder };
    }

    /** `collectionId` when this device has that folder. */
    private async folderHere(collectionId: string): Promise<string | null> {
        return collectionId === ROOT_COLLECTION_ID || await this.adapters.get('collection').get(collectionId) ? collectionId : null;
    }

    /**
     * Uploads this device's version with the labels only the cloud's changed. They are written here first, the time left
     * alone: the cloud has not had this version, and a session based on it, in another tab too, goes on in the same Book.
     */
    private async uploadMerged(round: Round, local: Book, cloud: Book, report: SyncReport): Promise<void> {
        const { id } = local;
        try {
            const labels = await this.mergedLabels(round, cleanBookForSync(local), cloud);
            if (labels) {
                const timeOf = this.adapters.get('book').timestampOf;
                const { written } = await this.books.update(id, stored => (stored && timeOf(stored) === timeOf(local) ? { ...stored, ...labels } : null));
                if (!written) {
                    console.log(`[Sync book ${id.slice(0, 8)}] changed here since the listing → not uploaded, judged again next sync`);
                    return;
                }
                this.recordLabels(round, id, cloud, labels);
                local = written;
            }
        } catch (e) {
            this.fail(report, { resource: 'book', id, op: 'upload' }, 'Failed to store the merged name and folder, not uploaded', e);
            return;
        }
        await this.uploadEntity(round, 'book', local, report);
    }

    /** Has the labels taken from `cloud` count as matched: if the upload fails, they are not changes made here. */
    private recordLabels(round: Round, id: string, cloud: Book, taken: BookLabels): void {
        const known = round.baseline.get(id);
        if (!known?.matched) return;
        const collectionId = taken.collectionId === cloud.collectionId ? cloud.collectionId : known.matched.collectionId;
        round.baseline.set(id, { ...known, matched: { ...known.matched, name: cloud.name, collectionId } });
    }

    /**
     * Stores the cloud's body `json` of `remote` with the labels only this device changed, as a new version which is uploaded at
     * once where the direction allows it; one that is not differs from the baseline, so that a later sync uploads it.
     */
    private async downloadMerged(round: Round, local: Book, remote: RemoteEntry, json: string, report: SyncReport): Promise<void> {
        const { id, lastActiveAt: listedAt } = remote;
        const adapter = this.adapters.get('book');
        const expected = adapter.timestampOf(local);
        let stored: SyncEntity | null;
        try {
            const cloud = adapter.parseRemote(id, json) as Book;
            const labels = await this.mergedLabels(round, cloud, cleanBookForSync(local));
            if (!labels) {
                await this.applyDownload(round, 'book', remote, json, expected, report);
                return;
            }
            stored = await this.storeOver('book', { ...cloud, ...labels, lastActiveAt: timeAfter(expected, Math.max(cloud.lastActiveAt, listedAt)) }, expected);
            if (!stored) {
                console.log(`[Sync book ${id.slice(0, 8)}] changed here since the listing → not downloaded, judged again next sync`);
                return;
            }
            report.downloaded++;
            round.downloadedBookIds.add(id);
            round.baseline.set(id, baselineOf(cloud, listedAt));
        } catch (e) {
            this.fail(report, { resource: 'book', id, op: 'download' }, 'Failed to store the download', e);
            return;
        }
        if (round.direction !== 'pull-only') await this.uploadEntity(round, 'book', stored, report);
    }

    /** Records `local` as matching the version listed at `remote`. What the Book was at its time, once recorded, stands: a save can change a Book and leave its time alone. */
    private recordMatch(round: Round, local: Book, remote: number): void {
        const known = round.baseline.get(local.id);
        const settled = known?.matched && known.local === this.adapters.get('book').timestampOf(local);
        round.baseline.set(local.id, settled ? { ...known, remote } : baselineOf(local, remote));
    }

    private fail(report: Pick<SyncReport, 'errors'>, error: Omit<SyncError, 'message'>, what: string, e: unknown): void {
        console.error(`[Sync ${error.resource} ${error.id.slice(0, 8)}] ${what}`, e);
        report.errors.push({ ...error, message: errMsg(e) });
    }

    /** The time of the version of `id` stored here now; `null` for none. */
    private async storedTime(resource: SyncResource, id: string): Promise<number | null> {
        const adapter = this.adapters.get(resource);
        const stored = await adapter.get(id);
        return stored ? adapter.timestampOf(stored) : null;
    }

    /**
     * Stores `incoming`, a version from the cloud, only while the entity here is still at `expected` (`null`: none), once the
     * Book it replaces is kept when `incoming` lacks a part of it. Resolves what it stored, or `null` when the entity here
     * changed; rejects, storing nothing, for a Book not kept.
     */
    private async storeOver(resource: SyncResource, incoming: SyncEntity, expected: number | null): Promise<SyncEntity | null> {
        if (resource === 'book' && expected !== null) await this.keepStored(incoming.id, expected, incoming as Book);
        return this.adapters.get(resource).applyRemoteOver(incoming, expected);
    }

    /** Deletes `id` here only while it is still at `expected`, a Book once it is kept; resolves whether it did, and rejects for a Book not kept. */
    private async removeOver(resource: SyncResource, id: string, expected: number): Promise<boolean> {
        if (resource === 'book') await this.keepStored(id, expected, null);
        return await this.adapters.get(resource).deleteOver(id, expected) !== null;
    }

    /**
     * Keeps the version of Book `id` stored here at `expected` before `incoming`, or a deletion (`null`), replaces it, unless
     * `incoming` has all of it; rejects when it is not kept. Read anew: a save that leaves the time alone may follow the listing.
     */
    private async keepStored(id: string, expected: number, incoming: Book | null): Promise<void> {
        const adapter = this.adapters.get('book');
        const stored = await adapter.get(id) as Book | undefined;
        if (!stored || adapter.timestampOf(stored) !== expected) return;
        if (incoming && holdsAllOf(incoming, cleanBookForSync(stored))) return;
        await this.backups.keep(stored, 'local');
    }

    /**
     * Keeps the cloud's version of Book `id`; rejects when it cannot be read or kept. A body that is no Book has nothing to
     * keep; resolves whether what is there is Book `id`.
     */
    private async keepCloudVersion(backend: SyncBackend, id: string): Promise<boolean> {
        const json = await backend.read('book', id);
        let body: Partial<Book> | null;
        try {
            body = JSON.parse(json);
        } catch {
            return false;
        }
        if (!Array.isArray(body?.messages) && !Array.isArray(body?.files)) return false;
        await this.backups.keep({ ...cleanBookForSync(body), id }, 'remote');
        return body.id === id;
    }

    /** The round's baselines for `resource`: Books only, collections staying newer-wins. */
    private baselineFor(round: Round, resource: SyncResource): SyncBaseline | null {
        return resource === 'book' ? round.baseline : null;
    }

    private async uploadEntity(round: Round, resource: SyncResource, local: SyncEntity, report: SyncReport): Promise<void> {
        try {
            await writeToCloud(round.backend, this.adapters.get(resource), resource, local, this.baselineFor(round, resource));
            report.uploaded++;
        } catch (e) {
            this.fail(report, { resource, id: local.id, op: 'upload' }, 'Failed to upload', e);
        }
    }

    /** Reads the cloud's `remote` and stores it as {@link applyDownload} does. */
    private async downloadEntity(
        round: Round, resource: SyncResource, remote: RemoteEntry, expectedLocal: number | null, report: SyncReport,
    ): Promise<void> {
        let json: string;
        try {
            json = await round.backend.read(resource, remote.id);
        } catch (e) {
            this.fail(report, { resource, id: remote.id, op: 'download' }, 'Failed to download', e);
            return;
        }
        await this.applyDownload(round, resource, remote, json, expectedLocal, report);
    }

    /** Stores the body `json` of `remote` as {@link storeOver} does, over this device's entity as listed at `expectedLocal`. */
    private async applyDownload(
        round: Round, resource: SyncResource, remote: RemoteEntry, json: string, expectedLocal: number | null, report: SyncReport,
    ): Promise<void> {
        const { id, lastActiveAt: listedAt } = remote;
        try {
            const adapter = this.adapters.get(resource);
            const written = await this.storeOver(resource, adapter.parseRemote(id, json), expectedLocal);
            if (!written) {
                console.log(`[Sync ${resource} ${id.slice(0, 8)}] changed here since the listing → not downloaded, judged again next sync`);
                return;
            }
            report.downloaded++;
            if (resource === 'book') {
                round.downloadedBookIds.add(id);
                const taken = baselineOf(written as Book, listedAt);
                // A version that did not follow from one here: there was none, or a force pull was to replace it.
                if (expectedLocal === null || round.baseline.get(id)?.remote === UNSEEN_REMOTE) round.baseline.setReplaced(id, taken);
                else round.baseline.set(id, taken);
            }

            // Self-heal: if the body's lastActiveAt differs from what list()
            // reported via metadata, the cloud's `last_active` metadata is
            // missing or stale (e.g., legacy upload from before the metadata
            // scheme). Re-upload with correct metadata so future syncs see a
            // matching remote/local time and stop looping in download.
            // Suppressed under `pull-only` — the user opted out of writing
            // to cloud, so we accept a recurring download until the next
            // two-way sync (from this device or another) fixes the metadata.
            if (round.direction === 'pull-only') return;
            const bodyTime = adapter.timestampOf(written);
            // 1000ms slack so a backend that truncates metadata to
            // second precision (or rounds in any sub-second way) doesn't
            // trigger a redundant re-upload every session. Legacy uploads
            // missing metadata fall back to either body extraction (where
            // bodyTime matches) or modifiedAt (where the gap is typically
            // minutes), both well outside this window.
            const drift = Math.abs(bodyTime - listedAt);
            if (drift > 1000) {
                const healKey = `${resource}:${id}`;
                if (this.selfHealedIds.has(healKey)) {
                    console.warn(`[Sync ${resource} ${id.slice(0, 8)}] self-heal already attempted this session, skipping (body=${bodyTime}, expected=${listedAt}); backend may be mutating metadata`);
                } else {
                    this.selfHealedIds.add(healKey);
                    console.warn(`[Sync ${resource} ${id.slice(0, 8)}] self-heal: body=${bodyTime} ≠ expected=${listedAt} (Δ=${bodyTime - listedAt}ms) → re-upload`);
                    await this.uploadEntity(round, resource, written, report);
                }
            }
        } catch (e) {
            this.fail(report, { resource, id, op: 'download' }, 'Failed to store the download', e);
        }
    }
}
