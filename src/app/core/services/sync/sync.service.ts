import { Injectable, inject, signal } from '@angular/core';
import { BookRepository } from '../storage/book.repository';
import { SessionService } from '../session.service';
import { CollectionService } from '../collection.service';
import { GameStateService } from '../game-state.service';
import {
    AutoSyncMode, SyncBackendId, SyncDirection,
    SyncReport, ForcePushReport, ForcePullReport, RestoreReport
} from './sync.types';
import { PromptCloudSyncService } from './prompt-cloud-sync.service';
import { SnapshotService } from './snapshot.service';
import { SyncBackendResolver } from './sync-backend-resolver.service';
import { AutoSyncNoticeService, type SyncRoute } from './auto-sync-notice.service';
import { AutoSyncScheduler } from './auto-sync-scheduler.service';
import { SyncReconciler, type PullResult } from './sync-reconciler.service';
import { SyncBaselineStore } from './sync-baseline.store';
import { SyncConflictResolver } from './sync-conflict-resolver.service';
import { BookBackupService } from './book-backup.service';
import { OpenBookUse } from '../open-book-use.service';
import { KVStore } from '../kv/kv-store';

export interface RemoteUpdateAvailable {
    bookId: string;
    remoteModifiedAt: number;
}

/** What a sync does with a newer version of the open Book it downloaded: load it at once while it is not in use, or offer it to the user. */
type OpenBookUpdate = 'reload' | 'offer';

/** What the operation holding the exclusive slot says of itself: the source and direction of a sync, once it runs. */
interface ExclusiveRun {
    sync: { readonly source: SyncBackendId; readonly direction: SyncDirection } | null;
    /** Whether a {@link SyncService.syncAll} shares its report, whose caller then tells of the conflicts and errors. */
    joined: boolean;
}

/**
 * Sync orchestration façade. Owns the public API surface (syncAll,
 * forcePush, forcePull, restoreSnapshot, settings/prompts blobs), the
 * `inFlight` mutex, and the post-reconcile session reload. Reconciliation
 * itself lives in `SyncReconciler` and settling the conflicts it finds in
 * `SyncConflictResolver`, both against the sync location's `SyncBaselineStore`
 * baselines; auto-sync scheduling in `AutoSyncScheduler`, what those syncs
 * tell the player in `AutoSyncNoticeService`; backend resolution in
 * `SyncBackendResolver`; snapshot CRUD in `SnapshotService`.
 */
@Injectable({ providedIn: 'root' })
export class SyncService {
    private books = inject(BookRepository);
    private session = inject(SessionService);
    private collections = inject(CollectionService);
    private state = inject(GameStateService);
    private readonly promptCloudSync = inject(PromptCloudSyncService);
    private readonly snapshot = inject(SnapshotService);
    private readonly backends = inject(SyncBackendResolver);
    private readonly scheduler = inject(AutoSyncScheduler);
    private readonly notices = inject(AutoSyncNoticeService);
    private readonly reconciler = inject(SyncReconciler);
    private readonly conflicts = inject(SyncConflictResolver);
    private readonly baselines = inject(SyncBaselineStore);
    private readonly kv = inject(KVStore);
    private readonly bookBackups = inject(BookBackupService);
    private readonly openBook = inject(OpenBookUse);

    /**
     * Set when a sync, a force pull or a restore stored the cloud's version of the active book and did not load it.
     * The toast prompts the user to load it; we don't silently swap because
     * the user might be mid-typing.
     */
    remoteUpdateAvailable = signal<RemoteUpdateAvailable | null>(null);

    /** The open Book a sync, a force pull or a restore deleted and the session has not left yet, being in use: a later sync has it leave. */
    private heldDeletion: string | null = null;

    private inFlight: { readonly run: ExclusiveRun; readonly promise: Promise<unknown> } | null = null;

    constructor() {
        // PromptCloudSyncService and SnapshotService both stay out of the
        // SyncService DI graph so they don't form a circular dep — wire the
        // backend resolvers here.
        this.promptCloudSync.registerBackendResolver(() => this.backends.getActiveBackend());
        this.snapshot.registerBackendResolver(() => this.backends.getActiveBackend());

        // The scheduler can't inject SyncService back (circular dep), so it is handed what to run.
        this.scheduler.register(() => this.runAuto('offer'));
    }

