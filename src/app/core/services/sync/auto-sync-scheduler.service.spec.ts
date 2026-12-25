import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';
import { InMemoryKVStore } from '../../testing/in-memory-kv-store';
import { CollectionService } from '../collection.service';
import { GameStateService } from '../game-state.service';
import { KVStore } from '../kv/kv-store';
import { OpenBookUse } from '../open-book-use.service';
import { SessionService } from '../session.service';
import { BookRepository } from '../storage/book.repository';
import { AutoSyncScheduler } from './auto-sync-scheduler.service';
import { BookBackupService } from './book-backup.service';
import { PromptCloudSyncService } from './prompt-cloud-sync.service';
import { SnapshotService } from './snapshot.service';
import { SYNC_BACKENDS } from './sync-backends.providers';
import { SyncConflictResolver } from './sync-conflict-resolver.service';
import { SyncReconciler } from './sync-reconciler.service';
import { SyncService } from './sync.service';
import type { SyncBackend, SyncBackendId, SyncDirection } from './sync.types';
import { WINDOW } from '@app/core/tokens/window.token';

const MAX_FAILURES = 3;
const DEBOUNCE_MS = 60_000;
const ONLINE_SETTLE_MS = 5_000;

function backend(id: SyncBackendId) {
    return {
        id,
        label: id,
        supportsBackgroundSync: id !== 'gdrive',
        isReady: () => true,
        isAuthenticated: vi.fn(() => true),
        configFingerprint: () => id,
        initAsync: vi.fn(async () => undefined),
        authenticate: vi.fn(async () => undefined),
        locationId: vi.fn(async () => 'loc-1'),
        restoreSnapshot: vi.fn(async () => undefined),
        writeSettings: vi.fn(async () => undefined),
    };
}

