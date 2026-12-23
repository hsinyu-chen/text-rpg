import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncWorld, type FakeBlobStore, type SyncDevice } from '../../testing/sync-devices';
import { BookRepository } from '../storage/book.repository';
import { AutoSyncNoticeService, type AutoSyncNotice } from './auto-sync-notice.service';
import { AutoSyncScheduler } from './auto-sync-scheduler.service';
import { LOCATION_KEY } from './layout/sync-paths';

const BOOKS = /^books\//;
const COLLECTIONS = /^collections\//;
const TOMBSTONES_OF_BOOKS = /^tombstones\/books\//;

/** The automatic syncs of the device A, over the real sync service and reconciler; the cloud refuses what `refused` matches. */
describe('AutoSyncNoticeService', () => {
    let world: SyncWorld;
    let a: SyncDevice;
    let b: SyncDevice;
    let refused: { write?: RegExp; read?: RegExp; list?: RegExp };

    beforeEach(async () => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        world = new SyncWorld();
        [a, b] = ['A', 'B'].map(name => world.device(name));
        await a.create('X', ['first']);
        for (const device of [a, b]) await device.runSync();
        world.tick();

        refused = {};
        refusing(world.cloud);
    });

    /** Has `cloud` refuse what `refused` matches at the time. */
    function refusing(cloud: FakeBlobStore): void {
        const answer = (request: keyof typeof refused, path: string) => { if (refused[request]?.test(path)) throw new Error(`${request} refused`); };
        const [write, read, list] = [cloud.write.bind(cloud), cloud.read.bind(cloud), cloud.list.bind(cloud)];
        vi.spyOn(cloud, 'write').mockImplementation(async (path, text, meta) => { answer('write', path); return write(path, text, meta); });
        vi.spyOn(cloud, 'read').mockImplementation(async path => { answer('read', path); return read(path); });
        vi.spyOn(cloud, 'list').mockImplementation(async prefix => { answer('list', prefix); return list(prefix); });
    }

    /** Has A sync with another location of the same kind of source from now on. */
    function moveElsewhere(): void {
        a.cloud = world.addCloud();
        refusing(a.cloud);
    }

    afterEach(() => vi.restoreAllMocks());

    /** What `run`, an automatic sync by default, put out for a notice, or `null`. */
    async function noticeOf(run: () => Promise<unknown> = () => a.act(() => a.sync.bootSync())): Promise<AutoSyncNotice | null> {
        const { notice } = a.app.get(AutoSyncNoticeService);
        const before = notice();
        await run();
        // The names are looked up after the sync has ended.
        await new Promise<void>(resolve => setTimeout(resolve));
        world.tick();
        return notice() === before ? null : notice();
    }

    const namesOf = async (run?: () => Promise<unknown>) => (await noticeOf(run))?.names ?? null;

    /** The names told of after each of the automatic syncs in which the cloud refuses these. */
    async function namesAfter(...syncs: (typeof refused)[]): Promise<(readonly string[] | null)[]> {
        const told = [];
        for (const sync of syncs) {
            refused = sync;
            told.push(await namesOf());
        }
        return told;
    }

    it('tells of a Book that failed in two syncs in a row, once', async () => {
        await a.rename('X', 'Act 1');
        await a.play('X', 'a2');
        refused = { write: BOOKS };

        expect(await noticeOf()).toBeNull();
        expect(await noticeOf()).toEqual({
            conflicts: [], errors: [{ resource: 'book', id: 'X', op: 'upload', message: 'write refused' }], names: ['Act 1'],
        });
        expect(await noticeOf()).toBeNull();
    });

    it('tells of it again when it fails twice in a row after a sync that went through without it', async () => {
        await a.play('X', 'a2');
        expect(await namesAfter({ write: BOOKS }, { write: BOOKS }, {})).toEqual([null, ['X'], null]);

        await a.play('X', 'a3');
        expect(await namesAfter({ write: BOOKS }, { write: BOOKS })).toEqual([null, ['X']]);
    });

    it('says nothing of a Book whose two failures have a sync without one between them', async () => {
        await a.play('X', 'a2');
        expect(await namesAfter({ write: BOOKS }, {})).toEqual([null, null]);

        await a.play('X', 'a3');
        expect(await namesAfter({ write: BOOKS })).toEqual([null]);
    });

    it('counts on when the Book fails in another operation', async () => {
        await a.play('X', 'a2');
        expect(await namesAfter({ write: BOOKS })).toEqual([null]);

        refused = {};
        await b.play('X', 'b2');
        await b.runSync();
        refused = { read: BOOKS };

        expect(await noticeOf()).toMatchObject({ errors: [{ id: 'X', op: 'download' }], names: ['X'] });
    });

    it('leaves the count of a Book as it is over a sync that could not list the deletions of Books', async () => {
        await a.play('X', 'a2');

        expect(await namesAfter(
            { write: BOOKS }, { list: TOMBSTONES_OF_BOOKS }, { write: BOOKS }, { list: TOMBSTONES_OF_BOOKS }, { write: BOOKS },
        )).toEqual([null, null, ['X'], null, null]);
    });

    it('starts the count of a Collection anew over a sync that could not list the deletions of Books only', async () => {
        await a.nameCollection('f', 'Folder');
        expect(await namesAfter({ write: COLLECTIONS }, { list: TOMBSTONES_OF_BOOKS })).toEqual([null, null]);

        await a.nameCollection('f', 'Folder 2');
        expect(await namesAfter({ write: COLLECTIONS }, { write: COLLECTIONS })).toEqual([null, ['Folder 2']]);
    });

    it('tells once that the deletions of Books could not be listed twice in a row', async () => {
        refused = { list: TOMBSTONES_OF_BOOKS };

        expect(await noticeOf()).toBeNull();
        expect(await noticeOf()).toEqual({ conflicts: [], errors: [{ resource: 'book', id: '', op: 'list', message: 'list refused' }], names: [] });
        expect(await noticeOf()).toBeNull();
    });

    it('starts anew in another direction', async () => {
        await a.play('X', 'a2');
        expect(await namesAfter({ write: BOOKS })).toEqual([null]);

        a.direction = 'push-only';

        expect(await namesAfter({ write: BOOKS }, { write: BOOKS })).toEqual([null, ['X']]);
    });

    it('tells of a Book again that fails twice in a row at another location', async () => {
        await a.play('X', 'a2');
        expect(await namesAfter({ write: BOOKS }, { write: BOOKS })).toEqual([null, ['X']]);

        moveElsewhere();

        expect(await namesAfter({ write: BOOKS }, { write: BOOKS })).toEqual([null, ['X']]);
    });

    it('says nothing of a Book that failed once at each of two locations', async () => {
        await a.play('X', 'a2');
        expect(await namesAfter({ write: BOOKS })).toEqual([null]);

        moveElsewhere();

        expect(await namesAfter({ write: BOOKS })).toEqual([null]);
    });

    it('counts the pull-only syncs with a cloud that has no location id as those of one place', async () => {
        await b.play('X', 'b2');
        await b.runSync();
        world.cloud.files.delete(LOCATION_KEY);
        a.direction = 'pull-only';

        expect(await namesAfter({ read: BOOKS }, { read: BOOKS }, { read: BOOKS })).toEqual([null, ['X'], null]);
    });

    it('leaves the counts as they are over a sync that failed as a whole', async () => {
        await a.play('X', 'a2');
        const recordRun = vi.spyOn(a.app.get(AutoSyncScheduler), 'recordRun');
        const whole = { list: BOOKS };

        expect(await namesAfter({ write: BOOKS }, whole, { write: BOOKS }, whole, { write: BOOKS })).toEqual([null, null, ['X'], null, null]);
        expect(recordRun.mock.calls).toEqual([[false], [false]]);
    });

    it.each<[string, () => Promise<unknown>]>([
        ['a sync by hand', () => a.runSync()],
        ['an automatic sync that a sync by hand joined', () => Promise.all([a.act(() => a.sync.bootSync()), a.runSync()])],
    ])('neither tells of the failures of %s nor counts them', async (_what, run) => {
        await a.play('X', 'a2');
        expect(await namesAfter({ write: BOOKS })).toEqual([null]);

        expect(await namesOf(run)).toBeNull();
        expect(a.errors).toEqual(['upload X: write refused']);

        expect(await namesOf()).toEqual(['X']);
    });

    it('tells of the conflicts and the failures of one sync together', async () => {
        await a.create('Y');
        expect(await namesAfter({ write: /^books\/Y/ })).toEqual([null]);
        await b.play('X', 'b2');
        await b.runSync();
        world.tick();
        await a.play('X', 'a2');

        expect(await noticeOf()).toMatchObject({ conflicts: [{ bookId: 'X', outcome: 'kept' }], errors: [{ id: 'Y' }], names: ['Y'] });
    });

    it('names the first two of more items, a Collection among them', async () => {
        await a.nameCollection('f', 'Folder');
        await a.play('X', 'a2');
        await a.create('Y');
        refused = { write: /^(books|collections)\// };
        await noticeOf();

        const notice = await noticeOf();

        expect(notice?.errors.map(e => e.id)).toEqual(['f', 'X', 'Y']);
        expect(notice?.names).toEqual(['Folder', 'X']);
    });

    it('has no name for a Book that is not on this device, and names the others', async () => {
        await b.create('Z');
        await b.create('W');
        await b.runSync();
        await a.create('Y');
        refused = { read: BOOKS, write: BOOKS };
        await noticeOf();

        const notice = await noticeOf();

        expect(notice?.errors.map(e => e.id).sort()).toEqual(['W', 'Y', 'Z']);
        expect(notice?.names).toEqual(['Y']);
    });

    it('tells of a Book without its name when that cannot be looked up, the sync going through all the same', async () => {
        await a.play('X', 'a2');
        refused = { write: BOOKS };
        await noticeOf();
        vi.spyOn(a.app.get(BookRepository), 'get').mockRejectedValue(new Error('idb down'));
        const recordRun = vi.spyOn(a.app.get(AutoSyncScheduler), 'recordRun');

        expect(await noticeOf()).toMatchObject({ errors: [{ id: 'X' }], names: [] });
        expect(recordRun).not.toHaveBeenCalled();
    });
});