    /**
     * Thin wrappers over `SyncBackendResolver` that also notify the
     * scheduler so it can reset its circuit breaker. Kept as wrappers so UI
     * callers continue to go through SyncService (single public surface for
     * sync ops).
     */
    setActiveBackend(id: SyncBackendId): void {
        this.backends.setActiveBackend(id);
        this.scheduler.onBackendChanged();
    }

    setAutoSyncMode(id: SyncBackendId, mode: AutoSyncMode): void {
        this.backends.setAutoSyncMode(id, mode);
        this.scheduler.onAutoToggle();
    }

    /**
     * One-shot cleanup of the legacy baseline keys (sync_at_*, sync_lb_*,
     * sync_rb_*) that the time-baseline iteration of this code wrote. Nothing
     * reads them; leaving them in place is harmless but they'd accumulate
     * forever.
     */
    private dropLegacyBaselines(): void {
        const drop = this.kv.keys().filter(k =>
            k.startsWith('sync_at_') || k.startsWith('sync_lb_') || k.startsWith('sync_rb_')
        );
        for (const k of drop) this.kv.remove(k);
        if (drop.length) console.log(`[SyncService] Dropped ${drop.length} legacy baseline keys`);
    }

    /**
     * Boot-time sync: an automatic sync that silently reloads the session when
     * it downloads a newer version of the active Book, unless that is in use.
     */
    async bootSync(): Promise<void> {
        this.dropLegacyBaselines();
        try {
            await this.runAuto('reload');
        } catch (e) {
            this.scheduler.recordRun(false);
            console.warn('[SyncService] Boot sync failed', e);
        }
    }

    /**
     * Reconciles collections, newer-wins, then books, against this device's baselines, in the given direction
     * ({@link SyncDirection}), and settles the conflicts; the report names every Book left in conflict.
     * Joins a running sync of the chosen source in the same direction and shares its report; queues behind anything else.
     * The caller tells the user of the report's conflicts and errors.
     */
    syncAll(direction: SyncDirection = 'two-way'): Promise<SyncReport> {
        const cur = this.inFlight;
        if (cur?.run.sync?.direction === direction && cur.run.sync.source === this.backends.activeBackendId()) {
            cur.run.joined = true;
            return cur.promise as Promise<SyncReport>;
        }
        return this.runExclusive(async run => (await this.runSync(direction, 'offer', run)).report);
    }

    /**
     * An automatic sync: whether it runs, and which way, is settled once the slot is free, on what holds then.
     * It never joins a running sync, which may have read the Books before the save that triggered this one.
     */
    private runAuto(openBook: OpenBookUpdate): Promise<SyncReport | null> {
        return this.runExclusive(async run => {
            if (this.state.status() === 'generating') return null;
            const direction = this.scheduler.activeDirection();
            if (direction === null) return null;
            const { route, report } = await this.runSync(direction, openBook, run);
            if (!run.joined) this.notices.take(route, report);
            return report;
        });
    }

    private async runExclusive<T>(fn: (run: ExclusiveRun) => Promise<T>): Promise<T> {
        while (this.inFlight) {
            try { await this.inFlight.promise; } catch { /* prior op's caller handles */ }
        }
        const run: ExclusiveRun = { sync: null, joined: false };
        const promise = fn(run);
        const slot = { run, promise };
        this.inFlight = slot;
        try {
            return await promise;
        } finally {
            if (this.inFlight === slot) this.inFlight = null;
        }
    }

    private async runSync(direction: SyncDirection, openBook: OpenBookUpdate, run: ExclusiveRun): Promise<{ route: SyncRoute; report: SyncReport }> {
        run.sync = { source: this.backends.activeBackendId(), direction };
        const backend = await this.backends.getActiveBackend();
        await backend.authenticate();

        // A pull-only sync never writes the cloud, so it does not create the location's id either.
        const location = await backend.locationId(direction !== 'pull-only');
        const baseline = this.baselines.open(backend.id, location);
        const { totals, downloadedBookIds, deletedBookIds, conflicts } = await this.reconciler.reconcileAll(
            backend, direction, baseline, id => id === this.session.currentBookId() && this.openBook.isInUse(),
        );
        await this.conflicts.resolve(backend, direction, conflicts, baseline, totals);

        await this.collections.load();
        await this.handleActiveBookAfterSync(downloadedBookIds, deletedBookIds, openBook);
        this.pruneBackupsInBackground();

        this.scheduler.notifySyncCompleted();
        return { route: { backendId: backend.id, location, direction }, report: totals };
    }

