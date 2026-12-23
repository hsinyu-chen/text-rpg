import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { LOCALES } from '../constants/locales';
import { fakeFolder, type FakeFolder } from '../testing/fake-folder';
import { FileSystemService, FolderRefusedError, type FolderRefusal } from './file-system.service';
import { FileRepository } from './storage/file.repository';

const ZH = LOCALES['Traditional Chinese'];
const EN = LOCALES['English'];
const ZH_BASIC = ZH.coreFilenames.BASIC_SETTINGS;
const EN_BASIC = EN.coreFilenames.BASIC_SETTINGS;
const ZH_MAGIC = ZH.coreFilenames.MAGIC;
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
        const getFileHandle = folder.handle.getFileHandle.bind(folder.handle);
        let readOne = false;
        vi.spyOn(folder.handle, 'getFileHandle').mockImplementation(async (name: string) => {
            if (readOne) {
                folder.files.clear();
                folder.listError = new DOMException('gone', 'NotFoundError');
            }
            const file = await getFileHandle(name);
            readOne = true;
            return file;
        });
        pick(folder);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        await expect(refusal()).resolves.toBe('unreadable');

        expect(readOne).toBe(true);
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
        pick(fakeFolder({ '7.魔法.md': '魔法' }));
        vi.spyOn(console, 'log').mockImplementation(() => undefined);

        await expect(fileSystem.syncDiskToDb()).resolves.toBeUndefined();

        expect(stored).toEqual(new Map([[ZH_MAGIC, '魔法']]));
    });

    it('rejects with the read\'s error, leaving file_store alone, when reading a known file fails', async () => {
        const folder = fakeFolder({ [ZH_BASIC]: '世界', [EN_BASIC]: 'world' });
        const failure = new DOMException('busy', 'NotReadableError');
        folder.readErrors.set(EN_BASIC, failure);
        pick(folder);

        await expect(fileSystem.syncDiskToDb()).rejects.toBe(failure);

        expectStoreUntouched();
        expect(fileSystem.directoryHandle()).toBe(folder.handle);
    });

    it('compares the folder with the files it is given', async () => {
        const [same, changed, inBook, emptied] = [ZH_BASIC, ZH.coreFilenames.STORY_OUTLINE, ZH.coreFilenames.WORLD_FACTIONS, ZH_MAGIC];
        const folder = fakeFolder({ [same]: 'S', [changed]: 'edited', [emptied]: 'M', [EN_BASIC]: 'D', 'notes.txt': 'N' });

        const compared = await fileSystem.compareWithDisk(new Map([[same, 'S'], [changed, 'C'], [inBook, 'B'], [emptied, '']]), folder.handle);

        expect(new Map(compared.map(({ name, ...rest }) => [name, rest]))).toEqual(new Map([
            [same, { bookContent: 'S', diskContent: 'S', status: 'identical' }],
            [changed, { bookContent: 'C', diskContent: 'edited', status: 'changed' }],
            [emptied, { bookContent: '', diskContent: 'M', status: 'changed' }],
            [inBook, { bookContent: 'B', diskContent: '', status: 'new_in_db' }],
            [EN_BASIC, { bookContent: '', diskContent: 'D', status: 'new_on_disk' }],
        ]));
    });
});
