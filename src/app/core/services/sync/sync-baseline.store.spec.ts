import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { InMemoryKVStore } from '../../testing/in-memory-kv-store';
import { KVStore } from '../kv/kv-store';
import { SyncBaselineStore } from './sync-baseline.store';

const KEY = 'sync_baseline_s3';

describe('SyncBaselineStore', () => {
    let kv: InMemoryKVStore;
    let store: SyncBaselineStore;
    const stored = () => JSON.parse(kv.get(KEY)!) as unknown;

    beforeEach(() => {
        kv = new InMemoryKVStore();
        TestBed.configureTestingModule({ providers: [{ provide: KVStore, useValue: kv }] });
        store = TestBed.inject(SyncBaselineStore);
    });

    it('stores each change at once, per source', () => {
        const s3 = store.open('s3');
        s3.set('b1', { local: 1, remote: 2 });
        store.open('file').set('b1', { local: 3, remote: 4 });

        expect(stored()).toEqual({ books: { b1: { local: 1, remote: 2 } } });
        expect(store.open('s3').get('b1')).toEqual({ local: 1, remote: 2 });

        s3.set('b2', { local: 5, remote: 5 });
        s3.retainOnly(new Set(['b2']));
        expect(stored()).toEqual({ books: { b2: { local: 5, remote: 5 } } });
        expect(s3.get('b1')).toBeUndefined();
    });

    it('writes nothing for a baseline that did not change', () => {
        const s3 = store.open('s3');
        s3.set('b1', { local: 1, remote: 2 });
        const set = vi.spyOn(kv, 'set');

        s3.set('b1', { local: 1, remote: 2 });
        s3.retainOnly(new Set(['b1', 'b2']));

        expect(set).not.toHaveBeenCalled();
    });

    it('leaves what the sync of another tab stored meanwhile', () => {
        const here = store.open('s3');
        store.open('s3').set('theirs', { local: 1, remote: 1 });
        here.set('mine', { local: 2, remote: 2 });
        here.retainOnly(new Set(['mine']));

        expect(stored()).toEqual({ books: { theirs: { local: 1, remote: 1 }, mine: { local: 2, remote: 2 } } });
    });

    it.each(['', '{"books":', 'null', '[]', '{"books":null}', '{"books":7}'])('holds none from the value %s', value => {
        kv.set(KEY, value);

        expect(store.open('s3').get('b1')).toBeUndefined();
    });

    it('takes an entry without two numbers for none and keeps the others', () => {
        kv.set(KEY, JSON.stringify({ books: { a: null, b: { local: 1 }, c: { local: '1', remote: 2 }, d: { local: null, remote: 2 }, ok: { local: 1, remote: 2 } } }));
        const s3 = store.open('s3');

        expect(['a', 'b', 'c', 'd', 'ok'].map(id => s3.get(id))).toEqual([undefined, undefined, undefined, undefined, { local: 1, remote: 2 }]);
    });

    it('goes on for the running sync when storing fails', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(kv, 'set').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
        const s3 = store.open('s3');

        s3.set('b1', { local: 1, remote: 2 });

        expect(s3.get('b1')).toEqual({ local: 1, remote: 2 });
        expect(error).toHaveBeenCalledOnce();
    });
});
