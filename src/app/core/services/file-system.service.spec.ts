import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { LOCALES } from '../constants/locales';
import { fakeFolder, type FakeFolder } from '../testing/fake-folder';
import { FileSystemService, FolderRefusedError, StoryFileUnreadableError, type FolderRefusal } from './file-system.service';
import { FileRepository } from './storage/file.repository';

const ZH = LOCALES['Traditional Chinese'];
const EN = LOCALES['English'];
const ZH_BASIC = ZH.coreFilenames.BASIC_SETTINGS;
const EN_BASIC = EN.coreFilenames.BASIC_SETTINGS;
const ZH_MAGIC = ZH.coreFilenames.MAGIC;
const ZH_MAGIC_LEGACY = '7.魔法.md';
const BOM = String.fromCharCode(0xfeff);

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

describe('FileSystemService loading the picked folder', () => {
    /** `file_store` by name. */
    let stored: Map<string, string>;
    const files = {
        replaceAll: vi.fn(async (next: ReadonlyMap<string, string>) => { stored = new Map(next); }),
        clear: vi.fn(),
        save: vi.fn(),
    };
    let fileSystem: FileSystemService;

    beforeEach(() => {
        vi.clearAllMocks();
        stored = new Map([[ZH_BASIC, '舊的世界']]);
        TestBed.configureTestingModule({
            providers: [
                { provide: HttpClient, useValue: {} },
                { provide: FileRepository, useValue: files },
            ],
        });
        fileSystem = TestBed.inject(FileSystemService);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('opening the folder picker', () => {
        const picker = vi.fn<() => Promise<FileSystemDirectoryHandle>>();

        beforeEach(() => vi.stubGlobal('showDirectoryPicker', picker));
        afterEach(() => vi.unstubAllGlobals());

        it('takes the folder picked', async () => {
            const { handle } = fakeFolder({});
            picker.mockResolvedValueOnce(handle);

            await expect(fileSystem.selectDirectory()).resolves.toBe(handle);

            expect(fileSystem.directoryHandle()).toBe(handle);
        });

        it('keeps the folder picked before when the player closes the picker', async () => {
            const { handle } = fakeFolder({});
            fileSystem.directoryHandle.set(handle);
            picker.mockRejectedValueOnce(new DOMException('The user aborted a request.', 'AbortError'));

            await expect(fileSystem.selectDirectory()).resolves.toBeNull();

            expect(fileSystem.directoryHandle()).toBe(handle);
        });

        it('rejects when the picker fails', async () => {
            const failure = new DOMException('Must be handling a user gesture.', 'SecurityError');
            picker.mockRejectedValueOnce(failure);

            await expect(fileSystem.selectDirectory()).rejects.toBe(failure);
        });
    });

    function pick(folder: FakeFolder): void {
        fileSystem.directoryHandle.set(folder.handle);
    }

    /** The reason the load is refused with; it rejects otherwise. */
    async function refusal(): Promise<FolderRefusal> {
        const error = await fileSystem.syncDiskToDb().then(() => null, (e: unknown) => e);
        if (error instanceof FolderRefusedError) return error.reason;
        throw new Error(`Not refused: ${String(error)}`);
    }

    function expectStoreUntouched(): void {
        expect(files.replaceAll).not.toHaveBeenCalled();
        expect(files.clear).not.toHaveBeenCalled();
        expect(files.save).not.toHaveBeenCalled();
        expect(stored).toEqual(new Map([[ZH_BASIC, '舊的世界']]));
    }

    it.each([
        ['gone', new DOMException('gone', 'NotFoundError')],
        ['no longer allowed', new DOMException('denied', 'NotAllowedError')],
    ])('refuses a folder that is %s as unreadable, leaving file_store alone and dropping the picked folder', async (_case, error) => {
        const folder = fakeFolder({ [ZH_BASIC]: '世界' });
        folder.listError = error;
        pick(folder);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        await expect(refusal()).resolves.toBe('unreadable');

        expectStoreUntouched();
        expect(fileSystem.directoryHandle()).toBeNull();
        expect(fileSystem.hasHandle()).toBe(false);
    });

    it('refuses as unreadable a folder that goes away after some of its files were read, leaving file_store alone and dropping it', async () => {
        const folder = fakeFolder({ [ZH_BASIC]: '世界', [EN_BASIC]: 'world' });
        folder.goneAfterReading = ZH_BASIC;
        pick(folder);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        await expect(refusal()).resolves.toBe('unreadable');

        expectStoreUntouched();
        expect(fileSystem.directoryHandle()).toBeNull();
    });

    it('keeps a folder picked while the refused one was being listed', async () => {
        const folder = fakeFolder({ [ZH_BASIC]: '世界' });
        const listing = deferred<void>();
        folder.listGate = listing.promise;
        folder.listError = new DOMException('gone', 'NotFoundError');
        pick(folder);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const refused = refusal();
        const other = fakeFolder({ [ZH_BASIC]: '另一個世界' });
        pick(other);
        listing.resolve();

        await expect(refused).resolves.toBe('unreadable');
        expect(fileSystem.directoryHandle()).toBe(other.handle);
    });

    it('refuses as unreadable without a picked folder', async () => {
        await expect(refusal()).resolves.toBe('unreadable');

        expectStoreUntouched();
    });

    it('refuses a folder with no known file as holding no story file, leaving file_store alone and keeping the picked folder', async () => {
        const folder = fakeFolder({ 'notes.txt': 'x' });
        pick(folder);

        await expect(refusal()).resolves.toBe('noStoryFiles');

        expectStoreUntouched();
        expect(fileSystem.directoryHandle()).toBe(folder.handle);
    });

    it('replaces file_store with the known files the folder holds, normalized, leaving out the ones it lacks and the others', async () => {
        pick(fakeFolder({ [ZH_BASIC]: `${BOM}世界\r\n`, [EN_BASIC]: 'world', 'notes.txt': 'x' }));

        await expect(fileSystem.syncDiskToDb()).resolves.toBeUndefined();

        expect(files.replaceAll).toHaveBeenCalledOnce();
        expect(stored).toEqual(new Map([[ZH_BASIC, '世界\n'], [EN_BASIC, 'world']]));
        expect(files.clear).not.toHaveBeenCalled();
        expect(files.save).not.toHaveBeenCalled();
    });

    it('reads a file the folder holds only under its legacy name, storing it under the current one', async () => {
        pick(fakeFolder({ [ZH_MAGIC_LEGACY]: '魔法' }));

        await expect(fileSystem.syncDiskToDb()).resolves.toBeUndefined();

        expect(stored).toEqual(new Map([[ZH_MAGIC, '魔法']]));
    });

    it.each<[string, string, (folder: FakeFolder) => Promise<unknown>]>([
        ['a load', EN_BASIC, () => fileSystem.syncDiskToDb()],
        ['a comparison', EN_BASIC, folder => fileSystem.compareWithDisk(new Map([[EN_BASIC, 'world']]), folder.handle)],
        ['a comparison', ZH_MAGIC_LEGACY, folder => fileSystem.compareWithDisk(new Map([[ZH_MAGIC, '魔法']]), folder.handle)],
    ])('rejects %s when %s cannot be read, naming it, leaving file_store alone and keeping the picked folder', async (_case, filename, read) => {
        const folder = fakeFolder({ [ZH_BASIC]: '世界', [filename]: 'x' });
        const failure = new DOMException('busy', 'NotReadableError');
        folder.readErrors.set(filename, failure);
        pick(folder);

        const error = await read(folder).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(StoryFileUnreadableError);
        expect(error).toMatchObject({ filename, cause: failure });
        expectStoreUntouched();
        expect(fileSystem.directoryHandle()).toBe(folder.handle);
    });

    describe('comparing it with the files of a Book', () => {
        /** What `folder` and a Book holding `book` compare as, by name. */
        async function compare(book: Record<string, string>, folder: Record<string, string>) {
            const compared = await fileSystem.compareWithDisk(new Map(Object.entries(book)), fakeFolder(folder).handle);
            return Object.fromEntries(compared.map(({ name, ...sides }) => [name, sides]));
        }

        it('gives the text of each side, null on the one without the file, and leaves out the files neither has or nobody knows', async () => {
            const [both, inBook, inFolder] = [ZH_BASIC, ZH.coreFilenames.WORLD_FACTIONS, EN_BASIC];

            expect(await compare({ [both]: 'C', [inBook]: 'B', 'mine.md': 'M' }, { [both]: 'edited', [inFolder]: 'D', 'notes.txt': 'N' })).toEqual({
                [both]: { book: 'C', folder: 'edited' },
                [inBook]: { book: 'B', folder: null },
                [inFolder]: { book: null, folder: 'D' },
            });
        });

        it('tells a blank file from a missing one', async () => {
            expect(await compare({ [ZH_BASIC]: '' }, { [EN_BASIC]: '' })).toEqual({ [ZH_BASIC]: { book: '', folder: null }, [EN_BASIC]: { book: null, folder: '' } });
        });

        it('takes a byte order mark and CRLF line ends off both sides', async () => {
            const windows = `${BOM}a\r\nb`;
            expect(await compare({ [ZH_BASIC]: windows, [EN_BASIC]: 'a\nb' }, { [ZH_BASIC]: 'a\nb', [EN_BASIC]: windows })).toEqual({
                [ZH_BASIC]: { book: 'a\nb', folder: 'a\nb' },
                [EN_BASIC]: { book: 'a\nb', folder: 'a\nb' },
            });
        });

        it('finds a file the folder holds under its legacy name, and goes by the current one once both are there', async () => {
            const book = { [ZH_MAGIC]: '新' };
            expect(await compare(book, { [ZH_MAGIC_LEGACY]: '舊' })).toEqual({ [ZH_MAGIC]: { book: '新', folder: '舊' } });
            expect(await compare(book, { [ZH_MAGIC_LEGACY]: '舊', [ZH_MAGIC]: '新' })).toEqual({ [ZH_MAGIC]: { book: '新', folder: '新' } });
        });

        it('compares an empty folder, so that a Book can be written into it', async () => {
            expect(await compare({ [ZH_BASIC]: '世界' }, {})).toEqual({ [ZH_BASIC]: { book: '世界', folder: null } });
        });

        it.each<[string, (folder: FakeFolder) => void]>([
            ['cannot be listed', folder => { folder.listError = new DOMException('gone', 'NotFoundError'); }],
            ['is moved away half way', folder => { folder.goneAfterReading = ZH_BASIC; }],
        ])('refuses a folder that %s, dropping it, instead of taking its files for missing', async (_case, arrange) => {
            const folder = fakeFolder({ [ZH_BASIC]: '世界', [EN_BASIC]: 'world' });
            arrange(folder);
            pick(folder);
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);

            await expect(fileSystem.compareWithDisk(new Map([[ZH_BASIC, '世界'], [EN_BASIC, 'world']]), folder.handle)).rejects.toMatchObject({ reason: 'unreadable' });

            expect(fileSystem.directoryHandle()).toBeNull();
        });
    });

    describe('writing a file into it', () => {
        it('writes the text over the file, or into a new one, leaving one under its legacy name alone', async () => {
            const folder = fakeFolder({ [ZH_BASIC]: '世界', [ZH_MAGIC_LEGACY]: '舊' });
            await fileSystem.writeToDiskHandle(folder.handle, ZH_BASIC, '新世界\n');
            await fileSystem.writeToDiskHandle(folder.handle, ZH_MAGIC, '新');
            expect([...folder.files]).toEqual([[ZH_BASIC, '新世界\n'], [ZH_MAGIC_LEGACY, '舊'], [ZH_MAGIC, '新']]);
        });

        it('leaves the folder as it was when the write fails half way', async () => {
            const folder = fakeFolder({ [ZH_BASIC]: '世界' });
            const full = new DOMException('disk full', 'QuotaExceededError');
            for (const name of [ZH_BASIC, EN_BASIC]) {
                folder.writeErrors.set(name, full);
                await expect(fileSystem.writeToDiskHandle(folder.handle, name, 'x')).rejects.toBe(full);
            }
            expect([...folder.files]).toEqual([[ZH_BASIC, '世界']]);
        });
    });
});
