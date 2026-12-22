import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { Book } from '../../models/types';
import { BookRepository } from './book.repository';
import { IdbBootstrap } from './idb-bootstrap.service';

const STORED: Book = {
    id: 'b1',
    name: 'Demo World',
    collectionId: 'root',
    createdAt: 1,
    lastActiveAt: 9,
    preview: 'preview',
    messages: [{ id: 'b1-0', role: 'model', content: 's' }],
    files: [{ name: 'file.md', content: 'content' }],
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
};

interface Request {
    readonly store: string;
    readonly op: 'get' | 'put' | 'delete';
    readonly arg: unknown;
}

/** One Map store; a transaction applies its writes once it is done, and nothing when aborted. */
class FakeDb {
    readonly books = new Map<string, unknown>();
    readonly transactions: FakeTx[] = [];

    transaction(names: string | readonly string[], mode: IDBTransactionMode = 'readonly'): FakeTx {
        const tx = new FakeTx(this, typeof names === 'string' ? [names] : [...names], mode);
        this.transactions.push(tx);
        return tx;
    }
}

class FakeTx {
    readonly requests: Request[] = [];
    readonly done: Promise<void>;
    aborted = false;
    private readonly writes: (() => void)[] = [];

    constructor(private readonly db: FakeDb, readonly names: readonly string[], readonly mode: IDBTransactionMode) {
        this.done = new Promise<void>((resolve, reject) => setTimeout(() => {
            if (this.aborted) {
                reject(new Error('AbortError'));
                return;
            }
            for (const write of this.writes) write();
            resolve();
        }));
    }

    objectStore(name: string) {
        if (!this.names.includes(name)) throw new Error(`'${name}' is not in the transaction.`);
        const request = <T>(op: Request['op'], arg: unknown, value: () => T): Promise<T> => {
            this.requests.push({ store: name, op, arg });
            return Promise.resolve(value());
        };
        return {
            get: (key: string) => request('get', key, () => this.db.books.get(key)),
            put: (value: unknown, key: string) => {
                if (this.mode === 'readonly') throw new Error('ReadOnlyError');
                this.writes.push(() => this.db.books.set(key, value));
                return request('put', { key, value }, () => key);
            },
            delete: (key: string) => {
                this.writes.push(() => this.db.books.delete(key));
                return request('delete', key, () => undefined);
            },
        };
    }

    abort(): void {
        this.aborted = true;
    }
}

describe('BookRepository.update', () => {
    let db: FakeDb;
    let repo: BookRepository;

    beforeEach(() => {
        db = new FakeDb();
        TestBed.configureTestingModule({ providers: [{ provide: IdbBootstrap, useValue: { db: Promise.resolve(db) } }] });
        repo = TestBed.inject(BookRepository);
    });

    it('reads and writes in one read-write transaction over books_store only', async () => {
        db.books.set('b1', STORED);

        await repo.update('b1', stored => ({ ...stored!, name: 'Renamed' }));

        expect(db.transactions).toHaveLength(1);
        const [tx] = db.transactions;
        expect(tx.mode).toBe('readwrite');
        expect(tx.names).toEqual(['books_store']);
        expect(tx.requests.map(r => [r.store, r.op])).toEqual([['books_store', 'get'], ['books_store', 'put']]);
        expect(tx.requests[0].arg).toBe('b1');
    });

    it('writes the cleaned Book next returns under the id and resolves it as written', async () => {
        db.books.set('b1', STORED);
        const next = vi.fn((stored: Book | undefined) => ({ ...stored!, name: 'Renamed', prompts: ['retired'] }) as Book);

        const result = await repo.update('b1', next);

        expect(next).toHaveBeenCalledWith(STORED);
        const written = { ...STORED, name: 'Renamed' };
        expect(result).toEqual({ written });
        expect(db.books.get('b1')).toEqual(written);
        expect(db.books.get('b1')).not.toHaveProperty('prompts');
    });

    it('writes nothing and resolves the stored Book when next returns null', async () => {
        db.books.set('b1', STORED);

        const result = await repo.update('b1', () => null);

        expect(result).toEqual({ written: null, stored: STORED });
        expect(db.transactions[0].requests.map(r => r.op)).toEqual(['get']);
        expect(db.books.get('b1')).toBe(STORED);
    });

    it('hands next undefined for a Book that is not stored', async () => {
        const next = vi.fn(() => null);

        await expect(repo.update('gone', next)).resolves.toEqual({ written: null, stored: undefined });
        expect(next).toHaveBeenCalledWith(undefined);
    });

    it('aborts, writing nothing, and rejects with the error next throws', async () => {
        db.books.set('b1', STORED);
        const failure = new Error('bad book');

        await expect(repo.update('b1', () => {
            throw failure;
        })).rejects.toBe(failure);

        expect(db.transactions[0].aborted).toBe(true);
        expect(db.transactions[0].requests.map(r => r.op)).toEqual(['get']);
        expect(db.books.get('b1')).toBe(STORED);
    });
});

describe('BookRepository.replaceKeepingCopy', () => {
    const incoming = { ...STORED, name: 'From the cloud', lastActiveAt: 12, prompts: ['retired'] } as Book;
    const copyOf = (read: Book): Book => ({ ...read, id: 'copy', name: 'Demo World (copy)' });
    let db: FakeDb;
    let repo: BookRepository;

    beforeEach(() => {
        db = new FakeDb();
        TestBed.configureTestingModule({ providers: [{ provide: IdbBootstrap, useValue: { db: Promise.resolve(db) } }] });
        repo = TestBed.inject(BookRepository);
    });

    it.each<[string, Book | null, Book | undefined, string]>([
        ['puts the cleaned incoming Book under the id', incoming, { ...STORED, name: 'From the cloud', lastActiveAt: 12 }, 'put'],
        ['leaves nothing under the id for a Book deleted elsewhere', null, undefined, 'delete'],
    ])('stores the copy of the Book it read and %s, in one transaction', async (_what, replacement, under, op) => {
        db.books.set('b1', STORED);

        const copy = await repo.replaceKeepingCopy('b1', 9, replacement, copyOf);

        expect(copy).toEqual({ ...STORED, id: 'copy', name: 'Demo World (copy)' });
        expect(db.books.get('copy')).toEqual(copy);
        expect(db.books.get('b1')).toEqual(under);
        expect(db.transactions).toHaveLength(1);
        expect(db.transactions[0].mode).toBe('readwrite');
        expect(db.transactions[0].requests.map(r => r.op)).toEqual(['get', 'put', op]);
    });

    it.each([['at another version', 'b1', 8], ['gone', 'gone', 9]])('writes nothing and resolves null when the stored Book is %s', async (_case, id, expected) => {
        db.books.set('b1', STORED);

        await expect(repo.replaceKeepingCopy(id, expected, incoming, copyOf)).resolves.toBeNull();

        expect(db.transactions[0].requests.map(r => r.op)).toEqual(['get']);
        expect([...db.books]).toEqual([['b1', STORED]]);
    });
});
