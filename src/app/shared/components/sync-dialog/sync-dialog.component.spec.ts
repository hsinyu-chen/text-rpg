import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { MATERIAL_ANIMATIONS } from '@angular/material/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { I18nService } from '@app/core/i18n';
import { LOCALES } from '@app/core/constants/locales';
import { CacheManagerService } from '@app/core/services/cache-manager.service';
import { DialogService } from '@app/core/services/dialog.service';
import { FileSystemService } from '@app/core/services/file-system.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { SessionService, type SessionMark } from '@app/core/services/session.service';
import { FileRepository } from '@app/core/services/storage/file.repository';
import { EditorStub } from '@app/core/testing/editor-stub.component';
import { fakeFolder } from '@app/core/testing/fake-folder';
import { MonacoEditorComponent } from '../monaco-editor/monaco-editor.component';
import { SyncDialogComponent, type SyncDialogData } from './sync-dialog.component';

const { BASIC_SETTINGS: BASIC, STORY_OUTLINE: OUTLINE, WORLD_FACTIONS: FACTIONS, MAGIC } = LOCALES['Traditional Chinese'].coreFilenames;
const MAGIC_LEGACY = '7.魔法.md';

/** The file `name` with its text on each side; a side left out does not have it. */
type Sides = Record<string, { book?: string; folder?: string }>;

const side = (files: Sides, which: 'book' | 'folder') =>
    Object.entries(files).flatMap(([name, texts]) => (texts[which] === undefined ? [] : [[name, texts[which]] as [string, string]]));

