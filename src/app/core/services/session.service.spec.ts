import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { LOCALES } from '../constants/locales';
import { ROOT_COLLECTION_ID, type Book, type ChatMessage, type Scenario } from '../models/types';
import { AppConfigStore } from './app-config-store';
import { CacheManagerService } from './cache-manager.service';
import { CollectionService } from './collection.service';
import { FileSystemService, FolderRefusedError, type FolderRefusal } from './file-system.service';
import { GameStateService } from './game-state.service';
import { I18nService } from '../i18n';
import { LastActiveBookStore } from './last-active-book-store';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { SessionBookWriter, type SessionWrite, type StalePolicy } from './session-book-writer.service';
import { SessionFileService } from './session-file.service';
import { SessionService } from './session.service';
import { BookRepository, type BookUpdate } from './storage/book.repository';
import { ChatHistoryRepository } from './storage/chat-history.repository';
import { FileRepository } from './storage/file.repository';

const ZH_BASIC = LOCALES['Traditional Chinese'].coreFilenames.BASIC_SETTINGS;

function book(overrides: Partial<Book> = {}): Book {
    return {
        id: 'old',
        name: 'Act 1',
        collectionId: 'root',
        createdAt: 1,
        lastActiveAt: 1,
        preview: '',
        messages: [],
        files: [],
        stats: {
            tokenUsage: { freshInput: 0, cached: 0, output: 0, total: 0 },
            estimatedCost: 0,
            historyStorageUsage: 0,
            sunkUsageHistory: [],
            kbStorageUsageAcc: 0,
            kbCacheName: null,
            kbCacheExpireTime: null,
            kbCacheTokens: 0,
            estimatedKbTokens: 0,
            kbCacheHash: null,
        },
        ...overrides,
    };
}

