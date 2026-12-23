import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { InMemoryKVStore } from '../../testing/in-memory-kv-store';
import { KVStore } from '../kv/kv-store';
import type { BookMark } from './book-containment';
import { REPLACED_HERE_REMOTE, SyncBaselineStore, type BookBaseline } from './sync-baseline.store';

const KEY = 'sync_baseline_s3:here';

describe('SyncBaselineStore', () => {
    let kv: InMemoryKVStore;
    let store: SyncBaselineStore;
    const stored = () => JSON.parse(kv.get(KEY)!) as unknown;

    beforeEach(() => {
        kv = new InMemoryKVStore();
        TestBed.configureTestingModule({ providers: [{ provide: KVStore, useValue: kv }] });
        store = TestBed.inject(SyncBaselineStore);
    });

    afterEach(() => vi.restoreAllMocks());

    it('stores each change at once, under a key of the source and the location', () => {
        const s3 = store.open('s3', 'here');
        s3.set('b1', { local: 1, remote: 2 });
        store.open('file', 'here').set('b1', { local: 3, remote: 4 });

        expect(stored()).toEqual({ location: 'here', books: { b1: { local: 1, remote: 2 } } });
        expect(store.open('s3', 'here').get('b1')).toEqual({ local: 1, remote: 2 });

        s3.set('b2', { local: 5, remote: 5 });
        s3.retainOnly(new Set(['b2']));
        expect(stored()).toEqual({ location: 'here', books: { b2: { local: 5, remote: 5 } } });
        expect(s3.get('b1')).toBeUndefined();
    });

    it('writes nothing for a baseline that did not change', () => {
        const s3 = store.open('s3', 'here');
        s3.set('b1', { local: 1, remote: 2 });
        const set = vi.spyOn(kv, 'set');

        s3.set('b1', { local: 1, remote: 2 });
        s3.retainOnly(new Set(['b1', 'b2']));

        expect(set).not.toHaveBeenCalled();
    });

    describe('what a Book was when it matched', () => {
        const matched: BookMark = { name: 'Act 1', collectionId: 'root', content: '123', parts: 2 };
        const at = (mark?: Partial<BookMark>): BookBaseline => ({ local: 10, remote: 20, ...(mark && { matched: { ...matched, ...mark } }) });

        it('is stored and read with the times', () => {
            store.open('s3', 'here').set('b1', at({}));

            expect(stored()).toEqual({ location: 'here', books: { b1: at({}) } });
            expect(store.open('s3', 'here').get('b1')).toEqual(at({}));
        });

        it.each<[string, BookBaseline, BookBaseline]>([
            ['is added to a baseline without it', at(), at({})],
            ['goes when the version now matched, of the same times, has none', at({}), at()],
            ['is not written again', at({}), at({})],
            ['is replaced by another one', at({}), at({ content: '456', parts: 3 })],
            ['is replaced by another name', at({}), at({ name: 'Act 2' })],
            ['is replaced by another folder', at({}), at({ collectionId: 'c1' })],
            ['goes with the version it was of', at({}), { local: 11, remote: 20 }],
        ])('%s', (_what, held, next) => {
            store.open('s3', 'here').set('b1', held);
            const write = vi.spyOn(kv, 'set');

            store.open('s3', 'here').set('b1', next);

            expect(store.open('s3', 'here').get('b1')).toEqual(next);
            expect(write).toHaveBeenCalledTimes(JSON.stringify(next) === JSON.stringify(held) ? 0 : 1);
        });

        it.each<[string, unknown]>([
            ['a part of it missing', { name: 'Act 1', collectionId: 'root', content: '123' }], ['a part of another type', { ...matched, content: 123 }], ['no object', 'Act 1'], ['null', null],
        ])('is read as not known with %s, the times staying', (_what, mark) => {
            kv.set(KEY, JSON.stringify({ books: { b1: { local: 10, remote: 20, matched: mark } } }));

            expect(store.open('s3', 'here').get('b1')).toEqual({ local: 10, remote: 20 });
        });
    });

    it('holds those of each location apart, a cloud without an id being one of its own', () => {
        const locations = ['here', 'there', null];
        locations.forEach((location, i) => store.open('s3', location).set('b1', { local: i, remote: i }));
        store.open('s3', 'there').retainOnly(new Set());

        expect(locations.map(location => store.open('s3', location).get('b1')?.local)).toEqual([0, undefined, 2]);
        expect(kv.keys().sort()).toEqual(['sync_baseline_s3', 'sync_baseline_s3:here', 'sync_baseline_s3:there']);
    });

    it('has a version put in place by force end the match at every other location, of any source, that knows the Book', () => {
        const matched: BookMark = { name: 'Act 1', collectionId: 'root', content: '123', parts: 2 };
        const others = [['s3', 'there'], ['s3', null], ['file', 'here']] as const;
        for (const [source, location] of others) store.open(source, location).set('b1', { local: 5, remote: 6, matched });
        store.open('s3', 'there').set('b2', { local: 7, remote: 8 });
        kv.set('sync_baseline_gdrive', JSON.stringify({ books: { b1: { local: 5, remote: 6, matched } } }));

        store.open('s3', 'here').setReplaced('b1', { local: 10, remote: 20 });

        expect(store.open('s3', 'here').get('b1')).toEqual({ local: 10, remote: 20 });
        const ended = { local: 5, remote: REPLACED_HERE_REMOTE, matched };
        for (const [source, location] of others) expect(store.open(source, location).get('b1')).toEqual(ended);
        expect(store.open('s3', 'there').get('b2')).toEqual({ local: 7, remote: 8 });
        // Still told as those of a build without locations: the first location opened takes them over.
        expect(store.open('gdrive', 'here').get('b1')).toEqual(ended);
    });

    describe('those a build without locations stored', () => {
        const earlier = JSON.stringify({ books: { b1: { local: 1, remote: 2 } } });

        beforeEach(() => kv.set('sync_baseline_s3', earlier));

        it('go to the first location with an id that is opened, and to no other one', () => {
            expect(store.open('s3', 'here').get('b1')).toEqual({ local: 1, remote: 2 });

            expect(kv.keys()).toEqual([KEY]);
            expect([store.open('s3', 'there').get('b1'), store.open('s3', null).get('b1')]).toEqual([undefined, undefined]);
            expect(store.open('s3', 'here').get('b1')).toEqual({ local: 1, remote: 2 });
        });

        it('are those of a cloud without an id as well, which has them for its own from its first change on', () => {
            const none = store.open('s3', null);
            expect(none.get('b1')).toEqual({ local: 1, remote: 2 });
            none.set('b2', { local: 3, remote: 3 });

            expect(store.open('s3', 'here').get('b1')).toBeUndefined();
            expect(store.open('s3', null).get('b1')).toEqual({ local: 1, remote: 2 });
        });

        it.each(['here', 'there', null])('go once a location with an id has its own, whichever is opened next: %s', next => {
            store.open('s3', 'here').set('b1', { local: 5, remote: 5 });
            kv.set('sync_baseline_s3', earlier);

            expect(store.open('s3', next).get('b1')).toEqual(next === 'here' ? { local: 5, remote: 5 } : undefined);
            expect(kv.keys()).toEqual([KEY]);
        });

        it('go to a location though one of another source has its own', () => {
            kv.set('sync_baseline_file:here', JSON.stringify({ location: 'here', books: {} }));

            expect(store.open('s3', 'here').get('b1')).toEqual({ local: 1, remote: 2 });
        });

        it('stay where they are when the storage refuses the move', () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            vi.spyOn(kv, 'set').mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError'); });

            expect(store.open('s3', 'here').get('b1')).toBeUndefined();

            expect(error).toHaveBeenCalledOnce();
            expect(store.open('s3', 'here').get('b1')).toEqual({ local: 1, remote: 2 });
        });

        it('go at the next opening when the location has stored its own since the storage refused the move', () => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            vi.spyOn(kv, 'set').mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError'); });
            store.open('s3', 'here').set('b2', { local: 3, remote: 3 });

            const next = store.open('s3', 'here');

            expect([next.get('b1'), next.get('b2')]).toEqual([undefined, { local: 3, remote: 3 }]);
            expect(kv.keys()).toEqual([KEY]);
            expect(store.open('s3', 'there').get('b1')).toBeUndefined();
        });

        it.each(['', '{"books":', 'null'])('go nowhere when they are %s', value => {
            kv.set('sync_baseline_s3', value);

            store.open('s3', 'here');

            expect(kv.keys()).toEqual(['sync_baseline_s3']);
        });
    });

    it('leaves what the sync of another tab stored meanwhile', () => {
        const here = store.open('s3', 'here');
        store.open('s3', 'here').set('theirs', { local: 1, remote: 1 });
        here.set('mine', { local: 2, remote: 2 });
        here.retainOnly(new Set(['mine']));

        expect(stored()).toEqual({ location: 'here', books: { theirs: { local: 1, remote: 1 }, mine: { local: 2, remote: 2 } } });
    });

    it.each(['', '{"books":', 'null', '[]', '{"books":null}', '{"books":7}'])('holds none from the value %s', value => {
        kv.set(KEY, value);

        expect(store.open('s3', 'here').get('b1')).toBeUndefined();
    });

    it('takes an entry without two numbers for none and keeps the others', () => {
        kv.set(KEY, JSON.stringify({ books: { a: null, b: { local: 1 }, c: { local: '1', remote: 2 }, d: { local: null, remote: 2 }, ok: { local: 1, remote: 2 } } }));
        const s3 = store.open('s3', 'here');

        expect(['a', 'b', 'c', 'd', 'ok'].map(id => s3.get(id))).toEqual([undefined, undefined, undefined, undefined, { local: 1, remote: 2 }]);
    });

    it('goes on for the running sync when storing fails', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(kv, 'set').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
        const s3 = store.open('s3', 'here');

        s3.set('b1', { local: 1, remote: 2 });

        expect(s3.get('b1')).toEqual({ local: 1, remote: 2 });
        expect(error).toHaveBeenCalledOnce();
    });
});
