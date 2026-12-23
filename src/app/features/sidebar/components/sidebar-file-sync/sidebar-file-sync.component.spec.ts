import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpClient } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { LOCALES } from '@app/core/constants/locales';
import { I18nService } from '@app/core/i18n';
import { CacheManagerService } from '@app/core/services/cache-manager.service';
import { DialogService } from '@app/core/services/dialog.service';
import { FileSystemService } from '@app/core/services/file-system.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { LoadingService } from '@app/core/services/loading.service';
import { SessionService, type FileLoadOutcome, type SessionMark } from '@app/core/services/session.service';
import { FileRepository } from '@app/core/services/storage/file.repository';
import { fakeFolder, type FakeFolder } from '@app/core/testing/fake-folder';
import { SyncDialogComponent, type SyncDialogData } from '@app/shared/components/sync-dialog/sync-dialog.component';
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

    /** Syncs `folder` with an open Book of `ofBook`, while `file_store` holds the files of the Book another tab opened later. */
    async function sync(ofBook: Record<string, string>, folder: FakeFolder): Promise<void> {
        const files = [BASIC_SETTINGS, STORY_OUTLINE].map(name => ({ name, content: 'of the other Book' }));
        TestBed.configureTestingModule({
            providers: [
                FileSystemService,
                { provide: HttpClient, useValue: {} },
                { provide: FileRepository, useValue: { list: async () => files } },
                { provide: GameStateService, useValue: { loadedFiles: signal(new Map(Object.entries(ofBook))) } },
                { provide: MatDialog, useValue: { open } },
                { provide: DialogService, useValue: { alert } },
                { provide: I18nService, useValue: { translate: (k: string, params?: Record<string, string>) => [k, ...Object.values(params ?? {})].join(' ') } },
                { provide: SessionService, useValue: { mark: () => MARK } },
                ...[LoadingService, MatSnackBar].map(token => ({ provide: token, useValue: {} })),
            ],
        });
        TestBed.inject(FileSystemService).directoryHandle.set(folder.handle);
        await TestBed.runInInjectionContext(() => new SidebarFileSyncComponent()).syncToDisk();
    }

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    it('opens the dialog on what the open Book holds, not on what another tab put into file_store, with the session compared', async () => {
        const folder = fakeFolder({ [BASIC_SETTINGS]: 'on disk' });

        await sync({ [BASIC_SETTINGS]: 'played' }, folder);

        expect(open).toHaveBeenCalledOnce();
        expect(open.mock.calls[0][1].data).toEqual({
            files: [{ name: BASIC_SETTINGS, book: 'played', folder: 'on disk' }],
            folder: folder.handle,
            session: MARK,
        });
    });

    it('says a folder that matches the open Book but for its line ends is in sync', async () => {
        await sync({ [BASIC_SETTINGS]: 'played\non' }, fakeFolder({ [BASIC_SETTINGS]: 'played\r\non' }));

        expect(alert).toHaveBeenCalledExactlyOnceWith('sidebar.fileSync.alreadyInSync');
        expect(open).not.toHaveBeenCalled();
    });

    it.each<[string, (folder: FakeFolder) => void, string]>([
        ['a file that cannot be read', folder => folder.readErrors.set(BASIC_SETTINGS, new DOMException('busy', 'NotReadableError')), `sidebar.fileSync.compareFileUnreadable ${BASIC_SETTINGS}`],
        ['a folder that cannot be listed', folder => { folder.listError = new DOMException('gone', 'NotFoundError'); }, 'sidebar.fileSync.compareFolderUnreadable'],
    ])('names %s in a message instead of opening the dialog', async (_case, arrange, message) => {
        const folder = fakeFolder({ [BASIC_SETTINGS]: 'on disk' });
        arrange(folder);

        await sync({ [BASIC_SETTINGS]: 'played' }, folder);

        expect(alert).toHaveBeenCalledExactlyOnceWith(message);
        expect(open).not.toHaveBeenCalled();
    });
});

