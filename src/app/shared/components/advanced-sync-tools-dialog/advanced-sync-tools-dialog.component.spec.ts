import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MATERIAL_ANIMATIONS } from '@angular/material/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { OverlayContainer } from '@angular/cdk/overlay';
import type { Book } from '@app/core/models/types';
import { DialogService } from '@app/core/services/dialog.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { KVStore } from '@app/core/services/kv/kv-store';
import { LoadingService } from '@app/core/services/loading.service';
import { BookBackupEntry, BookBackupService } from '@app/core/services/sync/book-backup.service';
import { SnapshotService } from '@app/core/services/sync/snapshot.service';
import { SYNC_BACKENDS } from '@app/core/services/sync/sync-backends.providers';
import { SyncService } from '@app/core/services/sync/sync.service';
import type { SnapshotMeta, SyncError } from '@app/core/services/sync/sync.types';
import { InMemoryKVStore } from '@app/core/testing/in-memory-kv-store';
import { AdvancedSyncToolsDialogComponent } from './advanced-sync-tools-dialog.component';

const SNAPSHOTS_TAB = 1;
const BACKUPS_TAB = 2;

const ENTRIES: BookBackupEntry[] = [
    { key: 'b1|200', name: 'Act 1', replacedAt: 200, side: 'remote' },
    { key: 'b2|100', name: 'Act 2', replacedAt: 100, side: 'local' },
];

