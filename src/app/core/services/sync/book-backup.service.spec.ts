import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { BookBackup, BookBackupSide } from '../../models/book-backup.types';
import { ROOT_COLLECTION_ID, type Book } from '../../models/types';
import { FakeIndexedDb, stubIndexedDb } from '../../testing/fake-indexed-db';
import { InMemoryKVStore } from '../../testing/in-memory-kv-store';
import { CollectionService } from '../collection.service';
import { KVStore } from '../kv/kv-store';
import { BookRepository } from '../storage/book.repository';
import { IdbBootstrap } from '../storage/idb-bootstrap.service';
import { BookBackupRepository, bookBackupKey, parseBookBackupKey } from './book-backup.repository';
import { BookBackupService } from './book-backup.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY_MS;
const DB = 'TextRPG_Backups';
const STORE = 'book_backups_store';

function book(overrides: Partial<Book> = {}): Book {
    return {
        id: 'b1', name: 'Act 1', collectionId: 'c1', createdAt: 1, lastActiveAt: 2, preview: '', messages: [], files: [],
        stats: {
            tokenUsage: { freshInput: 0, cached: 0, output: 0, total: 0 }, estimatedCost: 0, historyStorageUsage: 0, sunkUsageHistory: [],
            kbStorageUsageAcc: 0, kbCacheName: null, kbCacheExpireTime: null, kbCacheTokens: 0, estimatedKbTokens: 0, kbCacheHash: null,
        },
        ...overrides,
    };
}

describe('bookBackupKey', () => {
    it('names the Book and the time, and reads them back', () => {
        expect(bookBackupKey('b1', 1234)).toBe('b1|1234');
        expect(parseBookBackupKey('b1|1234')).toEqual({ bookId: 'b1', replacedAt: 1234 });
    });

    it.each(['b1', '|1234', 'b1|', 'b1|12a'])('reads no Book and time from %s', key => {
        expect(parseBookBackupKey(key)).toBeNull();
    });
});