    /** Not awaited: a sync, and the start-up that may wait for one, goes on whatever the backups' database does. */
    private pruneBackupsInBackground(): void {
        void this.bookBackups.prune().catch(e => {
            console.warn('[SyncService] Dropping the kept versions beyond the limits failed (non-fatal)', e);
        });
    }

    /**
     * After a sync: if the active book was deleted because another device
     * deleted it, switch to the most-recently-active remaining book (or clear
     * the session), or leave that to the next sync while it is in use. A Book
     * deleted in another tab is not left: this session may be all there is of it. If it
     * was downloaded but not deleted, silently reload it on boot while it is
     * not in use, the unload keeping the session as a copy only when it
     * holds a message the download lacks; otherwise surface a toast — we
     * don't wipe a user-open session under the user mid-edit. A conflict
     * needs neither: the session is already on the copy.
     */
    private async handleActiveBookAfterSync(
        downloadedBookIds: Set<string>,
        deletedBookIds: Set<string>,
        openBook: OpenBookUpdate
    ): Promise<void> {
        const currentId = this.session.currentBookId();
        const held = currentId !== null && this.heldDeletion === currentId && !await this.books.get(currentId);
        if (!held) this.heldDeletion = null;
        if (!currentId) return;

        if (held || deletedBookIds.has(currentId)) {
            await this.leaveDeleted(currentId, () => !this.openBook.isInUse());
            return;
        }

        if (downloadedBookIds.has(currentId)) {
            if (openBook === 'reload' && !this.openBook.isInUse()) {
                console.log(`[SyncService] Post-sync: silent reload of active book ${currentId}`);
                await this.session.loadBook(currentId, true);
            } else {
                await this.offerStored(currentId);
            }
        }
    }

    /** Noted as held until the session has left `bookId`, so that a failure is made up for too. */
    private async leaveDeleted(bookId: string, allowed: () => boolean): Promise<void> {
        this.heldDeletion = bookId;
        if (!await this.session.followStored(bookId, allowed)) this.heldDeletion = null;
    }

    private async offerStored(bookId: string): Promise<void> {
        const stored = await this.books.get(bookId);
        this.remoteUpdateAvailable.set({ bookId, remoteModifiedAt: stored?.lastActiveAt ?? Date.now() });
    }

    /**
     * Force push: this device is the source of truth. List cloud, delete
     * anything not local, then unconditionally upload every local entity.
     * Bypasses what a normal sync decides and rebuilds the baselines.
     *
     * @param opts.skipSnapshot If false (default), build a `forcePush`
     * snapshot of the *cloud* before overwriting it. If snapshotting fails
     * the throw is wrapped as `SnapshotPreOpError` so the UI can prompt
     * "snapshot failed — continue anyway?". Pass `true` to skip after that
     * confirmation.
     */
    async forcePushAll(opts: { skipSnapshot?: boolean } = {}): Promise<ForcePushReport> {
        return this.runExclusive(async () => {
            if (!opts.skipSnapshot) {
                await this.snapshot.createPreOpSnapshot('forcePush', 'cloud');
            }
            const backend = await this.backends.getActiveBackend();
            await backend.authenticate();
            const report = await this.reconciler.forcePushAll(backend, this.baselines.open(backend.id, await backend.locationId(true)));
            this.snapshot.runRetentionInBackground();
            this.scheduler.notifySyncCompleted();
            return report;
        });
    }

    /**
     * Force pull: cloud is the source of truth. Download every cloud entity
     * and delete every local one not on cloud, rebuilding the baselines; a Book
     * that would lose something is kept first, and one that cannot be kept stays
     * and is an error in the report. The open session is saved into its Book
     * before anything else, a failure there rejecting with nothing changed, and
     * reloaded if its Book either disappeared or was overwritten, unless another
     * one is open by then or something runs on it: then the cloud's version is
     * offered, and a Book that disappeared is left by the next sync.
     * Automatic syncs triggered before it succeeds are dropped.
     *
     * @param opts.skipSnapshot If false (default), build a `forcePull`
     * snapshot of the *local* IDB before overwriting it. Snapshot failure
     * raises `SnapshotPreOpError`.
     */
    async forcePullAll(opts: { skipSnapshot?: boolean } = {}): Promise<ForcePullReport> {
        return this.runExclusive(async () => {
            await this.saveOpenBook();
            if (!opts.skipSnapshot) {
                await this.snapshot.createPreOpSnapshot('forcePull', 'local', () => this.reconciler.collectLocalSnapshotPayload());
            }
            const backend = await this.backends.getActiveBackend();
            await backend.authenticate();
            const baseline = this.baselines.open(backend.id, await backend.locationId(false));
            const activeBookId = this.session.currentBookId();
            const report = await this.followPull(activeBookId, await this.reconciler.forcePullAll(backend, activeBookId, baseline));
            this.snapshot.runRetentionInBackground();
            this.scheduler.notifySyncCompleted();
            // Saving the open Book asked for a sync, which would follow a minute later.
            this.scheduler.cancel();
            return report;
        });
    }