describe('AdvancedSyncToolsDialogComponent', () => {
    const backups = {
        list: vi.fn<BookBackupService['list']>(),
        restoreAsNew: vi.fn<BookBackupService['restoreAsNew']>(),
        remove: vi.fn<BookBackupService['remove']>(),
    };
    const sync = {
        forcePullAll: vi.fn<SyncService['forcePullAll']>(),
        restoreSnapshot: vi.fn<SyncService['restoreSnapshot']>(),
    };
    const listSnapshots = vi.fn<SnapshotService['listSnapshots']>();
    const confirm = vi.fn<DialogService['confirm']>();
    const snackBar = { open: vi.fn() };
    let overlay: HTMLElement;

    beforeEach(() => {
        vi.resetAllMocks();
        backups.list.mockResolvedValue(ENTRIES);
        listSnapshots.mockResolvedValue([]);
        backups.remove.mockResolvedValue(undefined);
        TestBed.configureTestingModule({
            providers: [
                { provide: MATERIAL_ANIMATIONS, useValue: { animationsDisabled: true } },
                { provide: KVStore, useValue: new InMemoryKVStore({ app_interface_language: 'en', sync_backend: 'file' }) },
                { provide: SnapshotService, useValue: { getDeviceId: () => 'device-1', listSnapshots } },
                { provide: BookBackupService, useValue: backups },
                { provide: SyncService, useValue: sync },
                { provide: SYNC_BACKENDS, useValue: { id: 'file', label: 'Local Folder', supportsBackgroundSync: true }, multi: true },
                { provide: GameStateService, useValue: { isBusy: signal(false) } },
                { provide: DialogService, useValue: { confirm } },
                { provide: LoadingService, useValue: { show: vi.fn(), hide: vi.fn() } },
                { provide: MatSnackBar, useValue: snackBar },
            ],
        });
        overlay = TestBed.inject(OverlayContainer).getContainerElement();
    });

    afterEach(() => {
        TestBed.inject(MatDialog).closeAll();
        vi.restoreAllMocks();
    });

    async function settle(): Promise<void> {
        for (let i = 0; i < 3; i++) {
            TestBed.tick();
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        TestBed.tick();
    }

    async function open(tab = 0): Promise<AdvancedSyncToolsDialogComponent> {
        const { componentInstance } = TestBed.inject(MatDialog).open(AdvancedSyncToolsDialogComponent);
        componentInstance.selectedTab = tab;
        await settle();
        return componentInstance;
    }

    const SNAPSHOT: SnapshotMeta = { id: 'snap-1', createdAt: 1, trigger: 'manual' } as SnapshotMeta;

    describe.each<[string, 'forcePullAll' | 'restoreSnapshot', (dialog: AdvancedSyncToolsDialogComponent) => Promise<void>, string, string]>([
        ['a force pull', 'forcePullAll', dialog => dialog.runForcePull(), 'Force Pull done.', 'Force Pull had 1 error(s)'],
        ['a restore', 'restoreSnapshot', dialog => dialog.restore(SNAPSHOT), 'Snapshot restored, on the cloud and on this device.', 'The cloud is restored, but this device had 1 error(s)'],
    ])('%s', (_what, method, run, done, failed) => {
        beforeEach(() => {
            confirm.mockResolvedValue(true);
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
        });

        it('says it is done and lists the versions it replaced', async () => {
            sync[method].mockResolvedValue({ downloaded: 2, deletedLocal: 1, errors: [], keptHere: [] });
            const dialog = await open(BACKUPS_TAB);
            backups.list.mockResolvedValue([ENTRIES[1]]);

            await run(dialog);
            await settle();

            expect(confirm.mock.calls[0][0]).toContain('(at most 3 versions per Book, for 14 days)');
            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(done), expect.any(String), { duration: expect.any(Number) });
            expect(snackBar.open.mock.calls[0][2].duration).toBeGreaterThan(0);
            expect(snackBar.open.mock.calls[0][0]).not.toContain('not in the snapshot');
            expect(overlay.textContent).toContain('1 version(s)');
        });

        it('cannot be closed until it is done', async () => {
            let end!: () => void;
            sync[method].mockReturnValue(new Promise(resolve => { end = () => resolve({ downloaded: 0, deletedLocal: 0, errors: [], keptHere: [] }); }));
            const dialog = await open();
            const closable = () => [!dialog.dialogRef.disableClose, !overlay.querySelector<HTMLButtonElement>('mat-dialog-actions button')!.disabled];
            expect(closable()).toEqual([true, true]);

            const ended = run(dialog);
            await settle();
            expect(closable()).toEqual([false, false]);

            end();
            await ended;
            await settle();
            expect(closable()).toEqual([true, true]);
        });

        it('tells of the Books it left as an error, with what it did', async () => {
            const errors: SyncError[] = [{ resource: 'book', id: 'b1', op: 'download', message: 'full' }];
            sync[method].mockResolvedValue({ downloaded: 2, deletedLocal: 1, errors, keptHere: [] });
            const dialog = await open();
            // A later message would replace this one.
            listSnapshots.mockRejectedValue(new Error('offline'));

            await run(dialog);

            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(failed), expect.any(String), { panelClass: ['snackbar-error'] });
            expect(snackBar.open.mock.calls[0][0]).toContain('Downloaded: 2, Removed local: 1.');
            expect(console.error).toHaveBeenCalledWith(expect.any(String), errors);
        });

        it('lists the versions it replaced before it stopped', async () => {
            sync[method].mockRejectedValue(new Error('offline'));
            const dialog = await open(BACKUPS_TAB);
            backups.list.mockResolvedValue([ENTRIES[1]]);

            await run(dialog);
            await settle();

            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('offline'), expect.any(String), { panelClass: ['snackbar-error'] });
            expect(overlay.textContent).toContain('1 version(s)');
        });
    });

    describe('a restore that leaves Books the snapshot does not have', () => {
        const ERRORS: SyncError[] = [{ resource: 'book', id: 'b1', op: 'download', message: 'full' }];

        beforeEach(() => { confirm.mockResolvedValue(true); });

        it.each<[string, SyncError[], string, object]>([
            ['done', [], 'to pick up the change.', { duration: 0 }],
            ['with errors', ERRORS, 'to pick up the change.', { panelClass: ['snackbar-error'] }],
        ])('names them after its message, which stays until it is closed: %s', async (_how, errors, end, config) => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            sync.restoreSnapshot.mockResolvedValue({ downloaded: 2, deletedLocal: 0, errors, keptHere: ['Act 2', 'Act 1'] });

            await (await open()).restore(SNAPSHOT);

            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith(
                expect.stringContaining(`${end} 2 Book(s) here are not in the snapshot and stay: Act 2, Act 1.`), expect.any(String), config,
            );
        });

        it('names the first five of more, and tells how many there are', async () => {
            sync.restoreSnapshot.mockResolvedValue({ downloaded: 0, deletedLocal: 0, errors: [], keptHere: ['1', '2', '3', '4', '5', '6'] });

            await (await open()).restore(SNAPSHOT);

            expect(snackBar.open.mock.calls[0][0]).toContain(' 6 Book(s) here are not in the snapshot and stay: 1, 2, 3, 4, 5, ….');
        });
    });

    it('names the backend in use as it names itself, a local folder as Local Folder', async () => {
        await open();

        expect(overlay.querySelector('.backend-tag')!.textContent!.trim()).toBe('Local Folder');
    });

    it('says of a restore that stops that the cloud may already be changed, and why it stopped', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        confirm.mockResolvedValue(true);
        sync.restoreSnapshot.mockRejectedValue(new Error('offline'));

        await (await open()).restore(SNAPSHOT);

        expect(snackBar.open.mock.calls.map(([text]) => text)).toEqual([
            'The restore stopped. The cloud may already be changed, so restore the snapshot again. Reason: offline',
        ]);
    });

    it('tells of a list of snapshots that fails in their tab, not that there is none, and lists them on the next try', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        listSnapshots.mockRejectedValueOnce(new Error('offline'));

        await open(SNAPSHOTS_TAB);

        expect(overlay.querySelector('[role="alert"]')!.textContent).toContain('Failed to list snapshots: offline');
        expect(overlay.textContent).not.toContain('No snapshots yet.');
        expect(overlay.textContent).not.toContain('0 snapshot(s)');
        expect(snackBar.open).not.toHaveBeenCalled();

        listSnapshots.mockResolvedValue([SNAPSHOT]);
        overlay.querySelector<HTMLButtonElement>('.snapshots-refresh')!.click();
        await settle();
        expect(overlay.querySelector('[role="alert"]')).toBeNull();
        expect(overlay.textContent).toContain('1 snapshot(s)');
    });

    it('lists the snapshots that loaded after an earlier list failed, though both were asked for by then', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let fail!: (e: Error) => void;
        listSnapshots.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
        const dialog = await open(SNAPSHOTS_TAB);
        listSnapshots.mockImplementation(async () => {
            fail(new Error('offline'));
            await new Promise(resolve => setTimeout(resolve, 0));
            return [SNAPSHOT];
        });

        await dialog.refreshSnapshots();
        await settle();

        expect(overlay.querySelector('[role="alert"]')).toBeNull();
        expect(overlay.textContent).toContain('1 snapshot(s)');
    });

    describe('the versions replaced by sync', () => {
        const rows = () => [...overlay.querySelectorAll<HTMLElement>('.backups-table tr.mat-mdc-row')];
        const cells = (row: HTMLElement) => [...row.querySelectorAll('td')].map(td => td.textContent?.trim()).slice(0, 3);
        const names = () => rows().map(row => cells(row)[0]);

        async function click(target: ParentNode, selector: string): Promise<void> {
            target.querySelector<HTMLButtonElement>(selector)!.click();
            await settle();
        }

        it('lists each version with its Book, the time and whose version it is, and says how long it stays', async () => {
            await open(BACKUPS_TAB);

            expect(rows().map(cells)).toEqual([
                ['Act 1', expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/), 'Cloud'],
                ['Act 2', expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/), 'This device'],
            ]);
            expect(overlay.textContent).toContain('2 version(s)');
            expect(overlay.textContent).toContain('the 3 newest of each Book stay, for 14 days');
        });

        it('names the two buttons of a row for a screen reader', async () => {
            await open(BACKUPS_TAB);

            expect([...rows()[0].querySelectorAll('button')].map(b => b.getAttribute('aria-label'))).toEqual(['Save as a new Book', 'Delete']);
        });

        it('says there is none', async () => {
            backups.list.mockResolvedValue([]);

            await open(BACKUPS_TAB);

            expect(rows()).toEqual([]);
            expect(overlay.textContent).toContain('No replaced version is kept on this device.');
        });

        it('tells of a list that fails in the tab, not that there is none, and lists them on the next try', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            backups.list.mockRejectedValueOnce(new Error('idb down'));

            await open(BACKUPS_TAB);

            expect(overlay.textContent).toContain('Failed to list the replaced versions: idb down');
            expect(overlay.textContent).not.toContain('No replaced version is kept on this device.');
            expect(snackBar.open).not.toHaveBeenCalled();

            await click(overlay, '.backups-refresh');
            expect(names()).toEqual(['Act 1', 'Act 2']);
        });

        it('saves a version as a new Book and names it', async () => {
            backups.restoreAsNew.mockResolvedValue({ id: 'new', name: 'Act 1 (restored)' } as Book);
            await open(BACKUPS_TAB);

            await click(rows()[0], '.backup-restore');

            expect(backups.restoreAsNew).toHaveBeenCalledExactlyOnceWith('b1|200');
            expect(snackBar.open).toHaveBeenCalledWith('Saved as the new Book "Act 1 (restored)".', expect.any(String), { duration: 4000 });
            expect(names()).toEqual(['Act 1', 'Act 2']);
        });

        it('says a version is no longer kept and lists them again', async () => {
            backups.restoreAsNew.mockResolvedValue(null);
            await open(BACKUPS_TAB);
            backups.list.mockResolvedValue([ENTRIES[1]]);

            await click(rows()[0], '.backup-restore');

            expect(snackBar.open).toHaveBeenCalledWith('That version is no longer kept.', expect.any(String), { duration: 4000 });
            expect(names()).toEqual(['Act 2']);
        });

        it('deletes a version only once the deletion is confirmed', async () => {
            await open(BACKUPS_TAB);
            confirm.mockResolvedValueOnce(false);

            await click(rows()[1], '.backup-delete');
            expect(backups.remove).not.toHaveBeenCalled();
            expect(confirm.mock.calls[0][0]).toContain('"Act 2"');

            confirm.mockResolvedValueOnce(true);
            await click(rows()[1], '.backup-delete');
            expect(backups.remove).toHaveBeenCalledExactlyOnceWith('b2|100');
            expect(names()).toEqual(['Act 1']);
        });

        it.each([
            ['saving', '.backup-restore', 'restoreAsNew', 'Saving as a new Book failed: idb down'],
            ['deleting', '.backup-delete', 'remove', 'Delete failed: idb down'],
        ] as const)('tells of %s a version that fails and keeps it listed', async (_case, button, method, message) => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            confirm.mockResolvedValue(true);
            backups[method].mockRejectedValue(new Error('idb down'));
            await open(BACKUPS_TAB);

            await click(rows()[0], button);

            expect(snackBar.open).toHaveBeenCalledWith(message, expect.any(String), { panelClass: ['snackbar-error'] });
            expect(names()).toEqual(['Act 1', 'Act 2']);
        });
    });
});
