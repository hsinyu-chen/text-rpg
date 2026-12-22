import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { ROOT_COLLECTION_ID, type Book } from '../models/types';
import { BookCopyService, withoutServerCache } from './book-copy.service';
import { BookRepository } from './storage/book.repository';

/** A Book naming a server cache, with costs of its own. */
function book(overrides: Partial<Book> = {}): Book {
    return {
        id: 'b1', name: 'Act 1', collectionId: 'c1', createdAt: 1, lastActiveAt: 2, preview: 'p',
        messages: [{ id: 'm1', role: 'model', content: 's' }], files: [{ name: 'f.md', content: 'x' }],
        stats: {
            tokenUsage: { freshInput: 0, cached: 0, output: 0, total: 0 }, estimatedCost: 3, historyStorageUsage: 4, sunkUsageHistory: [],
            kbStorageUsageAcc: 5, kbCacheName: 'cache', kbCacheExpireTime: 7, kbCacheTokens: 8, estimatedKbTokens: 6, kbCacheHash: 'hash',
        },
        ...overrides,
    };
}

describe('BookCopyService', () => {
    let stored: Book[];
    let copies: BookCopyService;

    beforeEach(() => {
        stored = [];
        TestBed.configureTestingModule({ providers: [{ provide: BookRepository, useValue: { list: async () => stored } }] });
        copies = TestBed.inject(BookCopyService);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('uniqueName', () => {
        it('keeps a name no Book of the folder has, whatever other folders hold', async () => {
            stored = [book({ name: 'Act 2', collectionId: 'c2' })];

            await expect(copies.uniqueName('Act 2', 'c1')).resolves.toBe('Act 2');
        });

        it('numbers a name the folder already has, counting a Book without a folder as in the root one', async () => {
            stored = [book({ name: 'Act 2', collectionId: '' }), book({ name: 'Act 2-1', collectionId: ROOT_COLLECTION_ID })];

            await expect(copies.uniqueName('Act 2', ROOT_COLLECTION_ID)).resolves.toBe('Act 2-2');
        });
    });

    it('makes a copy a new Book of that name, created and active now, with the rest as it was, its server cache included', () => {
        vi.spyOn(Date, 'now').mockReturnValue(900);
        const source = book();

        const copy = copies.asCopy(source, 'Act 1 (copy)');

        expect(copy.id).not.toBe(source.id);
        expect(copy).toEqual({ ...source, id: copy.id, name: 'Act 1 (copy)', createdAt: 900, lastActiveAt: 900 });
    });

    it('clears the four fields of the server cache a Book names, keeping the rest of it', () => {
        const source = book();

        expect(withoutServerCache(source)).toEqual({
            ...source,
            stats: { ...source.stats, kbCacheName: null, kbCacheExpireTime: null, kbCacheTokens: 0, kbCacheHash: null },
        });
        expect(source.stats.kbCacheName).toBe('cache');
    });
});