    /**
     * Puts what only the open session holds, such as a turn that was stopped, into its Book, where a pull keeps it. The
     * session can go on in a copy after it, so the current Book is read only then.
     */
    private saveOpenBook(): Promise<void> {
        return this.session.saveCurrentSessionToBook({ bumpTimestamp: false });
    }

    /** Has the app follow a pull that began with the Book `activeBookId` open: the Collections and the session. Resolves its report. */
    private async followPull<R extends ForcePullReport>(
        activeBookId: string | null, { report, activeBookGone, activeBookOverwritten }: PullResult<R>,
    ): Promise<R> {
        await this.collections.load();

        const free = () => !this.openBook.isRunning();
        if (activeBookId && activeBookGone) {
            await this.leaveDeleted(activeBookId, free);
        } else if (activeBookId && activeBookOverwritten) {
            this.heldDeletion = null;
            if (await this.session.followStored(activeBookId, free)) await this.offerStored(activeBookId);
        }

        return report;
    }

    /**
     * Auxiliary cloud ops (settings + prompts blobs) share the sync mutex.
     * Without this, two rapid push / pull clicks (or push concurrent with
     * an in-flight syncAll) race the GDrive `findXxxFileId` cache and can
     * leave duplicate `prompts.json` / `settings.json` orphans in appData.
     * They never join one another — each call queues distinctly.
     */
    async uploadSettings(content: string): Promise<void> {
        return this.runExclusive(async () => {
            const backend = await this.backends.getActiveBackend();
            await backend.authenticate();
            await backend.writeSettings(content);
        });
    }

    async downloadSettings(): Promise<string | null> {
        return this.runExclusive(async () => {
            const backend = await this.backends.getActiveBackend();
            await backend.authenticate();
            return backend.readSettings();
        });
    }

    async uploadPrompts(): Promise<{ exported: number }> {
        return this.runExclusive(() => this.promptCloudSync.uploadPrompts());
    }

    async downloadPrompts(): Promise<{ imported: number }> {
        return this.runExclusive(() => this.promptCloudSync.downloadPrompts());
    }

    /**
     * Restore live cloud state from a snapshot, then have this device take it
     * over: every restored entity is downloaded, and what the snapshot records
     * as deleted is deleted here. Books and Collections the snapshot does not
     * have stay, for the next sync that uploads. The rest is as in
     * {@link forcePullAll}, the open session saved before anything else.
     * Automatic syncs triggered before it ends are dropped; *other devices*
     * are not blocked, so the UI must warn the user to pause auto-sync there.
     * Resolves what the pull did and the Books that stay; its errors leave the
     * cloud restored.
     *
     * @param opts.skipPreRestoreSnapshot Skip the pre-restore safety
     * snapshot. Default false; pass true after the user confirmed via UI
     * dialog that the safety snapshot already failed and they still want to
     * proceed.
     */
    async restoreSnapshot(
        snapshotId: string,
        opts: { skipPreRestoreSnapshot?: boolean } = {}
    ): Promise<RestoreReport> {
        return this.runExclusive(async () => {
            try {
                await this.saveOpenBook();
                if (!opts.skipPreRestoreSnapshot) {
                    await this.snapshot.createPreOpSnapshot('preRestore', 'cloud');
                }

                const backend = await this.backends.getActiveBackend();
                await backend.authenticate();

                await backend.restoreSnapshot(snapshotId);

                const baseline = this.baselines.open(backend.id, await backend.locationId(true));
                const activeBookId = this.session.currentBookId();
                const report = await this.followPull(activeBookId, await this.reconciler.pullRestored(backend, activeBookId, baseline));
                this.snapshot.runRetentionInBackground();

                // Stamp lastSyncAt + clear failure counter together. Without
                // this the visibility-cooldown re-trigger fires an immediate
                // redundant sync against just-restored state.
                this.scheduler.notifySyncCompleted();
                return report;
            } finally {
                // Dropped at the end, so that a sync triggered during the restore doesn't follow it.
                this.scheduler.cancel();
            }
        });
    }

}
