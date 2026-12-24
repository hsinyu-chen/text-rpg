import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { InMemoryKVStore } from '../../testing/in-memory-kv-store';
import { CollectionService } from '../collection.service';
import { GameStateService } from '../game-state.service';
import { KVStore } from '../kv/kv-store';
import { OpenBookUse } from '../open-book-use.service';
import { SessionService } from '../session.service';
import { BookRepository } from '../storage/book.repository';
import { AutoSyncNoticeService } from './auto-sync-notice.service';
import { AutoSyncScheduler } from './auto-sync-scheduler.service';
import { BookBackupService } from './book-backup.service';
import { PromptCloudSyncService } from './prompt-cloud-sync.service';
import { SnapshotService } from './snapshot.service';
import { SyncBackendResolver } from './sync-backend-resolver.service';
import { SyncBaselineStore, type SyncBaseline } from './sync-baseline.store';
import { SyncConflictResolver } from './sync-conflict-resolver.service';
import { SyncReconciler, type BookConflict } from './sync-reconciler.service';
import { SyncService } from './sync.service';
import type { SyncBackend, SyncConflict, SyncDirection, SyncReport } from './sync.types';

const EMPTY_REPORT: SyncReport = { uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] };
const CONFLICT: BookConflict = { id: 'b1', name: 'Act 1', local: 1, cloud: null };

/** Lets every pending promise reaction run. */
const flush = () => new Promise<void>(resolve => setTimeout(resolve));

function reconciled(downloaded: string[], conflicts: BookConflict[] = []) {
    return { totals: { ...EMPTY_REPORT, conflicts: [] }, downloadedBookIds: new Set(downloaded), deletedBookIds: new Set(), conflicts };
}