describe('confirming a folder sync as its dialog opens', () => {
    const { BASIC_SETTINGS: BASIC, STORY_OUTLINE: OUTLINE, MAGIC } = LOCALES['Traditional Chinese'].coreFilenames;

    /** Syncs a Book of `files` with `folder` and confirms the dialog if it opens; gives the Book's files after it and what the user was told. */
    async function sync(files: Record<string, string>, folder: FakeFolder) {
        const book = new Map(Object.entries(files));
        const alert = vi.fn<(message: string) => Promise<void>>(async () => undefined);
        let opened: unknown;
        const session: Pick<SessionService, 'mark' | 'editSingleFile'> = {
            mark: () => MARK,
            editSingleFile: async (name, change) => {
                const text = change(book.get(name));
                if (text !== null) book.set(name, text);
                return text !== null;
            },
        };
        TestBed.configureTestingModule({
            providers: [
                { provide: HttpClient, useValue: {} },
                { provide: FileRepository, useValue: {} },
                { provide: GameStateService, useValue: { loadedFiles: () => new Map(book) } },
                { provide: MatDialog, useValue: { open: (_dialog: unknown, { data }: { data: unknown }) => { opened = data; } } },
                { provide: MatDialogRef, useValue: { close: () => undefined } },
                { provide: MAT_DIALOG_DATA, useFactory: () => opened },
                { provide: DialogService, useValue: { alert } },
                { provide: LoadingService, useValue: {} },
                { provide: MatSnackBar, useValue: { open: () => undefined } },
                { provide: SessionService, useValue: session },
                { provide: CacheManagerService, useValue: { clearAllServerCaches: async () => 0 } },
                { provide: I18nService, useValue: { translate: (key: string) => key } },
            ],
        });
        TestBed.inject(FileSystemService).directoryHandle.set(folder.handle);
        await TestBed.runInInjectionContext(() => new SidebarFileSyncComponent()).syncToDisk();
        if (opened) await TestBed.runInInjectionContext(() => new SyncDialogComponent()).onConfirm();
        return { book: Object.fromEntries(book), alerts: alert.mock.calls.map(([message]) => message), opened: opened !== undefined };
    }

    beforeEach(() => {
        TestBed.resetTestingModule();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    it('writes what the Book has into the folder', async () => {
        const folder = fakeFolder({ [OUTLINE]: 'old' });
        const files = { [BASIC]: '世界', [OUTLINE]: '大綱' };

        expect(await sync(files, folder)).toMatchObject({ book: files, alerts: [] });
        expect(Object.fromEntries(folder.files)).toEqual(files);
    });

    it('blanks no file that only the folder has, on either side', async () => {
        const folder = fakeFolder({ [BASIC]: 'old', [OUTLINE]: '只在資料夾裡' });

        const { book } = await sync({ [BASIC]: '世界' }, folder);
        expect([book, Object.fromEntries(folder.files)]).toEqual([{ [BASIC]: '世界' }, { [BASIC]: '世界', [OUTLINE]: '只在資料夾裡' }]);
    });

    it('blanks no file of the folder that is blank in the Book', async () => {
        const folder = fakeFolder({ [BASIC]: 'old', [OUTLINE]: '大綱' });

        await sync({ [BASIC]: '世界', [OUTLINE]: '' }, folder);
        expect(Object.fromEntries(folder.files)).toEqual({ [BASIC]: '世界', [OUTLINE]: '大綱' });
    });

    it('puts no blank file before one the folder has under its legacy name', async () => {
        const folder = fakeFolder({ [BASIC]: 'old', '7.魔法.md': '魔法' });

        await sync({ [BASIC]: '世界', [MAGIC]: '' }, folder);
        expect(Object.fromEntries(folder.files)).toEqual({ [BASIC]: '世界', '7.魔法.md': '魔法' });
    });

    it('writes nothing over a file it cannot read, nor over the others', async () => {
        const folder = fakeFolder({ [BASIC]: 'old', [OUTLINE]: '讀不到的大綱' });
        folder.readErrors.set(OUTLINE, new DOMException('locked', 'NotReadableError'));

        const { alerts, opened } = await sync({ [BASIC]: '世界', [OUTLINE]: '大綱' }, folder);
        expect(Object.fromEntries(folder.files)).toEqual({ [BASIC]: 'old', [OUTLINE]: '讀不到的大綱' });
        expect([alerts, opened]).toEqual([['sidebar.fileSync.compareFileUnreadable'], false]);
    });

    it('leaves no blank file behind when writing it fails', async () => {
        const folder = fakeFolder({});
        folder.writeErrors.set(BASIC, new DOMException('disk full', 'QuotaExceededError'));

        await sync({ [BASIC]: '世界' }, folder);
        expect([...folder.files]).toEqual([]);
    });
});
