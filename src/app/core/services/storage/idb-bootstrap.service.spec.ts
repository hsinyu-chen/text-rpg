import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IDBPDatabase } from 'idb';
import { FakeDb } from '@app/core/testing/fake-idb';
import { IdbStore, type TextRPGDB } from './idb-bootstrap.service';

interface Row {
    readonly v: number;
}

describe('IdbStore', () => {
    let db: FakeDb;
    let store: IdbStore<Row>;
    const rows = () => db.stores.get('collections_store')!;

    beforeEach(() => {
        db = new FakeDb(['collections_store']);
        store = new IdbStore<Row>(Promise.resolve(db as unknown as IDBPDatabase<TextRPGDB>), 'collections_store');
        rows().set('k', { v: 1 });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('replaceAll', () => {
        it('clears the store and writes every row in one read-write transaction over its own store', async () => {
            await store.replaceAll(new Map([['a', { v: 2 }], ['b', { v: 3 }]]));

            expect([...rows()]).toEqual([['a', { v: 2 }], ['b', { v: 3 }]]);
            expect(db.transactions).toHaveLength(1);
            expect(db.transactions[0].mode).toBe('readwrite');
            expect(db.transactions[0].names).toEqual(['collections_store']);
            expect(db.transactions[0].requests.map(r => r.op)).toEqual(['clear', 'put', 'put']);
        });

        it('aborts, leaving the store as it was, and rejects with the error a write throws', async () => {
            const failure = new DOMException('not cloneable', 'DataCloneError');
            const transaction = db.transaction.bind(db);
            vi.spyOn(db, 'transaction').mockImplementation((names, mode) => {
                const tx = transaction(names, mode);
                const objectStore = tx.objectStore.bind(tx);
                tx.objectStore = name => ({
                    ...objectStore(name),
                    put: (value: unknown, key: string) => {
                        if (key === 'b') throw failure;
                        return objectStore(name).put(value, key);
                    },
                });
                return tx;
            });

            await expect(store.replaceAll(new Map([['a', { v: 2 }], ['b', { v: 3 }]]))).rejects.toBe(failure);

            expect(db.transactions[0].aborted).toBe(true);
            expect([...rows()]).toEqual([['k', { v: 1 }]]);
        });
    });

    describe('deleteIf', () => {
        it('deletes the row in the transaction it read it in, and resolves it', async () => {
            await expect(store.deleteIf('k', row => row.v === 1)).resolves.toEqual({ v: 1 });

            expect(rows().size).toBe(0);
            expect(db.transactions).toHaveLength(1);
            expect(db.transactions[0].mode).toBe('readwrite');
            expect(db.transactions[0].requests.map(r => r.op)).toEqual(['get', 'delete']);
        });

        it('deletes nothing without a row, or when it does not match', async () => {
            const matches = vi.fn(() => false);

            await expect(store.deleteIf('gone', matches)).resolves.toBeUndefined();
            expect(matches).not.toHaveBeenCalled();
            await expect(store.deleteIf('k', matches)).resolves.toBeUndefined();

            expect([...rows()]).toEqual([['k', { v: 1 }]]);
        });

        it('aborts and rejects with the error matches throws', async () => {
            const failure = new Error('bad row');

            await expect(store.deleteIf('k', () => { throw failure; })).rejects.toBe(failure);

            expect(db.transactions[0].aborted).toBe(true);
            expect(rows().size).toBe(1);
        });
    });
});