function model(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return { id, role: 'model', content: 's', ...extra };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

/** Lets every pending promise reaction run. */
const flush = () => new Promise<void>(resolve => setTimeout(resolve));

/** `books_store` as a Map. */
function fakeBooks(stored: Map<string, Book>) {
    return {
        get: vi.fn(async (id: string): Promise<Book | undefined> => stored.get(id)),
        save: vi.fn(async (b: Book): Promise<void> => { stored.set(b.id, b); }),
        list: vi.fn(async (): Promise<Book[]> => [...stored.values()]),
        delete: vi.fn(async (id: string): Promise<void> => { stored.delete(id); }),
        update: vi.fn(async (id: string, next: (b: Book | undefined) => Book | null): Promise<BookUpdate> => {
            const current = stored.get(id);
            const written = next(current);
            if (written === null) return { written: null, stored: current };
            stored.set(id, written);
            return { written };
        }),
        replaceKeepingCopy: vi.fn(async (id: string, expected: number, incoming: Book | null, copyOf: (b: Book) => Book): Promise<Book | null> => {
            const current = stored.get(id);
            if (current?.lastActiveAt !== expected) return null;
            const copy = copyOf(current);
            stored.set(copy.id, copy);
            if (incoming) stored.set(id, incoming);
            else stored.delete(id);
            return copy;
        }),
    };
}

/** Writes every save, as the writer does over the basis. */
function fakeWriter() {
    return {
        write: vi.fn(async (_id: string, basis: number | null, opts: { bumpTimestamp: boolean; onStale: StalePolicy }): Promise<SessionWrite> => (
            { kind: 'written', lastActiveAt: opts.bumpTimestamp ? Date.now() : basis ?? 0 }
        )),
    };
}

function fakeState() {
    return {
        loadedFiles: signal(new Map<string, string>()),
        fileTokenCounts: signal(new Map<string, number>()),
        messages: signal<ChatMessage[]>([]),
        sunkUsageHistory: signal<unknown[]>([]),
        status: signal('idle'),
        tokenUsage: signal({ freshInput: 0, cached: 0, output: 0, total: 0 }),
        historyStorageUsageAccumulated: signal(0),
        storageUsageAccumulated: signal(0),
        estimatedKbTokens: signal(0),
        kbCacheTokens: signal(0),
        lastTurnUsage: signal<unknown>(null),
        lastTurnCost: signal(0),
        isContextInjected: false,
    };
}

describe('SessionService', () => {
    let stored: Map<string, Book>;
    let books: ReturnType<typeof fakeBooks>;
    let writer: ReturnType<typeof fakeWriter>;
    let state: ReturnType<typeof fakeState>;
    const files = { save: vi.fn(), clear: vi.fn() };
    const sessionFile = {
        loadFilesIntoState: vi.fn<(fromFolder: boolean) => Promise<void>>(),
        refreshKbState: vi.fn<(source: string) => Promise<void>>(),
        writeSingleFile: vi.fn(),
        deleteSingleFile: vi.fn(),
    };
    const collections = { createForNewGame: vi.fn(), exists: vi.fn<(id: string) => Promise<boolean>>() };
    const chatRepo = {
        saveMessages: vi.fn(),
        saveSunkUsage: vi.fn(),
        deleteMessages: vi.fn(),
        deleteSunkUsage: vi.fn(),
        getMessages: vi.fn<() => Promise<ChatMessage[] | undefined>>(),
        getSunkUsage: vi.fn<() => Promise<unknown[] | undefined>>(),
    };
    const lastActiveBook = { id: signal<string | null>(null), set: vi.fn() };
    const fileSystem = { getFallbackContent: vi.fn(), selectDirectory: vi.fn() };
    const cacheManager = { resetCacheState: vi.fn(), clearAllServerCaches: vi.fn(), cleanupCache: vi.fn<() => Promise<void>>() };
    const snackBar = { open: vi.fn() };
    let service: SessionService;

    /** Makes `b` the current Book, its `lastActiveAt` the basis, then forgets every call made so far. */
    async function openBook(b: Book): Promise<void> {
        stored.set(b.id, b);
        await service.loadBook(b.id, false);
        vi.clearAllMocks();
    }

    beforeEach(() => {
        vi.resetAllMocks();
        stored = new Map();
        books = fakeBooks(stored);
        writer = fakeWriter();
        state = fakeState();
        files.save.mockResolvedValue(undefined);
        files.clear.mockResolvedValue(undefined);
        sessionFile.loadFilesIntoState.mockResolvedValue(undefined);
        sessionFile.writeSingleFile.mockResolvedValue(undefined);
        sessionFile.deleteSingleFile.mockResolvedValue(undefined);
        collections.exists.mockResolvedValue(true);
        fileSystem.selectDirectory.mockResolvedValue({});
        cacheManager.clearAllServerCaches.mockResolvedValue(0);
        cacheManager.cleanupCache.mockResolvedValue(undefined);
        for (const write of [chatRepo.saveMessages, chatRepo.saveSunkUsage, chatRepo.deleteMessages, chatRepo.deleteSunkUsage]) {
            write.mockResolvedValue(undefined);
        }
        chatRepo.getMessages.mockResolvedValue([]);
        chatRepo.getSunkUsage.mockResolvedValue([]);
        lastActiveBook.id.set(null);

        TestBed.configureTestingModule({
            providers: [
                { provide: GameStateService, useValue: state },
                { provide: BookRepository, useValue: books },
                { provide: FileRepository, useValue: files },
                { provide: ChatHistoryRepository, useValue: chatRepo },
                { provide: FileSystemService, useValue: fileSystem },
                { provide: LLMProviderRegistryService, useValue: {} },
                { provide: CacheManagerService, useValue: cacheManager },
                { provide: MatSnackBar, useValue: snackBar },
                { provide: CollectionService, useValue: collections },
                { provide: LastActiveBookStore, useValue: lastActiveBook },
                { provide: AppConfigStore, useValue: {} },
                { provide: SessionFileService, useValue: sessionFile },
                { provide: I18nService, useValue: { translate: (k: string, p?: Record<string, unknown>) => (p ? [k, ...Object.values(p)].join('|') : k) } },
                { provide: SessionBookWriter, useValue: writer },
            ],
        });
        service = TestBed.inject(SessionService);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('init', () => {
        it('resolves with no current Book, an empty chat and no last Book when restoring the last Book\'s messages fails', async () => {
            lastActiveBook.id.set('old');
            const original = book({ messages: [model('m1')] });
            stored.set('old', original);
            chatRepo.saveMessages.mockRejectedValueOnce(new Error('QuotaExceededError'));
            vi.spyOn(console, 'error').mockImplementation(() => undefined);

            await service.init();

            expect(service.currentBookId()).toBeNull();
            expect(state.messages()).toEqual([]);
            expect(state.status()).toBe('idle');
            expect(lastActiveBook.set).toHaveBeenCalledWith(null);
            expect(writer.write).not.toHaveBeenCalled();
            expect(stored.get('old')).toBe(original);
        });
    });

    describe('saving', () => {
        beforeEach(async () => {
            await openBook(book({ collectionId: 'c1', messages: [model('m1')] }));
        });

        it('maps bumpTimestamp to how a stale stored Book is met, and bases each save on the last one written', async () => {
            writer.write.mockResolvedValueOnce({ kind: 'written', lastActiveAt: 7 });

            await service.saveCurrentSessionToBook();
            await service.saveCurrentSessionToBook({ bumpTimestamp: false });

            expect(writer.write.mock.calls).toEqual([
                ['old', 1, { bumpTimestamp: true, onStale: 'copy' }],
                ['old', 7, { bumpTimestamp: false, onStale: 'copyIfOwn' }],
            ]);
        });

        it('leaves a stale stored Book alone, with no copy, when the writer leaves it: the boot re-read and the unload', async () => {
            writer.write.mockResolvedValue({ kind: 'left' });

            await service.loadFiles('stored', false);

            expect(writer.write).toHaveBeenLastCalledWith('old', 1, { bumpTimestamp: false, onStale: 'copyIfOwn' });
            expect(service.currentBookId()).toBe('old');

            await service.unloadCurrentSession(true);

            expect(writer.write).toHaveBeenLastCalledWith('old', 1, { bumpTimestamp: false, onStale: 'copyIfOwn' });
            expect(writer.write).toHaveBeenCalledTimes(2);
            expect(books.save).not.toHaveBeenCalled();
            expect(snackBar.open).not.toHaveBeenCalled();
            expect(service.lastSavedAt()).toBe(0);
            expect(service.currentBookId()).toBeNull();
        });

        it('saves the session as a copy when the writer hands back a conflict, makes it current and tells the user', async () => {
            const newer = book({ collectionId: 'c1', lastActiveAt: 5, messages: [model('m1'), model('theirs')] });
            const session = book({ collectionId: 'c1', messages: [model('m1'), model('mine')] });
            stored.set('old', newer);
            stored.set('taken', book({ id: 'taken', name: 'ui.CONFLICT_COPY_NAME|Act 1', collectionId: 'c1' }));
            vi.spyOn(Date, 'now').mockReturnValue(900);
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            writer.write.mockResolvedValueOnce({ kind: 'conflict', book: session, stored: newer });

            await service.saveCurrentSessionToBook();

            expect(books.save).toHaveBeenCalledTimes(1);
            const copy = books.save.mock.calls[0][0];
            expect(copy.id).not.toBe('old');
            expect(copy).toMatchObject({ name: 'ui.CONFLICT_COPY_NAME|Act 1-1', collectionId: 'c1', createdAt: 900, lastActiveAt: 900 });
            expect(copy.messages.map(m => m.id)).toEqual(['m1', 'mine']);
            expect(service.currentBookId()).toBe(copy.id);
            expect(service.lastSavedAt()).toBe(900);
            expect(snackBar.open).toHaveBeenCalledWith(`ui.CONFLICT_COPY_SAVED|${copy.name}`, 'ui.CLOSE', { duration: 0 });
            expect(stored.get('old')).toBe(newer);

            await service.saveCurrentSessionToBook();

            expect(writer.write).toHaveBeenLastCalledWith(copy.id, 900, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('keeps the session as a copy in the root folder and does not bring back a Book deleted elsewhere', async () => {
            stored.delete('old');
            const session = book({ name: 'Untitled Session', collectionId: ROOT_COLLECTION_ID, messages: [model('m1')] });
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            writer.write.mockResolvedValueOnce({ kind: 'conflict', book: session, stored: undefined });

            await service.saveCurrentSessionToBook();

            const copy = books.save.mock.calls[0][0];
            expect(copy).toMatchObject({ name: 'ui.CONFLICT_COPY_NAME|Untitled Session', collectionId: ROOT_COLLECTION_ID });
            expect(stored.has('old')).toBe(false);
            expect(service.currentBookId()).toBe(copy.id);
            expect(snackBar.open).toHaveBeenCalledWith(`ui.CONFLICT_COPY_SAVED_DELETED|${copy.name}`, 'ui.CLOSE', { duration: 0 });
        });

        describe('reloading the current Book, saving first, over a newer stored version', () => {
            const newer = book({ collectionId: 'c1', lastActiveAt: 5, messages: [model('m1'), model('theirs')] });

            beforeEach(() => {
                stored.set('old', newer);
                state.messages.set([model('m1'), model('mine')]);
            });

            it('keeps the session as a copy, tells the user and loads the stored version', async () => {
                vi.spyOn(console, 'warn').mockImplementation(() => undefined);
                writer.write.mockResolvedValueOnce({ kind: 'conflict', book: book({ collectionId: 'c1', messages: [model('m1'), model('mine')] }), stored: newer });

                await service.loadBook('old', true);

                expect(writer.write).toHaveBeenCalledExactlyOnceWith('old', 1, { bumpTimestamp: false, onStale: 'copyIfOwn' });
                expect(books.save).toHaveBeenCalledTimes(1);
                const copy = books.save.mock.calls[0][0];
                expect(copy).toMatchObject({ name: 'ui.CONFLICT_COPY_NAME|Act 1', collectionId: 'c1' });
                expect(copy.messages.map(m => m.id)).toEqual(['m1', 'mine']);
                expect(stored.get(copy.id)).toBe(copy);
                expect(snackBar.open).toHaveBeenCalledWith(`ui.CONFLICT_COPY_SAVED|${copy.name}`, 'ui.CLOSE', { duration: 0 });
                expect(service.currentBookId()).toBe('old');
                expect(state.messages().map(m => m.id)).toEqual(['m1', 'theirs']);
                expect(stored.get('old')).toBe(newer);

                await service.saveCurrentSessionToBook();
                expect(writer.write).toHaveBeenLastCalledWith('old', 5, { bumpTimestamp: true, onStale: 'copy' });
            });

            it('writes no Book and keeps no copy when the writer leaves the stored version, and loads it', async () => {
                writer.write.mockResolvedValueOnce({ kind: 'left' });

                await service.loadBook('old', true);

                expect(writer.write).toHaveBeenCalledExactlyOnceWith('old', 1, { bumpTimestamp: false, onStale: 'copyIfOwn' });
                expect(books.save).not.toHaveBeenCalled();
                expect(books.update).not.toHaveBeenCalled();
                expect(snackBar.open).not.toHaveBeenCalled();
                expect([...stored.keys()]).toEqual(['old']);
                expect(stored.get('old')).toBe(newer);
                expect(service.currentBookId()).toBe('old');
                expect(state.messages().map(m => m.id)).toEqual(['m1', 'theirs']);
            });
        });
    });

    describe('keepBothVersions', () => {
        const cache = { kbCacheName: 'cache', kbCacheExpireTime: 5, kbCacheTokens: 6, kbCacheHash: 'hash' };
        const here = book({ collectionId: 'c1', lastActiveAt: 400, messages: [model('m1'), model('mine')], stats: { ...book().stats, ...cache } });
        const incoming = book({ collectionId: 'c1', lastActiveAt: 500, messages: [model('m1'), model('theirs')] });

        beforeEach(() => {
            vi.spyOn(Date, 'now').mockReturnValue(900);
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            stored.set('taken', book({ id: 'taken', name: 'ui.CONFLICT_COPY_NAME|Act 1', collectionId: 'c1' }));
        });

        it.each<[string, Book | null, Book | undefined]>([
            ['the cloud\'s under the id', incoming, incoming],
            ['nothing under the id of a Book deleted elsewhere', null, undefined],
        ])('stores this version as a named copy without its server cache and %s, leaving the session alone', async (_what, replacement, under) => {
            stored.set('old', here);

            const copy = await service.keepBothVersions('old', 400, replacement);

            expect(copy).toEqual({
                ...here, id: copy!.id, name: 'ui.CONFLICT_COPY_NAME|Act 1-1', createdAt: 900, lastActiveAt: 900,
                stats: { ...here.stats, kbCacheName: null, kbCacheExpireTime: null, kbCacheTokens: 0, kbCacheHash: null },
            });
            expect(stored.get(copy!.id)).toBe(copy);
            expect(stored.get('old')).toBe(under);
            expect(service.currentBookId()).toBeNull();
            expect(snackBar.open).not.toHaveBeenCalled();
            expect(service.lastSavedAt()).toBe(0);
        });

        it.each<[string, () => void]>([
            ['is at another version', () => stored.set('old', { ...here, lastActiveAt: 450 })],
            ['is gone', () => undefined],
        ])('writes nothing when the stored Book %s', async (_case, arrange) => {
            arrange();
            const before = [...stored];

            await expect(service.keepBothVersions('old', 400, incoming)).resolves.toBeNull();

            expect([...stored]).toEqual(before);
        });

        it('moves a session on that version onto the copy after the saves before it, reloading nothing and keeping the server cache', async () => {
            await openBook({ ...here, stats: book().stats });
            stored.set('old', here);
            state.messages.set([model('m1'), model('mine'), model('unsaved')]);
            const first = deferred<SessionWrite>();
            writer.write.mockReturnValueOnce(first.promise);

            const save = service.saveCurrentSessionToBook({ bumpTimestamp: false });
            const keep = service.keepBothVersions('old', 400, incoming);
            await flush();
            expect(books.replaceKeepingCopy).not.toHaveBeenCalled();
            first.resolve({ kind: 'written', lastActiveAt: 400 });
            await save;
            const copy = await keep;

            expect(copy!.stats).toMatchObject(cache);
            expect(service.currentBookId()).toBe(copy!.id);
            expect(state.messages().map(m => m.id)).toEqual(['m1', 'mine', 'unsaved']);
            expect(chatRepo.deleteMessages).not.toHaveBeenCalled();

            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenLastCalledWith(copy!.id, 900, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('leaves a session on another version of the Book to its next save', async () => {
            await openBook(book({ collectionId: 'c1', lastActiveAt: 300, messages: [model('m1')] }));
            stored.set('old', here);

            const copy = await service.keepBothVersions('old', 400, incoming);

            expect(copy!.stats.kbCacheName).toBeNull();
            expect(service.currentBookId()).toBe('old');
            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenLastCalledWith('old', 300, { bumpTimestamp: true, onStale: 'copy' });
        });
    });

    describe('renameBook and moveBook', () => {
        beforeEach(async () => {
            await openBook(book({ messages: [model('m1')] }));
            vi.spyOn(Date, 'now').mockReturnValue(50);
        });

        it('bases the next save on the renamed version when the stored Book was the basis', async () => {
            await service.renameBook('old', ' Renamed ');

            expect(stored.get('old')).toMatchObject({ name: 'Renamed', lastActiveAt: 50 });
            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenLastCalledWith('old', 50, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('renames a newer stored version and keeps a stale session stale', async () => {
            stored.set('old', book({ lastActiveAt: 5, messages: [model('m1'), model('theirs')] }));

            await service.renameBook('old', 'Renamed');

            expect(stored.get('old')).toMatchObject({ name: 'Renamed', lastActiveAt: 50 });
            expect(stored.get('old')?.messages.map(m => m.id)).toEqual(['m1', 'theirs']);
            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenLastCalledWith('old', 1, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('moves the Book and bases the next save on the moved version', async () => {
            await service.moveBook('old', 'c2');

            expect(collections.exists).toHaveBeenCalledWith('c2');
            expect(stored.get('old')).toMatchObject({ collectionId: 'c2', lastActiveAt: 50 });
            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenLastCalledWith('old', 50, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('refuses a target collection that does not exist', async () => {
            collections.exists.mockResolvedValue(false);
            const before = stored.get('old');

            await expect(service.moveBook('old', 'gone')).rejects.toThrow('Target collection does not exist.');

            expect(books.update).not.toHaveBeenCalled();
            expect(stored.get('old')).toBe(before);
        });

        it('refuses a Book that is not stored', async () => {
            await expect(service.moveBook('gone', 'c2')).rejects.toThrow('Book gone not found.');
        });

        it('leaves a Book already in the target collection alone', async () => {
            const before = stored.get('old');

            await service.moveBook('old', 'root');

            expect(stored.get('old')).toBe(before);
            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenLastCalledWith('old', 1, { bumpTimestamp: true, onStale: 'copy' });
        });
    });

    describe('one session operation at a time', () => {
        beforeEach(() => {
            stored.set('next', book({ id: 'next', lastActiveAt: 3 }));
        });

        it('starts a loadBook called while loadFiles runs once loadFiles is done', async () => {
            const read = deferred<void>();
            sessionFile.loadFilesIntoState.mockReturnValueOnce(read.promise);

            const reread = service.loadFiles('stored', false);
            const load = service.loadBook('next', false);
            await flush();
            expect(books.get).not.toHaveBeenCalled();

            read.resolve();
            await Promise.all([reread, load]);
            expect(books.get).toHaveBeenCalledWith('next');
            expect(service.currentBookId()).toBe('next');
        });

        it('starts a loadFiles called while loadBook runs once loadBook is done', async () => {
            const target = deferred<Book | undefined>();
            books.get.mockReturnValueOnce(target.promise);

            const load = service.loadBook('next', false);
            const reread = service.loadFiles('stored', false);
            await flush();
            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();

            target.resolve(stored.get('next'));
            await Promise.all([load, reread]);
            expect(sessionFile.loadFilesIntoState).toHaveBeenCalledWith(false);
            expect(writer.write).toHaveBeenCalledWith('next', 3, { bumpTimestamp: false, onStale: 'copyIfOwn' });
        });

        it('opens the folder picker at once, outside the queue, and reads the picked folder once the queue reaches it', async () => {
            await openBook(stored.get('next')!);
            const first = deferred<SessionWrite>();
            writer.write.mockReturnValueOnce(first.promise);

            const save = service.saveCurrentSessionToBook();
            const reread = service.loadFiles('pickFolder', true);
            await flush();
            expect(fileSystem.selectDirectory).toHaveBeenCalledOnce();
            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();

            first.resolve({ kind: 'written', lastActiveAt: 7 });
            await Promise.all([save, reread]);
            expect(sessionFile.loadFilesIntoState).toHaveBeenCalledWith(true);
            expect(writer.write).toHaveBeenLastCalledWith('next', 7, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('changes nothing, the status included, when the player closes the folder picker', async () => {
            fileSystem.selectDirectory.mockResolvedValueOnce(null);

            await expect(service.loadFiles('pickFolder', true)).resolves.toBe('cancelled');

            expect(state.status()).toBe('idle');
            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();
            expect(snackBar.open).not.toHaveBeenCalled();
        });

        it('queues nothing and leaves the error status when the folder picker fails', async () => {
            fileSystem.selectDirectory.mockRejectedValueOnce(new Error('no picker'));
            vi.spyOn(console, 'error').mockImplementation(() => undefined);

            await expect(service.loadFiles('pickFolder', true)).resolves.toBe('failed');

            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();
            expect(state.status()).toBe('error');
            await service.loadBook('next', false);
            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();
        });

        describe('with a current Book', () => {
            beforeEach(async () => {
                await openBook(book({ messages: [model('m1')] }));
            });

            it('runs two saves called together one after the other, the second on the version the first wrote', async () => {
                const first = deferred<SessionWrite>();
                writer.write.mockReturnValueOnce(first.promise);

                const a = service.saveCurrentSessionToBook();
                const b = service.saveCurrentSessionToBook();
                await flush();
                expect(writer.write).toHaveBeenCalledTimes(1);

                first.resolve({ kind: 'written', lastActiveAt: 7 });
                await Promise.all([a, b]);
                expect(writer.write.mock.calls.map(c => c[1])).toEqual([1, 7]);
            });

            it('skips a save queued behind a switch', async () => {
                const load = service.loadBook('next', false);
                const save = service.saveCurrentSessionToBook();

                await Promise.all([load, save]);

                expect(writer.write).not.toHaveBeenCalled();
                expect(service.currentBookId()).toBe('next');
            });

            it('refuses a single-file write or delete queued behind a switch, changing nothing', async () => {
                const load = service.loadBook('next', false);
                const update = service.updateSingleFile('notes.md', 'x');
                const remove = service.deleteSingleFile('notes.md');

                await Promise.all([
                    load,
                    expect(update).rejects.toThrow('ui.FILE_WRITE_SESSION_CHANGED'),
                    expect(remove).rejects.toThrow('ui.FILE_WRITE_SESSION_CHANGED'),
                ]);

                expect(sessionFile.writeSingleFile).not.toHaveBeenCalled();
                expect(sessionFile.deleteSingleFile).not.toHaveBeenCalled();
                expect(writer.write).not.toHaveBeenCalled();
            });

            it('writes and saves a single-file write that is not behind a switch', async () => {
                await service.updateSingleFile('notes.md', 'x');
                await service.deleteSingleFile('notes.md');

                expect(sessionFile.writeSingleFile).toHaveBeenCalledWith('notes.md', 'x');
                expect(sessionFile.deleteSingleFile).toHaveBeenCalledWith('notes.md');
                expect(writer.write.mock.calls.map(c => c[2])).toEqual([
                    { bumpTimestamp: true, onStale: 'copy' },
                    { bumpTimestamp: true, onStale: 'copy' },
                ]);
            });

            it('writes and saves what a change makes of a file as it is once the queue reaches it, or of one not loaded', async () => {
                state.loadedFiles.set(new Map([['notes.md', 'old']]));
                sessionFile.writeSingleFile.mockImplementationOnce(async (name: string, content: string) => state.loadedFiles.set(new Map([[name, content]])));

                const update = service.updateSingleFile('notes.md', 'x');
                const edit = service.editSingleFile('notes.md', content => `${content}y`, service.mark());
                const add = service.editSingleFile('new.md', content => String(content), service.mark());

                expect([await edit, await add, await update]).toEqual([true, true, undefined]);
                expect(sessionFile.writeSingleFile.mock.calls).toEqual([['notes.md', 'x'], ['notes.md', 'xy'], ['new.md', 'undefined']]);
                expect(writer.write).toHaveBeenCalledTimes(3);
            });

            it('writes nothing when the change of a file gives null, throws, or is for a session no longer current', async () => {
                const session = service.mark();
                const change = vi.fn(() => 'x');

                expect(await service.editSingleFile('notes.md', () => null, session)).toBe(false);
                await expect(service.editSingleFile('notes.md', () => { throw new Error('changed'); }, session)).rejects.toThrow('changed');
                await service.loadBook('next', false);
                await expect(service.editSingleFile('notes.md', change, session)).rejects.toThrow('ui.FILE_WRITE_SESSION_CHANGED');

                expect(change).not.toHaveBeenCalled();
                expect(sessionFile.writeSingleFile).not.toHaveBeenCalled();
                expect(writer.write).not.toHaveBeenCalled();
            });

            it('writes a save queued behind a kept copy, into the copy', async () => {
                vi.spyOn(Date, 'now').mockReturnValue(900);
                vi.spyOn(console, 'warn').mockImplementation(() => undefined);
                writer.write.mockResolvedValueOnce({ kind: 'conflict', book: book({ messages: [model('m1')] }), stored: book({ lastActiveAt: 5 }) });

                const a = service.saveCurrentSessionToBook();
                const b = service.saveCurrentSessionToBook();
                await Promise.all([a, b]);

                const copyId = service.currentBookId();
                expect(copyId).not.toBe('old');
                expect(writer.write.mock.calls[1]).toEqual([copyId, 900, { bumpTimestamp: true, onStale: 'copy' }]);
            });

            it('runs the next queued call when an earlier one fails', async () => {
                writer.write.mockRejectedValueOnce(new Error('idb down'));

                const a = service.saveCurrentSessionToBook();
                const b = service.saveCurrentSessionToBook();

                await Promise.all([expect(a).rejects.toThrow('idb down'), b]);
                expect(writer.write).toHaveBeenCalledTimes(2);
            });
        });
    });

    describe('idle', () => {
        it('resolves with nothing queued', async () => {
            await expect(service.idle()).resolves.toBeUndefined();
        });

        it('resolves once the running operation and those queued while it waits have settled', async () => {
            await openBook(book({ messages: [model('m1')] }));
            const first = deferred<SessionWrite>();
            const second = deferred<SessionWrite>();
            writer.write.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
            let idle = false;

            const a = service.saveCurrentSessionToBook();
            void service.idle().then(() => { idle = true; });
            await flush();
            const b = service.saveCurrentSessionToBook();
            first.resolve({ kind: 'written', lastActiveAt: 7 });
            await a;
            await flush();
            expect(idle).toBe(false);

            second.resolve({ kind: 'written', lastActiveAt: 8 });
            await b;
            await flush();
            expect(idle).toBe(true);
        });

        it('resolves after a queued operation that failed', async () => {
            await openBook(book({ messages: [model('m1')] }));
            writer.write.mockRejectedValueOnce(new Error('idb down'));

            const save = service.saveCurrentSessionToBook();

            await expect(service.idle()).resolves.toBeUndefined();
            await expect(save).rejects.toThrow('idb down');
        });
    });

    describe('refreshKnowledgeBase', () => {
        it('settles the KB state, then saves the Book without stamping it, once earlier work is done, leaving the status alone', async () => {
            await openBook(book());
            stored.set('next', book({ id: 'next', lastActiveAt: 3 }));
            const target = deferred<Book | undefined>();
            books.get.mockReturnValueOnce(target.promise);
            sessionFile.refreshKbState.mockImplementationOnce(async () => { expect(writer.write).not.toHaveBeenCalled(); });

            const load = service.loadBook('next', false);
            const refresh = service.refreshKnowledgeBase();
            await flush();
            expect(sessionFile.refreshKbState).not.toHaveBeenCalled();

            target.resolve(stored.get('next'));
            await load;
            state.status.set('generating');
            await refresh;

            expect(sessionFile.refreshKbState).toHaveBeenCalledOnce();
            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();
            expect(writer.write).toHaveBeenCalledExactlyOnceWith('next', 3, { bumpTimestamp: false, onStale: 'copyIfOwn' });
            expect(state.status()).toBe('generating');
        });

        it('does nothing without a current Book', async () => {
            await service.refreshKnowledgeBase();

            expect(sessionFile.refreshKbState).not.toHaveBeenCalled();
            expect(writer.write).not.toHaveBeenCalled();
        });

        it('resolves with the error status, saving nothing, when settling the KB state fails', async () => {
            await openBook(book());
            sessionFile.refreshKbState.mockRejectedValueOnce(new Error('offline'));
            const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

            await expect(service.refreshKnowledgeBase()).resolves.toBeUndefined();

            expect(state.status()).toBe('error');
            expect(logged).toHaveBeenCalledOnce();
            expect(writer.write).not.toHaveBeenCalled();
        });
    });

    describe('loadFiles', () => {
        beforeEach(async () => {
            await openBook(book({ messages: [model('m1')] }));
            stored.set('next', book({ id: 'next', lastActiveAt: 3 }));
        });

        it.each<[string, 'stored' | 'folder' | 'pickFolder', boolean, boolean]>([
            ['re-reads file_store', 'stored', false, false],
            ['reads the folder already picked', 'folder', false, true],
            ['opens the picker, then reads the picked folder', 'pickFolder', true, true],
        ])('%s and saves the Book', async (_case, from, picks, fromFolder) => {
            await expect(service.loadFiles(from, true)).resolves.toBe('loaded');

            expect(fileSystem.selectDirectory).toHaveBeenCalledTimes(picks ? 1 : 0);
            expect(sessionFile.loadFilesIntoState).toHaveBeenCalledExactlyOnceWith(fromFolder);
            expect(writer.write).toHaveBeenCalledExactlyOnceWith('old', 1, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('answers failed when reading the files fails', async () => {
            sessionFile.loadFilesIntoState.mockRejectedValueOnce(new Error('NotReadableError'));
            vi.spyOn(console, 'error').mockImplementation(() => undefined);

            await expect(service.loadFiles('folder', true)).resolves.toBe('failed');

            expect(writer.write).not.toHaveBeenCalled();
            expect(state.status()).toBe('error');
        });

        /** The folder read refuses the folder for `reason`, as the disk sync does once it set the loading state. */
        function refuseFolder(reason: FolderRefusal): void {
            sessionFile.loadFilesIntoState.mockImplementationOnce(async () => {
                state.status.set('loading');
                throw new FolderRefusedError(reason);
            });
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        }

        it.each<[FolderRefusal, string]>([
            ['unreadable', 'ui.FOLDER_UNREADABLE'],
            ['noStoryFiles', 'ui.FOLDER_HAS_NO_STORY_FILES'],
        ])('changes nothing and tells why when the folder is refused as %s', async (reason, message) => {
            refuseFolder(reason);

            await expect(service.loadFiles('folder', true)).resolves.toBe('folderRefused');

            expect(files.save).not.toHaveBeenCalled();
            expect(writer.write).not.toHaveBeenCalled();
            expect(state.status()).toBe('idle');
            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith(message, 'ui.CLOSE', { duration: 5000 });
        });

        it('changes nothing and tells why when the folder the picker just opened for is refused', async () => {
            refuseFolder('noStoryFiles');

            await expect(service.loadFiles('pickFolder', true)).resolves.toBe('folderRefused');

            expect(fileSystem.selectDirectory).toHaveBeenCalledOnce();
            expect(sessionFile.loadFilesIntoState).toHaveBeenCalledExactlyOnceWith(true);
            expect(writer.write).not.toHaveBeenCalled();
            expect(state.status()).toBe('idle');
            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('ui.FOLDER_HAS_NO_STORY_FILES', 'ui.CLOSE', { duration: 5000 });
        });

        it('reads and writes nothing and says so when another Book is current by the time a load given the session reaches the queue', async () => {
            const session = service.mark();
            await service.loadBook('next', false);
            vi.clearAllMocks();

            await expect(service.loadFiles('folder', true, session)).resolves.toBe('sessionChanged');

            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();
            expect(files.save).not.toHaveBeenCalled();
            expect(writer.write).not.toHaveBeenCalled();
            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('ui.FOLDER_LOAD_SESSION_CHANGED', 'ui.CLOSE', { duration: 5000 });
            expect(service.currentBookId()).toBe('next');
        });

        it('reads and writes nothing when the session was unloaded since its mark', async () => {
            const session = service.mark();
            await service.unloadCurrentSession(false);

            await expect(service.loadFiles('folder', true, session)).resolves.toBe('sessionChanged');

            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();
            expect(snackBar.open).toHaveBeenCalledWith('ui.FOLDER_LOAD_SESSION_CHANGED', 'ui.CLOSE', { duration: 5000 });
        });

        it('reads and writes nothing when another Book is opened while the folder picker is open', async () => {
            const picked = deferred<object>();
            fileSystem.selectDirectory.mockReturnValueOnce(picked.promise);

            const loading = service.loadFiles('pickFolder', true);
            await flush();
            await service.loadBook('next', false);
            vi.clearAllMocks();
            picked.resolve({});

            await expect(loading).resolves.toBe('sessionChanged');
            expect(sessionFile.loadFilesIntoState).not.toHaveBeenCalled();
            expect(writer.write).not.toHaveBeenCalled();
            expect(snackBar.open).toHaveBeenCalledExactlyOnceWith('ui.FOLDER_LOAD_SESSION_CHANGED', 'ui.CLOSE', { duration: 5000 });
        });

        it('re-reads file_store into the session that is current when it reaches the queue', async () => {
            const target = deferred<Book | undefined>();
            books.get.mockReturnValueOnce(target.promise);

            const load = service.loadBook('next', false);
            const reread = service.loadFiles('stored', false);
            target.resolve(stored.get('next'));

            await expect(reread).resolves.toBe('loaded');
            await load;
            expect(writer.write).toHaveBeenLastCalledWith('next', 3, { bumpTimestamp: false, onStale: 'copyIfOwn' });
        });

        it('loads into the copy the session was kept as since its mark', async () => {
            const session = service.mark();
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            writer.write.mockResolvedValueOnce({ kind: 'conflict', book: book({ messages: [model('m1')] }), stored: book({ lastActiveAt: 5 }) });
            await service.saveCurrentSessionToBook();
            const copyId = service.currentBookId();

            await expect(service.loadFiles('folder', true, session)).resolves.toBe('loaded');

            expect(sessionFile.loadFilesIntoState).toHaveBeenCalledWith(true);
            expect(writer.write).toHaveBeenLastCalledWith(copyId, expect.any(Number), { bumpTimestamp: true, onStale: 'copy' });
        });
    });

    describe('startEmptySession', () => {
        it('bases the next save on the version of the Book it created', async () => {
            vi.spyOn(Date, 'now').mockReturnValue(300);

            await service.startEmptySession();
            await service.saveCurrentSessionToBook();

            const bookId = service.currentBookId();
            expect(stored.get(bookId!)?.lastActiveAt).toBe(300);
            expect(writer.write).toHaveBeenCalledExactlyOnceWith(bookId, 300, { bumpTimestamp: true, onStale: 'copy' });
        });

        it('stores the new Book in the collection before it becomes the current one', async () => {
            await openBook(book());
            const currentAtSave: (string | null)[] = [];
            books.save.mockImplementationOnce(async (b: Book) => {
                currentAtSave.push(service.currentBookId());
                stored.set(b.id, b);
            });

            await service.startEmptySession('c1');

            expect(currentAtSave).toEqual([null]);
            const created = books.save.mock.calls[0][0];
            expect(created.collectionId).toBe('c1');
            expect(service.currentBookId()).toBe(created.id);
        });

        it('leaves no Book current and rethrows when storing the new Book fails', async () => {
            await openBook(book());
            books.save.mockRejectedValueOnce(new Error('QuotaExceededError'));
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);

            await expect(service.startEmptySession()).rejects.toThrow('QuotaExceededError');

            expect(service.currentBookId()).toBeNull();

            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenCalledOnce();
        });
    });

    describe('loadBook', () => {
        it('opens the Book: its files into file_store and memory, its messages into the chat', async () => {
            stored.set('old', book({ files: [{ name: ZH_BASIC, content: '世界', tokens: 3 }], messages: [model('m1')] }));

            await service.loadBook('old');

            expect(files.save).toHaveBeenCalledWith(ZH_BASIC, '世界', 3);
            expect(state.loadedFiles()).toEqual(new Map([[ZH_BASIC, '世界']]));
            expect(state.fileTokenCounts()).toEqual(new Map([[ZH_BASIC, 3]]));
            expect(service.currentBookId()).toBe('old');
            expect(state.messages().map(m => m.id)).toEqual(['m1']);
            expect(state.status()).toBe('idle');
        });

        it('ends the status of a turn sent without a current Book when the Book to load is gone', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            state.status.set('generating');

            await expect(service.loadBook('gone')).rejects.toThrow('Book gone not found!');

            expect(state.status()).toBe('idle');
        });

        describe('when restoring the messages fails', () => {
            const failure = new Error('QuotaExceededError');
            let original: Book;

            beforeEach(() => {
                original = book({ files: [{ name: ZH_BASIC, content: '世界' }], messages: [model('m1')] });
                stored.set('old', original);
                chatRepo.saveMessages.mockRejectedValueOnce(failure);
                vi.spyOn(console, 'error').mockImplementation(() => undefined);
            });

            it('leaves no current Book, clears the session stores, shows the error and rethrows, writing no Book', async () => {
                await expect(service.loadBook('old')).rejects.toBe(failure);

                expect(service.currentBookId()).toBeNull();
                expect(state.messages()).toEqual([]);
                expect(state.loadedFiles().size).toBe(0);
                expect(lastActiveBook.set).toHaveBeenCalledWith(null);
                expect(chatRepo.deleteMessages).toHaveBeenCalledTimes(2);
                expect(chatRepo.deleteMessages.mock.invocationCallOrder[1]).toBeGreaterThan(chatRepo.saveMessages.mock.invocationCallOrder[0]);
                expect(chatRepo.deleteSunkUsage).toHaveBeenCalledTimes(2);
                expect(files.clear).toHaveBeenCalledTimes(2);
                expect(snackBar.open).toHaveBeenCalledWith('ui.BOOK_LOAD_FAILED', 'ui.CLOSE', { duration: 0, panelClass: ['snackbar-error'] });
                expect(state.status()).toBe('idle');
                expect(writer.write).not.toHaveBeenCalled();
                expect(books.save).not.toHaveBeenCalled();
                expect(books.update).not.toHaveBeenCalled();
                expect(stored.get('old')).toBe(original);

                await service.loadFiles('stored', false);
                expect(writer.write).not.toHaveBeenCalled();

                service.currentBookId.set('old');
                await service.saveCurrentSessionToBook();
                expect(writer.write).toHaveBeenCalledWith('old', null, { bumpTimestamp: true, onStale: 'copy' });
            });

            it('resets the session memory even when clearing the stores fails', async () => {
                chatRepo.deleteMessages.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('idb down'));

                await expect(service.loadBook('old')).rejects.toBe(failure);

                expect(service.currentBookId()).toBeNull();
                expect(state.messages()).toEqual([]);
                expect(snackBar.open).toHaveBeenCalledWith('ui.BOOK_LOAD_FAILED', 'ui.CLOSE', { duration: 0, panelClass: ['snackbar-error'] });
                expect(console.error).toHaveBeenCalledWith('[SessionService] Clearing the session stores after a failed load failed', expect.any(Error));
            });
        });
    });

    describe('startNewGame', () => {
        const PROFILE = { name: '程楊宗', faction: '', background: '', interests: '', appearance: '' };
        const SCENARIO: Scenario = { id: 's', name: 'S', lang: 'zh-tw', baseDir: 'assets/s', files: { BASIC_SETTINGS: ZH_BASIC } };

        beforeEach(() => {
            collections.createForNewGame.mockResolvedValue({ id: 'col' });
            fileSystem.getFallbackContent.mockResolvedValue('<!uc_name> 的世界');
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        });

        it('stores the new Book before it becomes the current one', async () => {
            await openBook(book());
            const currentAtSave: (string | null)[] = [];
            books.save.mockImplementationOnce(async (b: Book) => {
                currentAtSave.push(service.currentBookId());
                stored.set(b.id, b);
            });

            await service.startNewGame(PROFILE, SCENARIO);

            expect(currentAtSave).toEqual([null]);
            expect(service.currentBookId()).toBe(books.save.mock.calls[0][0].id);
        });

        it('leaves no Book current and rethrows when storing the new Book fails', async () => {
            await openBook(book());
            books.save.mockRejectedValueOnce(new Error('QuotaExceededError'));
            vi.spyOn(console, 'error').mockImplementation(() => undefined);

            await expect(service.startNewGame(PROFILE, SCENARIO)).rejects.toThrow('QuotaExceededError');

            expect(service.currentBookId()).toBeNull();
            expect(files.save).not.toHaveBeenCalled();
            expect(writer.write).toHaveBeenCalledExactlyOnceWith('old', 1, { bumpTimestamp: false, onStale: 'copyIfOwn' });
            expect(snackBar.open).toHaveBeenCalledWith('ui.GAME_INIT_FAILED', 'ui.CLOSE', { duration: 5000 });
            expect(state.status()).toBe('idle');

            await service.saveCurrentSessionToBook();
            expect(writer.write).toHaveBeenCalledOnce();
        });

        it('bases the re-read\'s save, and the saves after it, on the version of the Book it created', async () => {
            vi.spyOn(Date, 'now').mockReturnValue(400);

            await service.startNewGame(PROFILE, SCENARIO);
            await service.saveCurrentSessionToBook();

            const bookId = service.currentBookId();
            expect(stored.get(bookId!)).toMatchObject({ collectionId: 'col', lastActiveAt: 400 });
            expect(files.save).toHaveBeenCalledWith(ZH_BASIC, '程楊宗 的世界');
            expect(writer.write.mock.calls).toEqual([
                [bookId, 400, { bumpTimestamp: false, onStale: 'copyIfOwn' }],
                [bookId, 400, { bumpTimestamp: true, onStale: 'copy' }],
            ]);
        });

        it('reads the scenario files before the queue reaches it, and unloads only once it does', async () => {
            await openBook(book({ messages: [model('m1')] }));
            const held = deferred<SessionWrite>();
            writer.write.mockReturnValueOnce(held.promise);

            const save = service.saveCurrentSessionToBook();
            const start = service.startNewGame(PROFILE, SCENARIO);
            await flush();
            expect(fileSystem.getFallbackContent).toHaveBeenCalledWith(`assets/s/${ZH_BASIC}`);
            expect(chatRepo.deleteMessages).not.toHaveBeenCalled();
            expect(collections.createForNewGame).not.toHaveBeenCalled();

            held.resolve({ kind: 'written', lastActiveAt: 7 });
            await Promise.all([save, start]);
            expect(writer.write.mock.calls[1]).toEqual(['old', 7, { bumpTimestamp: false, onStale: 'copyIfOwn' }]);
            expect(service.currentBookId()).not.toBe('old');
        });
    });

    describe('createNextBook', () => {
        it('seeds the next act from the copy when the unload keeps the session as a copy', async () => {
            await openBook(book({ collectionId: 'c1', files: [{ name: ZH_BASIC, content: '世界' }], messages: [model('m1')] }));
            const session = book({ collectionId: 'c1', files: [{ name: ZH_BASIC, content: '本機' }], messages: [model('m1'), model('mine')] });
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            writer.write.mockResolvedValueOnce({ kind: 'conflict', book: session, stored: book({ collectionId: 'c1', lastActiveAt: 5 }) });

            await service.createNextBook();

            expect(writer.write).toHaveBeenCalledExactlyOnceWith('old', 1, { bumpTimestamp: false, onStale: 'copy' });
            const [copy, next] = books.save.mock.calls.map(([b]) => b);
            expect(copy.messages.map(m => m.id)).toEqual(['m1', 'mine']);
            expect(next.files).toEqual([{ name: ZH_BASIC, content: '本機' }]);
            expect(next.collectionId).toBe('c1');
            expect(service.currentBookId()).toBe(next.id);
        });

        it('does nothing without a current Book', async () => {
            await service.createNextBook();
            expect(chatRepo.deleteMessages).not.toHaveBeenCalled();
            expect(books.save).not.toHaveBeenCalled();
        });
    });

    describe('createSceneBook', () => {
        it('unloads, opens the new Book, re-reads its files and saves it, all within one queued call', async () => {
            await openBook(book({ collectionId: 'c1', messages: [model('m1')] }));
            vi.spyOn(Date, 'now').mockReturnValue(600);

            const newId = await service.createSceneBook('Scene', new Map([[ZH_BASIC, '場景']]));

            expect(service.currentBookId()).toBe(newId);
            expect(stored.get(newId)).toMatchObject({ name: 'Scene', collectionId: 'c1', files: [{ name: ZH_BASIC, content: '場景' }] });
            expect(sessionFile.loadFilesIntoState).toHaveBeenCalledExactlyOnceWith(false);
            expect(writer.write.mock.calls).toEqual([
                ['old', 1, { bumpTimestamp: false, onStale: 'copyIfOwn' }],
                [newId, 600, { bumpTimestamp: false, onStale: 'copyIfOwn' }],
                [newId, 600, { bumpTimestamp: true, onStale: 'copy' }],
            ]);
        });
    });

    describe('forkBookFromMessage', () => {
        it('flushes the current Book as a content save and forks from the copy when the stored Book is newer', async () => {
            await openBook(book({ messages: [model('m1')] }));
            state.messages.set([model('m1'), model('mine')]);
            const session = book({ messages: [model('m1'), model('mine')] });
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            writer.write.mockResolvedValueOnce({ kind: 'conflict', book: session, stored: book({ lastActiveAt: 5 }) });

            const forkId = await service.forkBookFromMessage('old', 'mine', 'Fork');

            expect(writer.write).toHaveBeenCalledWith('old', 1, { bumpTimestamp: false, onStale: 'copy' });
            const [copy, fork] = books.save.mock.calls.map(([b]) => b);
            expect(copy.messages.map(m => m.id)).toEqual(['m1', 'mine']);
            expect(fork).toMatchObject({ id: forkId, name: 'Fork' });
            expect(fork.messages.map(m => m.id)).toEqual(['m1', 'mine']);
            expect(service.currentBookId()).toBe(forkId);
        });
    });

    describe('nukeAllCaches', () => {
        it('clears the four cache fields of each Book holding one through update, keeping its lastActiveAt, and leaves the rest as stored', async () => {
            const cached = book({
                id: 'cached',
                lastActiveAt: 9,
                stats: { ...book().stats, kbCacheName: 'cache', kbCacheExpireTime: 5, kbCacheTokens: 10, kbCacheHash: 'hash', estimatedKbTokens: 3 },
            });
            const plain = book({ id: 'plain' });
            stored.set('cached', cached);
            stored.set('plain', plain);
            cacheManager.clearAllServerCaches.mockResolvedValue(2);

            await expect(service.nukeAllCaches()).resolves.toBe(2);

            expect(books.update.mock.calls.map(([id]) => id)).toEqual(['cached']);
            expect(stored.get('cached')).toMatchObject({
                lastActiveAt: 9,
                stats: { kbCacheName: null, kbCacheExpireTime: null, kbCacheTokens: 0, kbCacheHash: null, estimatedKbTokens: 3 },
            });
            expect(stored.get('plain')).toBe(plain);
            expect(books.save).not.toHaveBeenCalled();
        });
    });

    describe('deleteBook', () => {
        it('unloads the current Book without saving it, then deletes it', async () => {
            await openBook(book({ messages: [model('m1')] }));

            await service.deleteBook('old');

            expect(writer.write).not.toHaveBeenCalled();
            expect(chatRepo.deleteMessages).toHaveBeenCalled();
            expect(chatRepo.deleteMessages.mock.invocationCallOrder[0]).toBeLessThan(books.delete.mock.invocationCallOrder[0]);
            expect(stored.has('old')).toBe(false);
            expect(service.currentBookId()).toBeNull();
        });

        it('sends the request to delete the current Book\'s server cache before the unload', async () => {
            await openBook(book({ messages: [model('m1')] }));

            await service.deleteBook('old');

            expect(cacheManager.cleanupCache).toHaveBeenCalledOnce();
            expect(cacheManager.cleanupCache.mock.invocationCallOrder[0]).toBeLessThan(chatRepo.deleteMessages.mock.invocationCallOrder[0]);
        });

        it('deletes the current Book without waiting for the server cache\'s delete to answer', async () => {
            await openBook(book({ messages: [model('m1')] }));
            cacheManager.cleanupCache.mockReturnValue(new Promise<void>(() => undefined));

            await service.deleteBook('old');

            expect(books.delete).toHaveBeenCalledWith('old');
            expect(service.currentBookId()).toBeNull();
        });

        it('deletes a Book that is not current without unloading the session or touching the server cache', async () => {
            await openBook(book({ messages: [model('m1')] }));
            stored.set('other', book({ id: 'other' }));

            await service.deleteBook('other');

            expect(chatRepo.deleteMessages).not.toHaveBeenCalled();
            expect(cacheManager.cleanupCache).not.toHaveBeenCalled();
            expect(stored.has('other')).toBe(false);
            expect(service.currentBookId()).toBe('old');
        });
    });
});
