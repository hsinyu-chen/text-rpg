import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { LOCALES } from '../constants/locales';
import { ROOT_COLLECTION_ID, type Book, type ChatMessage } from '../models/types';
import { CostService } from './cost.service';
import { GameStateService } from './game-state.service';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { SessionBookWriter } from './session-book-writer.service';
import { BookRepository, type BookUpdate } from './storage/book.repository';

const ZH_BASIC = LOCALES['Traditional Chinese'].coreFilenames.BASIC_SETTINGS;

function model(id: string): ChatMessage {
    return { id, role: 'model', content: `s-${id}` };
}

function book(overrides: Partial<Book> = {}): Book {
    return {
        id: 'b1',
        name: 'Act 2',
        collectionId: 'c1',
        createdAt: 3,
        lastActiveAt: 10,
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

describe('SessionBookWriter', () => {
    const state = {
        messages: signal<ChatMessage[]>([]),
        loadedFiles: signal(new Map<string, string>()),
        fileTokenCounts: signal(new Map<string, number>()),
        kbCacheName: signal<string | null>(null),
        kbCacheExpireTime: signal<number | null>(null),
        kbCacheTokens: signal(0),
        estimatedKbTokens: signal(0),
        kbCacheHash: signal<string | null>(null),
        tokenUsage: signal({ freshInput: 0, cached: 0, output: 0, total: 0 }),
        historyStorageUsageAccumulated: signal(0),
        sunkUsageHistory: signal<unknown[]>([]),
        storageUsageAccumulated: signal(0),
    };
    /** `books_store` as the transaction sees it. */
    let stored: Map<string, Book>;
    /** Runs inside `update` before the read: another tab's or the sync's write landing first. */
    let landsFirst: (() => void) | null;
    const books = {
        update: vi.fn(async (id: string, next: (b: Book | undefined) => Book | null): Promise<BookUpdate> => {
            landsFirst?.();
            const current = stored.get(id);
            const written = next(current);
            if (written === null) return { written: null, stored: current };
            stored.set(id, written);
            return { written };
        }),
    };
    let writer: SessionBookWriter;

    beforeEach(() => {
        vi.clearAllMocks();
        stored = new Map();
        landsFirst = null;
        state.messages.set([]);
        state.loadedFiles.set(new Map());
        state.fileTokenCounts.set(new Map());
        TestBed.configureTestingModule({
            providers: [
                { provide: GameStateService, useValue: state },
                { provide: BookRepository, useValue: books },
                { provide: LLMProviderRegistryService, useValue: { getActiveModelId: () => 'm', getActiveModels: () => [] } },
                { provide: CostService, useValue: {} },
            ],
        });
        writer = TestBed.inject(SessionBookWriter);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('over the stored Book that is its basis', () => {
        beforeEach(() => {
            stored.set('b1', book({ messages: [model('m1')], files: [{ name: ZH_BASIC, content: '舊' }] }));
            state.messages.set([model('m1'), model('m2')]);
            state.loadedFiles.set(new Map([[ZH_BASIC, '世界']]));
            state.fileTokenCounts.set(new Map([[ZH_BASIC, 4]]));
        });

        it('writes the session, keeping the stored name, folder, creation time and, without bumpTimestamp, lastActiveAt', async () => {
            const result = await writer.write('b1', 10, { bumpTimestamp: false, onStale: 'copy' });

            expect(result).toEqual({ kind: 'written', lastActiveAt: 10 });
            const written = stored.get('b1')!;
            expect(written).toMatchObject({ id: 'b1', name: 'Act 2', collectionId: 'c1', createdAt: 3, lastActiveAt: 10, preview: 's-m2' });
            expect(written.messages.map(m => m.id)).toEqual(['m1', 'm2']);
            expect(written.files).toEqual([{ name: ZH_BASIC, content: '世界', tokens: 4 }]);
        });

        it('stamps the write now with bumpTimestamp', async () => {
            vi.spyOn(Date, 'now').mockReturnValue(500);

            const result = await writer.write('b1', 10, { bumpTimestamp: true, onStale: 'copyIfOwn' });

            expect(result).toEqual({ kind: 'written', lastActiveAt: 500 });
            expect(stored.get('b1')).toMatchObject({ createdAt: 3, lastActiveAt: 500 });
        });
    });

    it('does not write over a version another write stored between the session\'s read and this write', async () => {
        stored.set('b1', book({ messages: [model('m1')] }));
        const other = book({ lastActiveAt: 20, messages: [model('m1'), model('m2')] });
        landsFirst = () => stored.set('b1', other);
        state.messages.set([model('m1')]);

        const result = await writer.write('b1', 10, { bumpTimestamp: false, onStale: 'copyIfOwn' });

        expect(result).toEqual({ kind: 'left' });
        expect(stored.get('b1')).toBe(other);
    });

    describe('over a stored Book that is not its basis', () => {
        it('leaves it alone when the session holds no message it lacks, for a save that keeps only the session\'s own', async () => {
            const newer = book({ lastActiveAt: 20, messages: [model('m1'), model('m2'), model('m3')] });
            stored.set('b1', newer);
            state.messages.set([model('m1'), model('m2')]);

            const result = await writer.write('b1', 10, { bumpTimestamp: false, onStale: 'copyIfOwn' });

            expect(result).toEqual({ kind: 'left' });
            expect(stored.get('b1')).toBe(newer);
        });

        it('hands the session back as a conflict when it holds a message the stored Book lacks', async () => {
            const newer = book({ lastActiveAt: 20, messages: [model('m1'), model('other')] });
            stored.set('b1', newer);
            state.messages.set([model('m1'), model('m2')]);

            const result = await writer.write('b1', 10, { bumpTimestamp: false, onStale: 'copyIfOwn' });

            expect(result).toMatchObject({ kind: 'conflict', stored: newer, book: { id: 'b1', name: 'Act 2', collectionId: 'c1' } });
            expect(result.kind === 'conflict' && result.book.messages.map(m => m.id)).toEqual(['m1', 'm2']);
            expect(stored.get('b1')).toBe(newer);
        });

        it('hands a content save back as a conflict when only the files differ', async () => {
            const newer = book({ lastActiveAt: 20, messages: [model('m1')], files: [{ name: ZH_BASIC, content: '舊' }] });
            stored.set('b1', newer);
            state.messages.set([model('m1')]);
            state.loadedFiles.set(new Map([[ZH_BASIC, '新']]));

            const result = await writer.write('b1', 10, { bumpTimestamp: true, onStale: 'copy' });

            expect(result).toMatchObject({ kind: 'conflict', stored: newer });
            expect(result.kind === 'conflict' && result.book.files).toEqual([{ name: ZH_BASIC, content: '新', tokens: undefined }]);
            expect(stored.get('b1')).toBe(newer);
        });
    });

    describe('when the Book is not stored', () => {
        it.each<[string, ChatMessage[], string]>([
            ['with messages', [model('m1')], 'Untitled Session'],
            ['without messages', [], 'Empty Session'],
        ])('hands a content save back as a conflict %s, named by the rule for an unnamed Book, in the root folder', async (_case, messages, name) => {
            state.messages.set(messages);

            const result = await writer.write('b1', 10, { bumpTimestamp: true, onStale: 'copy' });

            expect(result).toMatchObject({ kind: 'conflict', stored: undefined, book: { id: 'b1', name, collectionId: ROOT_COLLECTION_ID } });
            expect(stored.has('b1')).toBe(false);
        });

        it('leaves it unstored for a save that keeps only the session\'s own, messages or not', async () => {
            state.messages.set([model('m1')]);

            const result = await writer.write('b1', 10, { bumpTimestamp: false, onStale: 'copyIfOwn' });

            expect(result).toEqual({ kind: 'left' });
            expect(stored.has('b1')).toBe(false);
        });
    });
});