describe('SyncDialogComponent', () => {
    const cacheManager = { clearAllServerCaches: vi.fn(async () => 0) };
    const alert = vi.fn(async () => undefined);
    const snackBar = { open: vi.fn() };
    const dialogRef = { close: vi.fn() };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    /** The dialog on `files`, compared as they are now in a Book and a folder that can change under it. */
    async function setup(files: Sides) {
        const folder = fakeFolder(Object.fromEntries(side(files, 'folder')));
        const book = new Map(side(files, 'book'));
        const mark: SessionMark = { generation: 1 };
        let current = mark;
        /** What writing the file of a name into the Book fails with. */
        const bookErrors = new Map<string, Error>();
        /** What saving the Book fails with once the file of a name is in it. */
        const saveErrors = new Map<string, Error>();
        const bookWrites: string[] = [];
        const session: Pick<SessionService, 'editSingleFile'> = {
            editSingleFile: async (name, change, of) => {
                if (of !== current) throw new Error('session changed');
                const text = change(book.get(name));
                if (text === null) return false;
                if (bookErrors.has(name)) throw bookErrors.get(name);
                book.set(name, text);
                bookWrites.push(name);
                if (saveErrors.has(name)) throw saveErrors.get(name);
                return true;
            },
        };
        TestBed.configureTestingModule({
            providers: [
                { provide: MATERIAL_ANIMATIONS, useValue: { animationsDisabled: true } },
                { provide: HttpClient, useValue: {} },
                { provide: FileRepository, useValue: {} },
                { provide: MAT_DIALOG_DATA, useFactory: () => data },
                { provide: MatDialogRef, useValue: dialogRef },
                { provide: MatSnackBar, useValue: snackBar },
                { provide: DialogService, useValue: { alert } },
                { provide: I18nService, useValue: { currentLang: () => 'zh-tw', translate: (key: string, params?: Record<string, unknown>) => [key, ...Object.values(params ?? {})].join(' ') } },
                { provide: SessionService, useValue: session },
                { provide: GameStateService, useValue: { loadedFiles: () => book } },
                { provide: CacheManagerService, useValue: cacheManager },
            ],
        });
        TestBed.overrideComponent(SyncDialogComponent, { remove: { imports: [MonacoEditorComponent] }, add: { imports: [EditorStub] } });
        const data: SyncDialogData = { files: await TestBed.inject(FileSystemService).compareWithDisk(book, folder.handle), folder: folder.handle, session: mark };
        const write = vi.spyOn(TestBed.inject(FileSystemService), 'writeToDiskHandle');
        const fixture = TestBed.createComponent(SyncDialogComponent);
        const component = fixture.componentInstance;
        await fixture.whenStable();
        const item = (name: string) => component.items.find(i => i.name === name)!;
        const host: HTMLElement = fixture.nativeElement;
        return {
            fixture, component, host, folder, book, bookErrors, saveErrors, bookWrites, item,
            folderWrites: () => write.mock.calls.map(([, name]) => name),
            switchBook: () => { current = { generation: 2 }; },
            /** Shows the file `name` and gives its editor. */
            show: async (name: string): Promise<EditorStub> => {
                host.querySelectorAll<HTMLElement>('[role=tab]')[component.items.indexOf(item(name))].click();
                await fixture.whenStable();
                return fixture.debugElement.query(By.directive(EditorStub)).componentInstance;
            },
            /** The checkbox, the label on it and the tag beside it. */
            shown: () => ({
                label: host.querySelector('.diff-header mat-checkbox')!.textContent!.trim(),
                ticked: host.querySelector<HTMLInputElement>('.diff-header input')!.checked,
                disabled: host.querySelector<HTMLInputElement>('.diff-header input')!.disabled,
                tag: host.querySelector('.status-tag')!.textContent,
            }),
            icons: (name: string) => [...host.querySelectorAll('[role=tab]')[component.items.indexOf(item(name))].querySelectorAll('mat-icon')].map(icon => icon.getAttribute('aria-label')),
        };
    }

    const FOLDER_ICON = 'dialog.syncIconFolder';
    const BOOK_ICON = 'dialog.syncIconBook';
    const INCOMPLETE = 'dialog.syncIncomplete';

    it.each<[string, { book?: string; folder?: string }, { text: string; label: string; ticked: boolean; disabled?: boolean; tag: string; icons: string[] }]>([
        ['only in the Book', { book: 'B' }, { text: 'B', label: 'syncToFolder', ticked: true, tag: 'syncOnlyInBook', icons: [FOLDER_ICON] }],
        ['only in the Book, blank', { book: ' \n' }, { text: ' \n', label: 'syncToFolder', ticked: false, tag: 'syncOnlyInBook', icons: [] }],
        ['only in the folder', { folder: 'F' }, { text: 'F', label: 'syncToBook', ticked: false, tag: 'syncOnlyInFolder', icons: [] }],
        ['different', { book: 'B', folder: 'F' }, { text: 'B', label: 'syncToFolder', ticked: true, tag: 'syncDifferent', icons: [FOLDER_ICON] }],
        ['blank in the Book', { book: ' ', folder: 'F' }, { text: 'F', label: 'syncToBook', ticked: false, tag: 'syncDifferent', icons: [] }],
        ['blank in the folder', { book: 'B', folder: '' }, { text: 'B', label: 'syncToFolder', ticked: true, tag: 'syncDifferent', icons: [FOLDER_ICON] }],
        ['the same', { book: 'S', folder: 'S' }, { text: 'S', label: 'syncNowhere', ticked: false, disabled: true, tag: 'syncIdentical', icons: [] }],
    ])('starts a file that is %s with the text, the direction and the tick for it', async (_case, texts, { text, label, ticked, disabled = false, tag, icons }) => {
        const s = await setup({ [BASIC]: texts });

        expect(s.item(BASIC).text()).toBe(text);
        expect(s.shown()).toEqual({ label: `dialog.${label} ${BASIC}`, ticked, disabled, tag: `dialog.${tag}` });
        expect(s.icons(BASIC)).toEqual(icons);
    });

    it('sums up what a confirm writes, counting what it replaces, and cannot confirm nothing', async () => {
        const s = await setup({ [BASIC]: { book: 'B', folder: 'F' }, [OUTLINE]: { book: 'B' }, [FACTIONS]: { folder: 'F' } });
        const summary = () => s.host.querySelector('.summary')!.textContent;
        const confirm = s.host.querySelector<HTMLButtonElement>('mat-dialog-actions button:last-of-type')!;
        expect(summary()).toBe('dialog.syncPlanFolderOverwrites 2 1');

        s.item(BASIC).selected.set(false);
        s.item(FACTIONS).selected.set(true);
        await s.fixture.whenStable();
        expect(summary()).toBe('dialog.syncPlanFolder 1dialog.syncPlanSeparatordialog.syncPlanBook 1');
        expect(confirm.disabled).toBe(false);

        s.item(OUTLINE).selected.set(false);
        s.item(FACTIONS).selected.set(false);
        await s.fixture.whenStable();
        expect(summary()).toBe('dialog.syncPlanNone');
        expect(confirm.disabled).toBe(true);
    });

    it('ticks a file when its text is edited, not when the editor shows it, and follows the text with the direction', async () => {
        const s = await setup({ [BASIC]: { book: 'B', folder: 'F' }, [OUTLINE]: { folder: 'F' } });

        const editor = await s.show(OUTLINE);
        expect([editor.originalValue(), editor.text]).toEqual(['F', 'F']);
        expect(s.shown()).toMatchObject({ ticked: false });

        editor.edit('F2');
        await s.fixture.whenStable();
        expect(s.shown()).toMatchObject({ ticked: true, label: `dialog.syncToBoth ${OUTLINE}` });
        expect(s.icons(OUTLINE)).toEqual([FOLDER_ICON, BOOK_ICON]);

        await s.show(BASIC);
        editor.edit('F');
        await s.fixture.whenStable();
        expect(s.shown()).toMatchObject({ ticked: true, label: `dialog.syncToBook ${BASIC}` });
        expect(s.icons(BASIC)).toEqual([BOOK_ICON]);
    });

    it.each<[string, { book?: string; folder?: string }, string]>([
        ['the same on both sides', { book: 'S', folder: 'S' }, 'identical'],
        ['only in the Book', { book: 'S' }, 'only-in-book'],
    ])('says that the right side of a file %s is edited while it is not what it started with', async (_case, texts, state) => {
        const s = await setup({ [BASIC]: texts });
        const editor = await s.show(BASIC);
        const tag = s.host.querySelector('.status-tag')!;
        expect(tag.classList).toContain(state);

        editor.edit('S2');
        await s.fixture.whenStable();
        expect(tag.textContent).toBe('dialog.syncEdited');
        expect(tag.classList).not.toContain(state);

        editor.edit('S');
        await s.fixture.whenStable();
        expect(tag.classList).toContain(state);
    });

    it('writes an unticked file to neither side', async () => {
        const s = await setup({ [BASIC]: { book: 'B', folder: 'F' }, [OUTLINE]: { folder: 'F' }, [FACTIONS]: { book: 'B' } });
        s.host.querySelector<HTMLInputElement>('.diff-header input')!.click();
        await s.fixture.whenStable();

        await s.component.onConfirm();

        expect([...s.book]).toEqual([[BASIC, 'B'], [FACTIONS, 'B']]);
        expect(Object.fromEntries(s.folder.files)).toEqual({ [BASIC]: 'F', [OUTLINE]: 'F', [FACTIONS]: 'B' });
        expect(alert).not.toHaveBeenCalled();
        expect(dialogRef.close).toHaveBeenCalledOnce();
    });

    it('writes a file that only goes to the folder without writing the Book, which counts tokens with the model, or clearing the server caches', async () => {
        const s = await setup({ [BASIC]: { book: 'B', folder: 'F' }, [FACTIONS]: { book: 'B' } });
        for (const name of [BASIC, FACTIONS]) s.bookErrors.set(name, new Error('No active LLM provider'));

        await s.component.onConfirm();

        expect(Object.fromEntries(s.folder.files)).toEqual({ [BASIC]: 'B', [FACTIONS]: 'B' });
        expect(s.bookWrites).toEqual([]);
        expect(cacheManager.clearAllServerCaches).not.toHaveBeenCalled();
        expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('dialog.syncDoneFolder 2', 'ui.CLOSE', { duration: 3000 });
        expect(alert).not.toHaveBeenCalled();
    });

    it('brings a file into the Book without writing the folder', async () => {
        const s = await setup({ [OUTLINE]: { folder: 'F' }, [FACTIONS]: { book: '', folder: 'F' } });
        for (const { selected } of s.component.items) selected.set(true);

        await s.component.onConfirm();

        expect(Object.fromEntries(s.book)).toEqual({ [OUTLINE]: 'F', [FACTIONS]: 'F' });
        expect(s.folderWrites()).toEqual([]);
        expect(cacheManager.clearAllServerCaches).toHaveBeenCalledOnce();
        expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('dialog.syncDoneBook 2', 'ui.CLOSE', { duration: 3000 });
    });

    it('writes a text neither side has to both', async () => {
        const s = await setup({ [BASIC]: { book: 'B', folder: 'F' } });
        s.component.onEdit(s.item(BASIC), 'N');

        await s.component.onConfirm();

        expect([s.book.get(BASIC), s.folder.files.get(BASIC)]).toEqual(['N', 'N']);
        expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('dialog.syncDoneBoth 1 1', 'ui.CLOSE', { duration: 3000 });
    });

    it('writes a file the folder has under its legacy name under the current one, leaving the old file', async () => {
        const s = await setup({ [MAGIC]: { book: 'B' }, [MAGIC_LEGACY]: { folder: 'F' } });
        expect(s.shown()).toMatchObject({ label: `dialog.syncToFolder ${MAGIC}`, tag: 'dialog.syncDifferent' });

        await s.component.onConfirm();

        expect(Object.fromEntries(s.folder.files)).toEqual({ [MAGIC_LEGACY]: 'F', [MAGIC]: 'B' });
    });

    describe('while the dialog was open', () => {
        const BOTH: Sides = { [BASIC]: { book: 'B', folder: 'F' }, [OUTLINE]: { book: 'O' } };

        it.each([
            ['only the folder was to be written', 'B'],
            ['only the Book was to be written', 'F'],
            ['both were to be written', 'N'],
        ])('writes a file changed in the folder to neither side when %s, and the other files all the same', async (_case, text) => {
            const s = await setup(BOTH);
            s.component.onEdit(s.item(BASIC), text);
            s.folder.files.set(BASIC, 'saved by another program');

            await s.component.onConfirm();

            expect([s.book.get(BASIC), s.folder.files.get(BASIC), s.folder.files.get(OUTLINE)]).toEqual(['B', 'saved by another program', 'O']);
            expect(alert).toHaveBeenCalledExactlyOnceWith(`dialog.syncFailureLine ${BASIC} dialog.syncFolderChanged`, INCOMPLETE);
            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('dialog.syncDoneFolder 1', 'ui.CLOSE', { duration: 3000 });
            expect(dialogRef.close).toHaveBeenCalledOnce();
        });

        it.each(['B', 'F', 'N'])('writes a file changed in the Book to neither side when the text was to be %s', async text => {
            const s = await setup(BOTH);
            s.component.onEdit(s.item(BASIC), text);
            s.book.set(BASIC, 'played on');

            await s.component.onConfirm();

            expect([s.book.get(BASIC), s.folder.files.get(BASIC), s.folder.files.get(OUTLINE)]).toEqual(['played on', 'F', 'O']);
            expect(alert).toHaveBeenCalledExactlyOnceWith(`dialog.syncFailureLine ${BASIC} dialog.syncBookChanged`, INCOMPLETE);
        });

        it('takes a file whose line ends alone changed for the one it compared', async () => {
            const s = await setup({ [BASIC]: { book: 'B\n1', folder: 'F\n1' } });
            s.book.set(BASIC, 'B\r\n1');
            s.folder.files.set(BASIC, 'F\r\n1');

            await s.component.onConfirm();

            expect([s.book.get(BASIC), s.folder.files.get(BASIC)]).toEqual(['B\r\n1', 'B\n1']);
        });

        it('writes a file that appeared in the folder to neither side', async () => {
            const s = await setup({ [OUTLINE]: { book: 'O' } });
            s.folder.files.set(OUTLINE, 'new');

            await s.component.onConfirm();

            expect(s.folder.files.get(OUTLINE)).toBe('new');
            expect(snackBar.open).not.toHaveBeenCalled();
        });

        it('writes nothing at all once another Book is open', async () => {
            const s = await setup(BOTH);
            s.switchBook();

            await s.component.onConfirm();

            expect(Object.fromEntries(s.folder.files)).toEqual({ [BASIC]: 'F' });
            expect(alert).toHaveBeenCalledExactlyOnceWith([BASIC, OUTLINE].map(name => `dialog.syncFailureLine ${name} session changed`).join('\n'), INCOMPLETE);
            expect(dialogRef.close).toHaveBeenCalledOnce();
        });

        it('leaves a folder file alone that changed while the Book was written, and says so', async () => {
            const s = await setup({ [BASIC]: { book: 'B', folder: 'F' } });
            s.component.onEdit(s.item(BASIC), 'N');
            const set = s.book.set.bind(s.book);
            s.book.set = (name, text) => {
                s.folder.files.set(BASIC, 'saved meanwhile');
                return set(name, text);
            };

            await s.component.onConfirm();

            expect([s.book.get(BASIC), s.folder.files.get(BASIC)]).toEqual(['N', 'saved meanwhile']);
            expect(alert).toHaveBeenCalledExactlyOnceWith(`dialog.syncFailureLine ${BASIC} dialog.syncBookWithoutFolder dialog.syncFolderChanged`, INCOMPLETE);
            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('dialog.syncDoneBook 1', 'ui.CLOSE', { duration: 3000 });
        });
    });

    it('writes the other files when some fail, and lists each with its reason once it is done', async () => {
        const s = await setup({ [BASIC]: { book: 'B' }, [OUTLINE]: { book: 'B', folder: 'F' }, [FACTIONS]: { book: 'B', folder: 'F' }, [MAGIC]: { book: 'B', folder: 'F' } });
        s.folder.writeErrors.set(BASIC, new DOMException('disk full', 'QuotaExceededError'));
        s.folder.readErrors.set(OUTLINE, new DOMException('busy', 'NotReadableError'));
        s.component.onEdit(s.item(MAGIC), 'N');
        s.bookErrors.set(MAGIC, new Error('No active LLM provider'));

        await s.component.onConfirm();

        expect(Object.fromEntries(s.folder.files)).toEqual({ [OUTLINE]: 'F', [FACTIONS]: 'B', [MAGIC]: 'F' });
        expect(s.book.get(MAGIC)).toBe('B');
        expect(alert).toHaveBeenCalledExactlyOnceWith(expect.any(String), INCOMPLETE);
        expect((alert.mock.calls as unknown as [string][])[0][0].split('\n').sort()).toEqual([
            `dialog.syncFailureLine ${BASIC} dialog.syncFolderWriteFailed disk full`,
            `dialog.syncFailureLine ${OUTLINE} dialog.syncFileUnreadable`,
            `dialog.syncFailureLine ${MAGIC} No active LLM provider`,
        ].sort());
        expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('dialog.syncDoneFolder 1', 'ui.CLOSE', { duration: 3000 });
        expect(dialogRef.close).toHaveBeenCalledOnce();
    });

    it('says that a file is in the Book when only writing it to the folder failed', async () => {
        const s = await setup({ [BASIC]: { book: 'B', folder: 'F' } });
        s.component.onEdit(s.item(BASIC), 'N');
        s.folder.writeErrors.set(BASIC, new DOMException('disk full', 'QuotaExceededError'));

        await s.component.onConfirm();

        expect([s.book.get(BASIC), s.folder.files.get(BASIC)]).toEqual(['N', 'F']);
        expect(alert).toHaveBeenCalledExactlyOnceWith(`dialog.syncFailureLine ${BASIC} dialog.syncBookWithoutFolder disk full`, INCOMPLETE);
        expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('dialog.syncDoneBook 1', 'ui.CLOSE', { duration: 3000 });
    });

    it.each([
        ['', 'F', 'dialog.syncBookUnsaved'],
        [' and not in the folder', 'N', 'dialog.syncBookUnsavedWithoutFolder'],
    ])('says that a file is in this tab%s when saving the Book with it failed', async (_case, text, reason) => {
        const s = await setup({ [BASIC]: { book: 'B', folder: 'F' } });
        s.component.onEdit(s.item(BASIC), text);
        s.saveErrors.set(BASIC, new Error('no space'));

        await s.component.onConfirm();

        expect([s.book.get(BASIC), s.folder.files.get(BASIC)]).toEqual([text, 'F']);
        expect(alert).toHaveBeenCalledExactlyOnceWith(`dialog.syncFailureLine ${BASIC} ${reason} no space`, INCOMPLETE);
        expect(snackBar.open).not.toHaveBeenCalled();
        expect(cacheManager.clearAllServerCaches).toHaveBeenCalledOnce();
    });
});