describe('SyncService and the current Book', () => {
    const session = {
        currentBookId: signal<string | null>('b1'), loadBook: vi.fn(async () => undefined), followStored: vi.fn<SessionService['followStored']>(async () => false),
        saveCurrentSessionToBook: vi.fn(async () => undefined),
    };
    const books = { get: vi.fn(async (): Promise<{ name: string; lastActiveAt: number } | undefined> => ({ name: 'Act 1', lastActiveAt: 7 })), list: vi.fn(async () => []) };
    const reconciler = { reconcileAll: vi.fn(), forcePushAll: vi.fn(), forcePullAll: vi.fn(), pullRestored: vi.fn() };
    const resolver = { resolve: vi.fn<SyncConflictResolver['resolve']>() };
    const backend = {
        id: 's3', authenticate: vi.fn(async () => undefined), restoreSnapshot: vi.fn(async () => undefined),
        locationId: vi.fn(async (create: boolean) => (create ? 'loc-1' : null)),
    };
    const activeDirection = vi.fn<() => SyncDirection | null>();
    const bookBackups = { prune: vi.fn<() => Promise<void>>() };
    const use = { isRunning: vi.fn<() => boolean>(), isInUse: vi.fn<() => boolean>() };
    let sync: SyncService;

    beforeEach(() => {
        vi.clearAllMocks();
        session.currentBookId.set('b1');
        backend.id = 's3';
        activeDirection.mockReturnValue('two-way');
        for (const asked of [use.isRunning, use.isInUse]) asked.mockReturnValue(false);
        bookBackups.prune.mockResolvedValue(undefined);
        resolver.resolve.mockResolvedValue(undefined);
        reconciler.reconcileAll.mockResolvedValue(reconciled(['b1']));
        TestBed.configureTestingModule({
            providers: [
                { provide: SessionService, useValue: session },
                { provide: BookRepository, useValue: books },
                { provide: OpenBookUse, useValue: use },
                { provide: SyncReconciler, useValue: reconciler },
                { provide: SyncConflictResolver, useValue: resolver },
                { provide: CollectionService, useValue: { load: vi.fn(async () => undefined) } },
                { provide: GameStateService, useValue: { status: signal('idle') } },
                { provide: PromptCloudSyncService, useValue: { registerBackendResolver: vi.fn() } },
                { provide: SnapshotService, useValue: { registerBackendResolver: vi.fn(), runRetentionInBackground: vi.fn() } },
                {
                    provide: SyncBackendResolver,
                    useValue: { getActiveBackend: vi.fn(async () => backend), activeBackendId: () => backend.id },
                },
                {
                    provide: AutoSyncScheduler,
                    useValue: { register: vi.fn(), activeDirection, notifySyncCompleted: vi.fn(), cancel: vi.fn(), recordRun: vi.fn() },
                },
                { provide: KVStore, useValue: new InMemoryKVStore() },
                { provide: BookBackupService, useValue: bookBackups },
            ],
        });
        sync = TestBed.inject(SyncService);
    });

    it('reloads a current Book the boot sync downloaded, saving the session first', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);

        await sync.bootSync();

        expect(session.loadBook).toHaveBeenCalledExactlyOnceWith('b1', true);
        expect(sync.remoteUpdateAvailable()).toBeNull();
    });

    it.each<SyncDirection>(['two-way', 'pull-only', 'push-only'])('runs the boot sync in the automatic direction %s', async direction => {
        activeDirection.mockReturnValue(direction);

        await sync.bootSync();

        expect(reconciler.reconcileAll).toHaveBeenCalledExactlyOnceWith(backend, direction, expect.anything(), expect.any(Function));
    });

    it('runs no boot sync while no automatic sync may run', async () => {
        activeDirection.mockReturnValue(null);

        await sync.bootSync();

        expect(reconciler.reconcileAll).not.toHaveBeenCalled();
    });

    it('only offers a current Book a later sync downloaded', async () => {
        await sync.syncAll();

        expect(session.loadBook).not.toHaveBeenCalled();
        expect(sync.remoteUpdateAvailable()).toEqual({ bookId: 'b1', remoteModifiedAt: 7 });
    });

    it.each<[string, SyncDirection | null]>([
        ['runs after it', 'two-way'],
        ['may not run', null],
    ])('only offers a current Book a manual sync downloaded while the boot sync waits behind it and %s', async (_case, direction) => {
        activeDirection.mockReturnValue(direction);
        reconciler.reconcileAll.mockResolvedValue(reconciled([])).mockResolvedValueOnce(reconciled(['b1']));

        await Promise.all([sync.syncAll(), sync.bootSync()]);

        expect(reconciler.reconcileAll).toHaveBeenCalledTimes(direction === null ? 1 : 2);
        expect(session.loadBook).not.toHaveBeenCalled();
        expect(sync.remoteUpdateAvailable()).toEqual({ bookId: 'b1', remoteModifiedAt: 7 });
    });

    it('reloads a current Book the boot sync downloaded after waiting behind a manual sync', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        reconciler.reconcileAll.mockResolvedValueOnce(reconciled([]));

        await Promise.all([sync.syncAll(), sync.bootSync()]);

        expect(session.loadBook).toHaveBeenCalledExactlyOnceWith('b1', true);
        expect(sync.remoteUpdateAvailable()).toBeNull();
    });

    it('rejects a failed sync only to its caller and frees the lock for the next one', async () => {
        backend.authenticate.mockRejectedValueOnce(new Error('offline'));

        await expect(sync.syncAll()).rejects.toThrow('offline');

        await expect(sync.syncAll()).resolves.toEqual(EMPTY_REPORT);
    });

    it('drops the kept versions beyond their limits once a sync has reconciled', async () => {
        await sync.syncAll();

        expect(bookBackups.prune).toHaveBeenCalledOnce();
        expect(bookBackups.prune.mock.invocationCallOrder[0]).toBeGreaterThan(reconciler.reconcileAll.mock.invocationCallOrder[0]);
    });

    it.each<[string, () => Promise<void>]>([
        ['fails', () => Promise.reject(new Error('idb down'))],
        ['never ends', () => new Promise(() => undefined)],
    ])('ends a sync as it went when dropping the kept versions %s', async (_case, prune) => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        bookBackups.prune.mockImplementation(prune);

        await expect(sync.syncAll()).resolves.toEqual(EMPTY_REPORT);
        await expect(sync.syncAll()).resolves.toEqual(EMPTY_REPORT);
    });

    describe.each<[string, 'forcePullAll' | 'pullRestored', () => Promise<unknown>]>([
        ['a force pull', 'forcePullAll', () => sync.forcePullAll({ skipSnapshot: true })],
        ['a restore', 'pullRestored', () => sync.restoreSnapshot('snap-1', { skipPreRestoreSnapshot: true })],
    ])('%s', (_what, pull, run) => {
        it('reloads a current Book it overwrote, the session saved before it, not over it', async () => {
            reconciler[pull].mockResolvedValue({ report: {}, activeBookGone: false, activeBookOverwritten: true });

            await run();

            expect(session.saveCurrentSessionToBook).toHaveBeenCalledExactlyOnceWith({ bumpTimestamp: false });
            expect(session.saveCurrentSessionToBook.mock.invocationCallOrder[0]).toBeLessThan(reconciler[pull].mock.invocationCallOrder[0]);
            expect(reconciler[pull]).toHaveBeenCalledExactlyOnceWith(backend, 'b1', expect.anything());
            expect(session.followStored).toHaveBeenCalledExactlyOnceWith('b1', expect.any(Function));
            use.isRunning.mockReturnValue(true);
            expect(session.followStored.mock.calls[0][1]()).toBe(false);
        });

        it('leaves the session alone when the current Book stays as it is', async () => {
            reconciler[pull].mockResolvedValue({ report: {}, activeBookGone: false, activeBookOverwritten: false });

            await run();

            expect(session.followStored).not.toHaveBeenCalled();
        });
    });

    it('only offers a current Book in use that the boot sync downloaded', async () => {
        use.isInUse.mockReturnValue(true);

        await sync.bootSync();

        expect(session.loadBook).not.toHaveBeenCalled();
        expect(sync.remoteUpdateAvailable()).toEqual({ bookId: 'b1', remoteModifiedAt: 7 });
    });

    it('leaves a current Book it deleted at the next sync when leaving it failed', async () => {
        reconciler.reconcileAll.mockResolvedValue(reconciled([])).mockResolvedValueOnce({ ...reconciled([]), deletedBookIds: new Set(['b1']) });
        session.followStored.mockRejectedValueOnce(new Error('idb down'));
        await expect(sync.syncAll()).rejects.toThrow('idb down');

        books.get.mockResolvedValueOnce(undefined);
        await sync.syncAll();

        expect(session.followStored).toHaveBeenCalledTimes(2);
    });

    it('tells the sync that only the current Book is in use', async () => {
        await sync.syncAll();
        const inUse: (id: string) => boolean = reconciler.reconcileAll.mock.calls[0][3];

        expect(inUse('b1')).toBe(false);
        use.isInUse.mockReturnValue(true);
        expect([inUse('b1'), inUse('b2')]).toEqual([true, false]);
    });

    it.each<[string, () => Promise<unknown>, () => SyncBaseline, string | null]>([
        ['a two-way sync', () => sync.syncAll(), () => reconciler.reconcileAll.mock.calls[0][2], 'loc-1'],
        ['a push-only sync', () => sync.syncAll('push-only'), () => reconciler.reconcileAll.mock.calls[0][2], 'loc-1'],
        ['a pull-only sync', () => sync.syncAll('pull-only'), () => reconciler.reconcileAll.mock.calls[0][2], null],
        ['a force push', () => sync.forcePushAll({ skipSnapshot: true }), () => reconciler.forcePushAll.mock.calls[0][1], 'loc-1'],
        ['a force pull', () => sync.forcePullAll({ skipSnapshot: true }), () => reconciler.forcePullAll.mock.calls[0][2], null],
        ['a restore', () => sync.restoreSnapshot('snap-1', { skipPreRestoreSnapshot: true }), () => reconciler.pullRestored.mock.calls[0][2], 'loc-1'],
    ])('hands %s the baselines of the location it runs on, with a new id when it writes the cloud', async (_what, run, baselineOf, location) => {
        for (const pull of [reconciler.forcePullAll, reconciler.pullRestored]) pull.mockResolvedValue({ report: {}, activeBookGone: false, activeBookOverwritten: false });

        await run();
        baselineOf().set('b1', { local: 1, remote: 2 });

        const store = TestBed.inject(SyncBaselineStore);
        expect(backend.locationId).toHaveBeenCalledExactlyOnceWith(location !== null);
        expect(store.open('s3', location).get('b1')).toEqual({ local: 1, remote: 2 });
        expect([store.open('s3', 'loc-2').get('b1'), store.open('file', location).get('b1')]).toEqual([undefined, undefined]);
    });

    describe('conflicts', () => {
        const left: SyncConflict = { bookId: 'b1', name: 'Act 1', outcome: 'left' };
        const kept: SyncConflict = { bookId: 'b1', name: 'Act 1', outcome: 'kept', copy: { id: 'c1', name: 'Act 1 (copy)' } };

        const told = () => TestBed.inject(AutoSyncNoticeService).notice()?.conflicts;

        const settleAs = (...conflicts: SyncConflict[]) => {
            reconciler.reconcileAll.mockImplementation(async () => reconciled([], [CONFLICT]));
            resolver.resolve.mockImplementation(async (_backend, _direction, _conflicts, _baseline, report) => { report.conflicts.push(...conflicts); });
        };

        it('are settled before the open Book is looked at, on the baselines of the sync', async () => {
            reconciler.reconcileAll.mockResolvedValue(reconciled(['copy'], [CONFLICT]));
            resolver.resolve.mockImplementation(async () => { session.currentBookId.set('copy'); });

            await sync.syncAll('pull-only');

            expect(resolver.resolve).toHaveBeenCalledExactlyOnceWith(
                backend as unknown as SyncBackend, 'pull-only', [CONFLICT], reconciler.reconcileAll.mock.calls[0][2], EMPTY_REPORT,
            );
            expect(sync.remoteUpdateAvailable()).toMatchObject({ bookId: 'copy' });
        });

        it('of an automatic sync are put out for a notice, those of a manual one only into its report', async () => {
            settleAs(kept);

            await expect(sync.syncAll()).resolves.toMatchObject({ conflicts: [kept] });
            expect(told()).toBeUndefined();

            await sync.bootSync();
            expect(told()).toEqual([kept]);
        });

        it('of an automatic sync that a manual one joins are only in its report', async () => {
            settleAs(kept);

            const automatic = sync.bootSync();
            await expect(sync.syncAll()).resolves.toMatchObject({ conflicts: [kept] });
            await automatic;

            expect(reconciler.reconcileAll).toHaveBeenCalledOnce();
            expect(told()).toBeUndefined();
        });

        it('left by push-only syncs are told once by automatic ones and each time by a manual one', async () => {
            const other: SyncConflict = { ...left, bookId: 'b2' };
            settleAs(left);
            await sync.bootSync();
            const first = told();
            expect(first).toEqual([left]);

            await sync.bootSync();
            expect(told()).toBe(first);

            settleAs(left, other);
            await expect(sync.syncAll('push-only')).resolves.toMatchObject({ conflicts: [left, other] });
            await expect(sync.syncAll('push-only')).resolves.toMatchObject({ conflicts: [left, other] });

            await sync.bootSync();
            expect(told()).toEqual([other]);
        });

        it('that kept a copy are told of every time', async () => {
            settleAs(kept);

            for (let i = 0; i < 2; i++) await expect(sync.syncAll()).resolves.toMatchObject({ conflicts: [kept] });
        });
    });

    it('counts the failures of the automatic syncs of each source apart', async () => {
        const errors: SyncReport['errors'] = [{ resource: 'book', id: 'b1', op: 'upload', message: 'full' }];
        reconciler.reconcileAll.mockImplementation(async () => ({ ...reconciled([]), totals: { ...EMPTY_REPORT, errors } }));
        const { notice } = TestBed.inject(AutoSyncNoticeService);
        await sync.bootSync();

        backend.id = 'file';
        await sync.bootSync();
        await flush();
        expect(notice()).toBeNull();

        await sync.bootSync();
        await flush();
        expect(notice()).toEqual({ conflicts: [], errors, names: ['Act 1'] });
    });
});