describe('BookBackupService', () => {
    let origin: FakeIndexedDb;
    let books: Map<string, Book>;
    let service: BookBackupService;

    const rows = () => origin.databases.get(DB)?.stores.get(STORE) ?? new Map<string, unknown>();
    const keys = () => [...rows().keys()].sort();

    /** Stores a version of Book `bookId` replaced at `replacedAt`. */
    function seed(bookId: string, replacedAt: number, kept: Partial<Book> = {}, side: BookBackupSide = 'local'): void {
        if (!origin.databases.has(DB)) origin.databases.set(DB, { version: 1, stores: new Map([[STORE, new Map()]]) });
        const version = book({ id: bookId, name: `Name of ${bookId}`, ...kept });
        const backup: BookBackup = { bookId, name: version.name, replacedAt, side, book: version };
        rows().set(bookBackupKey(bookId, replacedAt), backup);
    }

    beforeEach(() => {
        vi.spyOn(Date, 'now').mockReturnValue(NOW);
        origin = stubIndexedDb();
        books = new Map();
        TestBed.configureTestingModule({
            providers: [
                { provide: KVStore, useValue: new InMemoryKVStore({ app_interface_language: 'en' }) },
                {
                    provide: BookRepository,
                    useValue: { list: async () => [...books.values()], save: async (b: Book) => { books.set(b.id, b); } },
                },
                { provide: CollectionService, useValue: { exists: async (id: string) => id !== 'gone-folder' } },
            ],
        });
        service = TestBed.inject(BookBackupService);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    describe('keep', () => {
        it('keeps a Book as the version a sync replaces now, on the side it came from', async () => {
            const replaced = book({ messages: [{ id: 'm1', role: 'model', content: 's' }] });

            await service.keep(replaced, 'remote');

            expect([...rows()]).toEqual([[`b1|${NOW}`, { bookId: 'b1', name: 'Act 1', replacedAt: NOW, side: 'remote', book: replaced }]]);
        });

        it('keeps the 3 newest versions of each Book, dropping the older ones', async () => {
            for (const age of [30, 20, 10]) seed('b1', NOW - age);
            seed('b2', NOW - 40);

            await service.keep(book({ lastActiveAt: 3 }), 'local');

            expect(keys()).toEqual([`b1|${NOW - 10}`, `b1|${NOW - 20}`, `b1|${NOW}`, `b2|${NOW - 40}`].sort());
        });

        it('keeps a version though three others carry later times, also through a later clean-up', async () => {
            for (const later of [10, 20, 30]) seed('b1', NOW + later);

            await service.keep(book({ lastActiveAt: 3 }), 'local');
            await service.prune();

            expect([...rows().values()]).toMatchObject([{ replacedAt: NOW + 20 }, { replacedAt: NOW + 30 }, { book: { lastActiveAt: 3 } }]);
        });

        it('keeps a version, resolving, when dropping the older ones fails', async () => {
            vi.spyOn(TestBed.inject(BookBackupRepository), 'keys').mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('idb down'));
            const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

            await expect(service.keep(book(), 'local')).resolves.toBeUndefined();

            expect(keys()).toEqual([`b1|${NOW}`]);
            expect(error).toHaveBeenCalledOnce();
        });
    });

    it('keeps a version kept already as of now, in the one place, whichever side it came from', async () => {
        seed('b1', NOW - 20, { lastActiveAt: 7 }, 'remote');
        seed('b2', NOW - 10, { lastActiveAt: 8 });

        for (let i = 0; i < 2; i++) await service.keep(book({ lastActiveAt: 7 }), 'local');
        expect(keys()).toEqual([`b1|${NOW + 1}`, `b2|${NOW - 10}`]);

        vi.mocked(Date.now).mockReturnValue(NOW + 2);
        await service.keep(book({ lastActiveAt: 8 }), 'local');
        expect(keys()).toEqual([`b1|${NOW + 1}`, `b1|${NOW + 2}`, `b2|${NOW - 10}`]);
    });

    it('drops a version of the same time kept before only when the new one has all of it', async () => {
        const saying = (...texts: string[]) => book({ lastActiveAt: 7, messages: texts.map(text => ({ id: text, role: 'model' as const, content: text })) });
        for (const texts of [['a'], ['a', 'b'], ['a'], ['a']]) await service.keep(saying(...texts), 'local');

        expect([...rows().values()]).toMatchObject([{ book: { messages: [{ id: 'a' }, { id: 'b' }] } }, { book: { messages: [{ id: 'a' }] } }]);
    });

    it('keeps two versions of one Book in the same millisecond', async () => {
        await service.keep(book({ lastActiveAt: 7 }), 'local');
        await service.keep(book({ lastActiveAt: 8 }), 'remote');

        expect([...rows().values()]).toMatchObject([{ side: 'local', book: { lastActiveAt: 7 } }, { side: 'remote', book: { lastActiveAt: 8 } }]);
    });

    describe('prune', () => {
        it('drops every version older than 14 days', async () => {
            seed('b1', NOW - 14 * DAY_MS - 1);
            seed('b1', NOW - 14 * DAY_MS);
            seed('b2', NOW - 15 * DAY_MS);

            await service.prune();

            expect(keys()).toEqual([`b1|${NOW - 14 * DAY_MS}`]);
        });

        it('leaves a key of another shape alone', async () => {
            seed('b1', NOW);
            rows().set('stray', {});

            await service.prune();

            expect(keys()).toEqual([`b1|${NOW}`, 'stray']);
        });
    });

    it('lists every kept version newest first, without its Book', async () => {
        seed('b1', NOW - 2);
        seed('b2', NOW - 1, {}, 'remote');
        seed('b1', NOW - 3);

        await expect(service.list()).resolves.toEqual([
            { key: `b2|${NOW - 1}`, name: 'Name of b2', replacedAt: NOW - 1, side: 'remote' },
            { key: `b1|${NOW - 2}`, name: 'Name of b1', replacedAt: NOW - 2, side: 'local' },
            { key: `b1|${NOW - 3}`, name: 'Name of b1', replacedAt: NOW - 3, side: 'local' },
        ]);
    });

    it('lists no version older than 14 days, without a sync having dropped it', async () => {
        seed('b1', NOW - 14 * DAY_MS - 1);
        seed('b2', NOW - 1);

        const listed = await service.list();

        expect(listed.map(entry => entry.key)).toEqual([`b2|${NOW - 1}`]);
        expect(keys()).toEqual([`b2|${NOW - 1}`]);
    });

    it('removes one kept version', async () => {
        seed('b1', NOW - 2);
        seed('b1', NOW - 1);

        await service.remove(`b1|${NOW - 2}`);

        expect(keys()).toEqual([`b1|${NOW - 1}`]);
    });

    describe('restoreAsNew', () => {
        it('saves the version as a new Book with a name of its own in its folder, leaving the Book and the kept version', async () => {
            const kept = book({ messages: [{ id: 'm1', role: 'model', content: 's' }], lastActiveAt: 50 });
            seed('b1', NOW - 5, kept);
            books.set('b1', book({ lastActiveAt: 60 }));
            books.set('taken', book({ id: 'taken', name: 'Act 1 (restored)' }));

            const restored = await service.restoreAsNew(`b1|${NOW - 5}`);

            expect(['b1', 'taken']).not.toContain(restored!.id);
            expect(restored).toEqual({ ...kept, id: restored!.id, name: 'Act 1 (restored)-1', createdAt: NOW, lastActiveAt: NOW });
            expect(books.get(restored!.id)).toEqual(restored);
            expect(books.get('b1')).toEqual(book({ lastActiveAt: 60 }));
            expect(keys()).toEqual([`b1|${NOW - 5}`]);
        });

        it('names no server cache, the rest of the stats as kept', async () => {
            const stats = { ...book().stats, estimatedCost: 3, kbCacheName: 'cache', kbCacheExpireTime: 5, kbCacheTokens: 10, kbCacheHash: 'hash' };
            seed('b1', NOW - 1, { stats });

            const restored = await service.restoreAsNew(`b1|${NOW - 1}`);

            expect(restored!.stats).toEqual({ ...stats, kbCacheName: null, kbCacheExpireTime: null, kbCacheTokens: 0, kbCacheHash: null });
        });

        it('saves it in the root folder, with a name free there, when its folder is gone', async () => {
            seed('b9', NOW - 1, { name: 'Lost', collectionId: 'gone-folder' });
            books.set('other', book({ id: 'other', name: 'Lost (restored)', collectionId: ROOT_COLLECTION_ID }));

            const restored = await service.restoreAsNew(`b9|${NOW - 1}`);

            expect(restored).toMatchObject({ name: 'Lost (restored)-1', collectionId: ROOT_COLLECTION_ID });
        });

        it('resolves null, saving nothing, for a version no longer kept', async () => {
            await expect(service.restoreAsNew('b1|1')).resolves.toBeNull();

            expect(books.size).toBe(0);
        });
    });

    describe('its database', () => {
        it('opens on the first call, not before, and holds no connection afterwards', async () => {
            expect(origin.opened).toEqual([]);

            await service.remove('b1|1');

            expect(origin.opened).toEqual([[DB, 1]]);
            expect(origin.connections).toBe(0);
        });

        it('leaves TextRPG_DB at version 9 with what it holds', async () => {
            const stored = new Map<string, unknown>([['b1', book()]]);
            origin.databases.set('TextRPG_DB', { version: 9, stores: new Map([['books_store', stored]]) });

            await service.keep(book({ lastActiveAt: 70 }), 'local');
            const db = await TestBed.inject(IdbBootstrap).db;

            await expect(db.get('books_store', 'b1')).resolves.toEqual(book());
            expect(origin.databases.get('TextRPG_DB')).toEqual({ version: 9, stores: new Map([['books_store', stored]]) });
            expect(new Set(origin.opened.map(([name, version]) => `${name} ${version}`))).toEqual(new Set([`${DB} 1`, 'TextRPG_DB 9']));
        });

        it('fails only the call it does not open for, and serves the next one', async () => {
            origin.failure = new DOMException('full', 'QuotaExceededError');

            await expect(service.keep(book(), 'local')).rejects.toThrow('full');
            await expect(service.list()).rejects.toThrow('full');
            await expect(service.prune()).rejects.toThrow('full');

            origin.failure = null;
            await service.keep(book(), 'local');
            await expect(service.list()).resolves.toHaveLength(1);
        });

        it('rejects a version it cannot store and closes the connection', async () => {
            const broken = book({ files: [{ name: 'f', content: (() => undefined) as unknown as string }] });

            await expect(service.keep(broken, 'local')).rejects.toThrow();

            expect(rows().size).toBe(0);
            expect(origin.connections).toBe(0);
        });
    });
});