/** Long enough for every run that can start to have started and ended. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 10));

/** `SyncService`, the scheduler and the resolver as they are, on a push-only local folder; S3 is pull-only and Google Drive runs no automatic sync. */
describe('AutoSyncScheduler and SyncService', () => {
    const snackBar = { open: vi.fn() };
    const status = signal<string>('idle');
    const lastSavedAt = signal(0);
    /** What reached a source, in order. */
    let runs: string[];
    /** What every run waits on before it ends. */
    let gate: Promise<void>;
    let file: ReturnType<typeof backend>;
    let gdrive: ReturnType<typeof backend>;
    let kv: InMemoryKVStore;
    let sync: SyncService;
    let scheduler: AutoSyncScheduler;
    let online: MockInstance<() => boolean>;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        status.set('idle');
        lastSavedAt.set(0);
        runs = [];
        gate = Promise.resolve();
        file = backend('file');
        gdrive = backend('gdrive');
        kv = new InMemoryKVStore({ app_interface_language: 'en', sync_backend: 'file', sync_auto_file: 'push-only', sync_auto_s3: 'pull-only' });
        const reach = async <T>(run: string, result: T): Promise<T> => {
            runs.push(run);
            await gate;
            return result;
        };
        file.writeSettings.mockImplementation(() => reach('file settings', undefined));
        TestBed.configureTestingModule({
            providers: [
                { provide: KVStore, useValue: kv },
                ...[gdrive, file, backend('s3')].map(b => ({ provide: SYNC_BACKENDS, useValue: b, multi: true })),
                { provide: MatSnackBar, useValue: snackBar },
                {
                    provide: SyncReconciler,
                    useValue: {
                        reconcileAll: (to: SyncBackend, direction: SyncDirection) => reach(`${to.id} ${direction}`, {
                            totals: { uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] },
                            downloadedBookIds: new Set(), deletedBookIds: new Set(), conflicts: [],
                        }),
                        forcePushAll: (to: SyncBackend) => reach(`${to.id} force push`, { errors: [] }),
                        forcePullAll: (to: SyncBackend) => reach(`${to.id} force pull`, { report: { errors: [] }, activeBookGone: false, activeBookOverwritten: false }),
                        pullRestored: (to: SyncBackend) => reach(`${to.id} restore`, { report: { errors: [], keptHere: [] }, activeBookGone: false, activeBookOverwritten: false }),
                    },
                },
                { provide: SyncConflictResolver, useValue: { resolve: async () => undefined } },
                {
                    provide: SessionService,
                    useValue: {
                        lastSavedAt, currentBookId: signal(null),
                        saveCurrentSessionToBook: async () => {
                            lastSavedAt.set(Date.now());
                            // Storage and sources take long enough for the effects to run; the fakes here answer at once.
                            TestBed.tick();
                        },
                    },
                },
                { provide: BookRepository, useValue: {} },
                { provide: OpenBookUse, useValue: { isRunning: () => false, isInUse: () => false } },
                { provide: CollectionService, useValue: { load: vi.fn(async () => undefined) } },
                { provide: GameStateService, useValue: { status } },
                { provide: PromptCloudSyncService, useValue: { registerBackendResolver: vi.fn() } },
                { provide: SnapshotService, useValue: { registerBackendResolver: vi.fn(), runRetentionInBackground: vi.fn() } },
                { provide: BookBackupService, useValue: { prune: async () => undefined } },
            ],
        });
        online = vi.spyOn(TestBed.inject(WINDOW).navigator, 'onLine', 'get').mockReturnValue(true);
        sync = TestBed.inject(SyncService);
        scheduler = TestBed.inject(AutoSyncScheduler);
        // The first look at each source's configuration clears the failure count, as at app start.
        TestBed.tick();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    /** Holds every run from now on until the returned function is called. */
    function hold(): () => void {
        let release!: () => void;
        gate = new Promise(resolve => { release = resolve; });
        return release;
    }

    describe('the direction an automatic sync goes', () => {
        it('is the mode of the chosen source', () => {
            expect(scheduler.activeDirection()).toBe('push-only');

            sync.setActiveBackend('s3');

            expect(scheduler.activeDirection()).toBe('pull-only');
        });

        it.each<[string, () => void]>([
            ['the source runs no automatic sync', () => sync.setActiveBackend('gdrive')],
            ['the mode is off', () => sync.setAutoSyncMode('file', 'off')],
            ['the access to the source lapsed', () => file.isAuthenticated.mockReturnValue(false)],
            ['what was triggered is cancelled', () => scheduler.cancel()],
        ])('is none while %s', (_case, change) => {
            change();

            expect(scheduler.activeDirection()).toBeNull();
        });
    });

    describe('failures', () => {
        it('turns auto-sync off after three runs fail in a row, and says so once', async () => {
            file.authenticate.mockRejectedValue(new Error('offline'));

            for (let i = 0; i < MAX_FAILURES; i++) {
                expect(kv.get('sync_auto_file')).toBe('push-only');
                scheduler.schedule(true);
                await settle();
            }

            expect(kv.get('sync_auto_file')).toBe('off');
            expect(snackBar.open).toHaveBeenCalledOnce();
        });

        it('keeps auto-sync on however often runs fail while the browser is offline', async () => {
            file.authenticate.mockRejectedValue(new Error('offline'));
            online.mockReturnValue(false);

            for (let i = 0; i < MAX_FAILURES; i++) {
                scheduler.schedule(true);
                await settle();
            }
            await sync.bootSync();

            expect(kv.get('sync_auto_file')).toBe('push-only');
            expect(snackBar.open).not.toHaveBeenCalled();
        });

        it('counts a skipped run neither as a failure nor as a completed sync', async () => {
            const completed = vi.spyOn(scheduler, 'notifySyncCompleted');
            status.set('generating');

            for (let i = 0; i < MAX_FAILURES; i++) {
                scheduler.schedule(true);
                await settle();
            }

            expect(runs).toEqual([]);
            expect(completed).not.toHaveBeenCalled();
            expect(console.warn).not.toHaveBeenCalled();
            expect(kv.get('sync_auto_file')).toBe('push-only');
        });
    });

    describe.each<[string, () => unknown]>([
        ['an automatic sync', () => scheduler.schedule(true)],
        ['a manual sync', () => sync.syncAll()],
        ['a force push', () => sync.forcePushAll({ skipSnapshot: true })],
    ])('an automatic sync queued behind %s', (_case, start) => {
        it.each<[string, () => void, string[]]>([
            ['runs as triggered while nothing changes', () => undefined, ['file push-only']],
            ['follows the source chosen meanwhile, in its own direction', () => sync.setActiveBackend('s3'), ['s3 pull-only']],
            ['runs nowhere once a source that runs no automatic sync is chosen', () => sync.setActiveBackend('gdrive'), []],
            ['runs nowhere once a source whose mode is off is chosen', () => {
                sync.setAutoSyncMode('s3', 'off');
                sync.setActiveBackend('s3');
            }, []],
            ['runs nowhere once the mode is off', () => sync.setAutoSyncMode('file', 'off'), []],
            ['runs nowhere while a turn is generated', () => status.set('generating'), []],
        ])('%s', async (_what, change, expected) => {
            const release = hold();
            void start();
            await settle();
            expect(runs).toHaveLength(1);
            scheduler.schedule(true);
            await settle();

            change();
            release();
            await settle();

            expect(runs.slice(1)).toEqual(expected);
            expect(gdrive.initAsync).not.toHaveBeenCalled();
            expect(console.warn).not.toHaveBeenCalled();
        });
    });

    describe('around a restore', () => {
        const restore = () => sync.restoreSnapshot('snap-1', { skipPreRestoreSnapshot: true });

        it('drops a sync triggered while the restore waits for its turn', async () => {
            const release = hold();
            void sync.syncAll();
            await settle();
            const restored = restore();
            scheduler.schedule(true);
            await settle();

            release();
            await restored;
            await settle();

            expect(runs).toEqual(['file two-way', 'file restore']);
        });

        it('drops a sync triggered while the restore runs, and runs the next one', async () => {
            const release = hold();
            const restored = restore();
            await settle();
            scheduler.schedule(true);
            await settle();

            release();
            await restored;
            await settle();
            expect(runs).toEqual(['file restore']);

            scheduler.schedule(true);
            await settle();
            expect(runs).toEqual(['file restore', 'file push-only']);
        });

        it('drops the sync of a save made before the restore, its wait ending after it', async () => {
            vi.useFakeTimers();
            scheduler.schedule();
            await restore();

            await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

            expect(runs).toEqual(['file restore']);
        });

        it('leaves a flush after the restore nothing to run from a save made before it', async () => {
            scheduler.schedule();
            await restore();

            scheduler.flush();
            await settle();

            expect(runs).toEqual(['file restore']);
        });
    });

    it.each<[string, () => Promise<unknown>]>([
        ['restore', () => sync.restoreSnapshot('snap-1', { skipPreRestoreSnapshot: true })],
        ['force pull', () => sync.forcePullAll({ skipSnapshot: true })],
    ])('a %s leaves no sync behind for the save of the open Book it starts with, and the next save has one', async (what, start) => {
        vi.useFakeTimers();
        await start();
        expect(lastSavedAt()).toBeGreaterThan(0);

        await vi.advanceTimersByTimeAsync(2 * DEBOUNCE_MS);
        expect(runs).toEqual([`file ${what}`]);

        lastSavedAt.set(Date.now());
        TestBed.tick();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(runs).toEqual([`file ${what}`, 'file push-only']);
    });

    describe('the wait after a save', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        it('runs one sync once no save came for a minute, on the source chosen by then', async () => {
            scheduler.schedule();
            await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
            scheduler.schedule();
            sync.setActiveBackend('s3');
            await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
            expect(runs).toEqual([]);

            await vi.advanceTimersByTimeAsync(1);

            expect(runs).toEqual(['s3 pull-only']);
        });

        it('is cut short by a flush, which does nothing without a save waiting', async () => {
            scheduler.flush();
            await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
            expect(runs).toEqual([]);

            scheduler.schedule();
            scheduler.flush();
            await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

            expect(runs).toEqual(['file push-only']);
        });
    });

    describe('the time the last sync ended', () => {
        it.each<[string, () => unknown]>([
            ['an automatic sync', () => scheduler.schedule(true)],
            ['the sync at start-up', () => sync.bootSync()],
            ['a sync by hand', () => sync.syncAll()],
            ['a force pull', () => sync.forcePullAll({ skipSnapshot: true })],
            ['a restore', () => sync.restoreSnapshot('snap-1', { skipPreRestoreSnapshot: true })],
        ])('is told once %s has ended', async (_case, start) => {
            const release = hold();
            void start();
            await settle();
            expect(scheduler.lastSyncAt()).toBe(0);

            release();
            await settle();

            expect(scheduler.lastSyncAt()).toBeGreaterThan(0);
        });

        it('stays as it was after a sync that failed', async () => {
            file.authenticate.mockRejectedValue(new Error('offline'));

            scheduler.schedule(true);
            await settle();

            expect(scheduler.lastSyncAt()).toBe(0);
        });
    });

    describe('a manual sync asked for while an automatic one runs', () => {
        it('joins it and shares its report when both go the same way', async () => {
            const release = hold();
            scheduler.schedule(true);
            await settle();
            const manual = sync.syncAll('push-only');
            await settle();

            release();

            await expect(manual).resolves.toEqual({ uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] });
            await settle();
            expect(runs).toEqual(['file push-only']);
        });

        it('runs after it when they go different ways', async () => {
            const release = hold();
            scheduler.schedule(true);
            await settle();
            const manual = sync.syncAll();
            await settle();
            expect(runs).toEqual(['file push-only']);

            release();

            await expect(manual).resolves.toEqual({ uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] });
            expect(runs).toEqual(['file push-only', 'file two-way']);
        });

        it('runs after it on the source chosen meanwhile, though both go the same way', async () => {
            sync.setAutoSyncMode('file', 'two-way');
            const release = hold();
            scheduler.schedule(true);
            await settle();
            sync.setActiveBackend('s3');
            const manual = sync.syncAll();
            await settle();
            expect(runs).toEqual(['file two-way']);

            release();

            await expect(manual).resolves.toEqual({ uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] });
            expect(runs).toEqual(['file two-way', 's3 two-way']);
        });
    });

    it.each<[string, () => Promise<unknown>, string]>([
        ['a force push', () => sync.forcePushAll({ skipSnapshot: true }), 'file force push'],
        ['an upload of the settings', () => sync.uploadSettings('{}'), 'file settings'],
    ])('a manual sync never joins %s, and runs after it', async (_case, start, first) => {
        const release = hold();
        void start();
        await settle();
        const manual = sync.syncAll();
        await settle();
        expect(runs).toEqual([first]);

        release();

        await expect(manual).resolves.toEqual({ uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] });
        expect(runs).toEqual([first, 'file two-way']);
    });

    describe('once the browser is online again', () => {
        beforeEach(() => { vi.useFakeTimers(); });

        const comesOnline = () => TestBed.inject(WINDOW).dispatchEvent(new Event('online'));

        it('runs one sync when the connection has settled, whatever was synced a moment ago', async () => {
            await sync.syncAll('push-only');
            runs = [];

            comesOnline();
            await vi.advanceTimersByTimeAsync(ONLINE_SETTLE_MS - 1);
            comesOnline();
            await vi.advanceTimersByTimeAsync(ONLINE_SETTLE_MS - 1);
            expect(runs).toEqual([]);

            await vi.advanceTimersByTimeAsync(1);
            expect(runs).toEqual(['file push-only']);
        });

        it('runs none while the mode is off', async () => {
            sync.setAutoSyncMode('file', 'off');

            comesOnline();
            await vi.advanceTimersByTimeAsync(ONLINE_SETTLE_MS);

            expect(runs).toEqual([]);
        });
    });

    describe('the sync at start-up', () => {
        it.each<SyncDirection>(['two-way', 'pull-only', 'push-only'])('goes the way of the %s mode', async mode => {
            sync.setAutoSyncMode('file', mode);

            await sync.bootSync();

            expect(runs).toEqual([`file ${mode}`]);
        });

        it('does not run while the mode is off', async () => {
            sync.setAutoSyncMode('file', 'off');

            await sync.bootSync();

            expect(runs).toEqual([]);
        });

        it('does not run once the mode is turned off while it waits for its turn', async () => {
            const release = hold();
            void sync.forcePushAll({ skipSnapshot: true });
            await settle();
            const booted = sync.bootSync();

            sync.setAutoSyncMode('file', 'off');
            release();
            await booted;

            expect(runs).toEqual(['file force push']);
        });

        it('counts its failure with those of the automatic syncs', async () => {
            file.authenticate.mockRejectedValue(new Error('offline'));
            for (let i = 1; i < MAX_FAILURES; i++) {
                scheduler.schedule(true);
                await settle();
            }
            expect(kv.get('sync_auto_file')).toBe('push-only');

            await sync.bootSync();

            expect(kv.get('sync_auto_file')).toBe('off');
        });
    });
});
