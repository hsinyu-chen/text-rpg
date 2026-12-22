import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { InMemoryKVStore } from '../../testing/in-memory-kv-store';
import { CollectionService } from '../collection.service';
import { GameStateService } from '../game-state.service';
import { KVStore } from '../kv/kv-store';
import { SessionService } from '../session.service';
import { BookRepository } from '../storage/book.repository';
import { AutoSyncScheduler } from './auto-sync-scheduler.service';
import { BookBackupService } from './book-backup.service';
import { PromptCloudSyncService } from './prompt-cloud-sync.service';
import { SnapshotService } from './snapshot.service';
import { SyncBackendResolver } from './sync-backend-resolver.service';
import { SyncReconciler } from './sync-reconciler.service';
import { SyncService } from './sync.service';
import type { SyncDirection } from './sync.types';

function reconciled(downloaded: string[]) {
    return { totals: {}, downloadedBookIds: new Set(downloaded), deletedBookIds: new Set() };
}

describe('SyncService and the current Book', () => {
    const session = { currentBookId: signal<string | null>('b1'), loadBook: vi.fn(async () => undefined), unloadCurrentSession: vi.fn() };
    const books = { get: vi.fn(async () => ({ lastActiveAt: 7 })), list: vi.fn(async () => []) };
    const reconciler = { reconcileAll: vi.fn(), forcePullAll: vi.fn() };
    const backend = { authenticate: vi.fn(async () => undefined) };
    const activeDirection = vi.fn<() => SyncDirection | null>();
    const bookBackups = { prune: vi.fn<() => Promise<void>>() };
    let sync: SyncService;

    beforeEach(() => {
        vi.clearAllMocks();
        session.currentBookId.set('b1');
        activeDirection.mockReturnValue('two-way');
        bookBackups.prune.mockResolvedValue(undefined);
        reconciler.reconcileAll.mockResolvedValue(reconciled(['b1']));
        TestBed.configureTestingModule({
            providers: [
                { provide: SessionService, useValue: session },
                { provide: BookRepository, useValue: books },
                { provide: SyncReconciler, useValue: reconciler },
                { provide: CollectionService, useValue: { load: vi.fn(async () => undefined) } },
                { provide: GameStateService, useValue: { status: signal('idle') } },
                { provide: PromptCloudSyncService, useValue: { registerBackendResolver: vi.fn() } },
                { provide: SnapshotService, useValue: { registerBackendResolver: vi.fn(), runRetentionInBackground: vi.fn() } },
                {
                    provide: SyncBackendResolver,
                    useValue: { getActiveBackend: vi.fn(async () => backend), activeBackendId: () => 's3' },
                },
                {
                    provide: AutoSyncScheduler,
                    useValue: { register: vi.fn(), activeDirection, notifySyncCompleted: vi.fn(), recordRun: vi.fn() },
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

        expect(reconciler.reconcileAll).toHaveBeenCalledExactlyOnceWith(backend, direction);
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

        await expect(sync.syncAll()).resolves.toEqual({});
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

        await expect(sync.syncAll()).resolves.toEqual({});
        await expect(sync.syncAll()).resolves.toEqual({});
    });

    it('reloads a current Book a force pull overwrote without saving the session', async () => {
        reconciler.forcePullAll.mockResolvedValue({ report: {}, activeBookGone: false, activeBookOverwritten: true });

        await sync.forcePullAll({ skipSnapshot: true });

        expect(reconciler.forcePullAll).toHaveBeenCalledWith(expect.anything(), 'b1');
        expect(session.loadBook).toHaveBeenCalledExactlyOnceWith('b1', false);
    });
});
