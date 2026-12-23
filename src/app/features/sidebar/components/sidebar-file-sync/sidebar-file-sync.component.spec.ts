import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpClient } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { LOCALES } from '@app/core/constants/locales';
import { I18nService } from '@app/core/i18n';
import { DialogService } from '@app/core/services/dialog.service';
import { FileSystemService } from '@app/core/services/file-system.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { LoadingService } from '@app/core/services/loading.service';
import { SessionService, type FileLoadOutcome, type SessionMark } from '@app/core/services/session.service';
import { FileRepository } from '@app/core/services/storage/file.repository';
import { fakeFolder } from '@app/core/testing/fake-folder';
import type { SyncDialogData } from '@app/shared/components/sync-dialog/sync-dialog.component';
import { SidebarFileSyncComponent } from './sidebar-file-sync.component';

const MARK: SessionMark = { generation: 4 };

describe('SidebarFileSyncComponent loading files from the folder', () => {
    const session = {
        mark: vi.fn(() => MARK),
        loadFiles: vi.fn<(from: string, bumpTimestamp: boolean, session?: SessionMark) => Promise<FileLoadOutcome>>(),
    };
    const hasHandle = signal(true);
    const fileSystem = { hasHandle, selectDirectory: vi.fn(async () => { hasHandle.set(true); }), syncDiskToDb: vi.fn() };
    const dialog = { confirm: vi.fn<() => Promise<boolean>>() };
    const snackBar = { open: vi.fn() };
    const loadedFiles = signal(new Map<string, string>());

    function makeComponent(): SidebarFileSyncComponent {
        TestBed.configureTestingModule({
            providers: [
                { provide: GameStateService, useValue: { loadedFiles } },
                { provide: FileSystemService, useValue: fileSystem },
                { provide: MatDialog, useValue: {} },
                { provide: DialogService, useValue: dialog },
                { provide: LoadingService, useValue: { show: vi.fn(), hide: vi.fn() } },
                { provide: MatSnackBar, useValue: snackBar },
                { provide: SessionService, useValue: session },
                { provide: I18nService, useValue: { translate: (k: string) => k } },
            ],
        });
        // Constructed directly: loading needs no view, and skipping it avoids resolving the external template.
        return TestBed.runInInjectionContext(() => new SidebarFileSyncComponent());
    }

    beforeEach(() => {
        vi.clearAllMocks();
        TestBed.resetTestingModule();
        hasHandle.set(true);
        loadedFiles.set(new Map([['x', 'y']]));
        session.loadFiles.mockResolvedValue('loaded');
        dialog.confirm.mockResolvedValue(true);
    });

    it('takes the session mark before the confirm dialog and loads the folder into that session', async () => {
        dialog.confirm.mockImplementationOnce(async () => {
            expect(session.mark).toHaveBeenCalledOnce();
            return true;
        });

        await makeComponent().loadFilesOnly();

        expect(dialog.confirm).toHaveBeenCalledOnce();
        expect(session.loadFiles).toHaveBeenCalledExactlyOnceWith('folder', true, MARK);
        expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('sidebar.fileSync.loadSuccess', 'ui.CLOSE', { duration: 3000 });
    });

    it('takes the session mark before the folder picker', async () => {
        hasHandle.set(false);
        fileSystem.selectDirectory.mockImplementationOnce(async () => {
            expect(session.mark).toHaveBeenCalledOnce();
            hasHandle.set(true);
        });

        await makeComponent().loadFilesOnly();

        expect(fileSystem.selectDirectory).toHaveBeenCalledOnce();
        expect(session.loadFiles).toHaveBeenCalledExactlyOnceWith('folder', true, MARK);
    });

    it('leaves reading the folder to the queued load', async () => {
        await makeComponent().loadFilesOnly();

        expect(fileSystem.syncDiskToDb).not.toHaveBeenCalled();
    });

    it('leaves the message to the session when the open Book changed before the load', async () => {
        session.loadFiles.mockResolvedValueOnce('sessionChanged');

        await makeComponent().loadFilesOnly();

        expect(snackBar.open).not.toHaveBeenCalled();
    });

    it('leaves the message to the session when the folder was refused', async () => {
        session.loadFiles.mockResolvedValueOnce('folderRefused');

        await makeComponent().loadFilesOnly();

        expect(snackBar.open).not.toHaveBeenCalled();
    });

    it('says the load failed when reading or saving the files failed', async () => {
        session.loadFiles.mockResolvedValueOnce('failed');

        await makeComponent().loadFilesOnly();

        expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('sidebar.fileSync.loadFailed', 'ui.CLOSE', { duration: 5000 });
    });

    it('loads nothing when the confirm dialog is cancelled', async () => {
        dialog.confirm.mockResolvedValueOnce(false);

        await makeComponent().loadFilesOnly();

        expect(session.loadFiles).not.toHaveBeenCalled();
    });
});

describe('SidebarFileSyncComponent syncing with the folder', () => {
    const { BASIC_SETTINGS, STORY_OUTLINE } = LOCALES['English'].coreFilenames;
    const alert = vi.fn(async () => undefined);
    const open = vi.fn<(component: unknown, config: { data: SyncDialogData }) => void>();

    /** Syncs `disk` with an open Book of `ofBook`, while `file_store` holds the files of the Book another tab opened later. */
    async function sync(ofBook: Record<string, string>, disk: Record<string, string>): Promise<void> {
        const files = [BASIC_SETTINGS, STORY_OUTLINE].map(name => ({ name, content: 'of the other Book' }));
        TestBed.configureTestingModule({
            providers: [
                FileSystemService,
                { provide: HttpClient, useValue: {} },
                { provide: FileRepository, useValue: { list: async () => files } },
                { provide: GameStateService, useValue: { loadedFiles: signal(new Map(Object.entries(ofBook))) } },
                { provide: MatDialog, useValue: { open } },
                { provide: DialogService, useValue: { alert } },
                { provide: I18nService, useValue: { translate: (k: string) => k } },
                ...[LoadingService, MatSnackBar, SessionService].map(token => ({ provide: token, useValue: {} })),
            ],
        });
        TestBed.inject(FileSystemService).directoryHandle.set(fakeFolder(disk).handle);
        await TestBed.runInInjectionContext(() => new SidebarFileSyncComponent()).syncToDisk();
    }

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('proposes what the open Book holds, not what another tab put into file_store', async () => {
        await sync({ [BASIC_SETTINGS]: 'played' }, { [BASIC_SETTINGS]: 'on disk' });

        expect(open).toHaveBeenCalledOnce();
        expect(open.mock.calls[0][1].data.items).toEqual([
            { name: BASIC_SETTINGS, localContent: 'played', remoteContent: 'on disk', status: 'changed', selected: true },
        ]);
    });

    it('says a folder that matches the open Book is in sync', async () => {
        await sync({ [BASIC_SETTINGS]: 'played' }, { [BASIC_SETTINGS]: 'played' });

        expect(alert).toHaveBeenCalledExactlyOnceWith('sidebar.fileSync.alreadyInSync');
        expect(open).not.toHaveBeenCalled();
    });
});
