import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '../../models/types';
import { SyncWorld, textsOf, type FakeBlobStore, type SyncDevice } from '../../testing/sync-devices';
import { BookBackupService } from './book-backup.service';
import { LOCATION_KEY } from './layout/sync-paths';
import type { SyncBackendId, SyncDirection } from './sync.types';

const DIRECTIONS: readonly SyncDirection[] = ['two-way', 'pull-only', 'push-only'];
const STARTED = 'X: first second kb';

const shown = (books: Iterable<Book>) => [...books].map(b => `${b.name}: ${textsOf(b).join(' ')}`).sort();

const idOf = (cloud: FakeBlobStore) => (JSON.parse(cloud.files.get(LOCATION_KEY)!.text) as { id: string }).id;

/** The cloud refuses to write each path `refused` names, as with a key that may not write or without space. */
function refuseWrites(cloud: FakeBlobStore, refused: (path: string) => boolean) {
    const write = cloud.write.bind(cloud);
    return vi.spyOn(cloud, 'write').mockImplementation(async (path, text, meta) => {
        if (refused(path)) throw new Error('AccessDenied');
        await write(path, text, meta);
    });
}

describe('A device that syncs at two places', () => {
    let world: SyncWorld;
    let home: FakeBlobStore;
    let away: FakeBlobStore;
    let d: SyncDevice;
    /** Syncs at home only. */
    let other: SyncDevice;

    /** Resolves the outcomes of the conflicts of one sync there, and the Books on the device and in that cloud after it. */
    async function syncAt(device: SyncDevice, cloud: FakeBlobStore, direction: SyncDirection = 'two-way') {
        device.cloud = cloud;
        world.tick();
        const report = await device.runSync(direction);
        world.tick();
        return { conflicts: report.conflicts.map(c => c.outcome), here: shown(device.books.values()), cloud: shown(cloud.books()) };
    }

    beforeEach(async () => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        world = new SyncWorld();
        [home, away] = [world.cloud, world.addCloud()];
        [d, other] = [world.device('D'), world.device('C')];
        await d.create('X', ['first', 'second']);
        await syncAt(d, home);
        await syncAt(other, home);
        await syncAt(d, away);
    });

    afterEach(() => vi.restoreAllMocks());

    describe('and comes back to the first', () => {
        const CHANGES: readonly (readonly [string, string, () => Promise<void>])[] = [
            ['turns', 'X: first second b1 b2 kb', async () => { await d.play('X', 'b1'); await d.play('X', 'b2'); }],
            ['a rename', 'new: first second kb', () => d.rename('X', 'new')],
            ['a rewind', 'X: first kb', () => d.rewind('X')],
            ['a rewind and another turn', 'X: first b1 kb', async () => { await d.rewind('X'); await d.play('X', 'b1'); }],
        ];

        it.each(CHANGES.flatMap(change => DIRECTIONS.map(direction => [...change, direction] as const)))('keeps %s made at the other: %s', async (_what, changed, change, direction) => {
            await change();
            await syncAt(d, away);

            const inCloud = direction === 'pull-only' ? STARTED : changed;
            expect(await syncAt(d, home, direction)).toEqual({ conflicts: [], here: [changed], cloud: [inCloud] });
            expect((await syncAt(other, home)).here).toEqual([inCloud]);
            expect(await syncAt(d, away)).toEqual({ conflicts: [], here: [changed], cloud: [changed] });
            expect(d.everKept).toEqual([]);
        });

        it.each<[SyncDirection, string, string[], string[]]>([
            ['two-way', 'kept', ['X (copy): first second b1 kb', 'X: first second c1 kb'], ['X (copy): first second b1 kb', 'X: first second c1 kb']],
            ['pull-only', 'kept', ['X (copy): first second b1 kb', 'X: first second c1 kb'], ['X: first second c1 kb']],
            ['push-only', 'left', ['X: first second b1 kb'], ['X: first second c1 kb']],
        ])('keeps both versions of a Book played on at both places, %s: %s', async (direction, outcome, here, cloud) => {
            await d.play('X', 'b1');
            await syncAt(d, away);
            await other.play('X', 'c1');
            await syncAt(other, home);

            expect(await syncAt(d, home, direction)).toEqual({ conflicts: [outcome], here, cloud });
        });

        it.each<[SyncDirection, string[], string[], string[]]>([
            ['two-way', ['deleted'], ['X (copy): first second b1 kb'], ['X (copy): first second b1 kb']],
            ['pull-only', ['deleted'], ['X (copy): first second b1 kb'], []],
            ['push-only', [], ['X: first second b1 kb'], ['X: first second b1 kb']],
        ])('keeps a Book deleted at the first meanwhile and played on at the other, %s', async (direction, conflicts, here, cloud) => {
            await d.play('X', 'b1');
            await syncAt(d, away);
            await other.remove('X');
            await syncAt(other, home);

            expect(await syncAt(d, home, direction)).toEqual({ conflicts, here, cloud });
        });

        it('deletes a Book deleted there meanwhile that did not change here, without a copy', async () => {
            await other.remove('X');
            await syncAt(other, home);

            expect(await syncAt(d, home)).toEqual({ conflicts: [], here: [], cloud: [] });
        });
    });

    describe('and has the version of one replace the one here by force', () => {
        const OLDER_COPY = 'X (copy): first second kb';
        const FULLER = 'X: first second b1 kb';
        const force = async () => { d.cloud = home; world.tick(); await d.act(() => d.sync.forcePullAll()); };
        const FORCED: readonly (readonly [string, SyncBackendId, (snapshot: string) => Promise<void>])[] = (['s3', 'file'] as const).flatMap(source => [
            ['a force pull', source, force] as const,
            ['a restore', source, async (snapshot: string) => { d.cloud = home; world.tick(); await d.act(() => d.sync.restoreSnapshot(snapshot)); }] as const,
        ]);
        const LEFT_OFF: Readonly<Record<SyncDirection, { conflicts: string[]; here: string[]; cloud: string[] }>> = {
            'two-way': { conflicts: ['kept'], here: [OLDER_COPY, FULLER], cloud: [OLDER_COPY, FULLER] },
            'pull-only': { conflicts: ['kept'], here: [OLDER_COPY, FULLER], cloud: [FULLER] },
            'push-only': { conflicts: ['left'], here: [STARTED], cloud: [FULLER] },
        };

        it.each(FORCED.flatMap(([what, source, replace]) => DIRECTIONS.map(direction => [what, source, direction, replace] as const)))(
            'keeps the newer turns of the other after %s, the other on %s, %s', async (_what, source, direction, replace) => {
                const there = world.addCloud();
                there.backendId = source;
                await syncAt(d, there);
                d.cloud = home;
                const snapshot = await d.snapshot();
                await d.play('X', 'b1');
                await syncAt(d, there);

                await replace(snapshot);

                expect(shown(d.books.values())).toEqual([STARTED]);
                expect(await syncAt(d, there, direction)).toEqual(LEFT_OFF[direction]);
            },
        );

        it.each(DIRECTIONS)('keeps them when the Book was not here any more, its deletion waiting, %s', async direction => {
            await d.play('X', 'b1');
            await syncAt(d, away);
            await d.remove('X');

            await force();

            expect(await syncAt(d, away, direction)).toEqual(LEFT_OFF[direction]);
        });

        it.each(DIRECTIONS)('goes on with the version that has all of the other, %s', async direction => {
            await d.play('X', 'b1');
            await syncAt(d, away);
            await syncAt(d, home);
            await syncAt(other, home);
            await other.play('X', 'c1');
            await syncAt(other, home);

            await force();

            const all = ['X: first second b1 c1 kb'];
            expect(await syncAt(d, away, direction)).toEqual({ conflicts: [], here: all, cloud: direction === 'pull-only' ? [FULLER] : all });
        });

        it.each(DIRECTIONS)('takes nothing from the other when it deleted the Book here, %s', async direction => {
            await d.play('X', 'b1');
            await syncAt(d, away);
            await other.remove('X');
            await syncAt(other, home);

            await force();

            expect(shown(d.books.values())).toEqual([]);
            expect(await syncAt(d, away, direction)).toEqual({ conflicts: [], here: direction === 'push-only' ? [] : [FULLER], cloud: [FULLER] });
        });

        it.each(([
            ['be read', () => { home.beforeRead = async () => { home.beforeRead = null; throw new Error('offline'); }; }],
            ['keep the one here', () => { vi.spyOn(d.app.get(BookBackupService), 'keep').mockRejectedValueOnce(new Error('no space')); }],
        ] as const).flatMap(([what, fail]) => DIRECTIONS.map(direction => [what, direction, fail] as const)))(
            'keeps the newer turns of the other when the next sync brings the version, as the pull could not %s, %s', async (_what, direction, fail) => {
                await d.play('X', 'b1');
                await syncAt(d, away);
                fail();

                await force();
                expect(shown(d.books.values())).toEqual([FULLER]);
                expect((await syncAt(d, home)).here).toEqual([STARTED]);

                expect(await syncAt(d, away, direction)).toEqual(LEFT_OFF[direction]);
            },
        );

        it.each<[SyncDirection, string, boolean, boolean]>([
            ['two-way', 'kept', true, true],
            ['pull-only', 'kept', true, false],
            ['push-only', 'left', false, false],
        ])('keeps them when it deleted the Book here and another device brought it back there, %s: %s', async (direction, outcome, keptHere, keptThere) => {
            const third = world.device('E');
            await syncAt(third, home);
            await d.play('X', 'b1');
            await syncAt(d, away);
            await other.remove('X');
            await syncAt(other, home);
            await force();
            await third.play('X', 'e1');
            await syncAt(third, home);
            expect((await syncAt(d, home)).here).toEqual(['X: first second e1 kb']);

            const both = ['X (copy): first second e1 kb', FULLER];
            expect(await syncAt(d, away, direction)).toEqual({
                conflicts: [outcome], here: keptHere ? both : ['X: first second e1 kb'], cloud: keptThere ? both : [FULLER],
            });
        });

        it('keeps both when it brings back the version a push-only sync left unjudged next to another one', async () => {
            const there = world.addCloud();
            await other.regenerate('X', 'e1');
            await syncAt(other, there);
            await syncAt(d, there, 'push-only');
            await d.play('X', 'b1');

            await force();

            const both = [OLDER_COPY, 'X: first e1 kb'];
            expect(await syncAt(d, there)).toEqual({ conflicts: ['kept'], here: both, cloud: both });
        });

        it.each(DIRECTIONS)('takes the version of the other that only goes on from the one it brought, %s', async direction => {
            await syncAt(other, away);
            await other.play('X', 'c1');
            await syncAt(other, away);
            await d.play('X', 'b1');

            await force();

            const on = ['X: first second c1 kb'];
            expect(await syncAt(d, away, direction)).toEqual({ conflicts: [], here: direction === 'push-only' ? [STARTED] : on, cloud: on });
        });

        it('leaves the version of the other there when the Book is deleted here after it', async () => {
            await d.play('X', 'b1');
            await syncAt(d, away);

            await force();
            await d.remove('X');

            expect(await syncAt(d, away)).toEqual({ conflicts: [], here: [FULLER], cloud: [FULLER] });
        });

        it('takes a rewind made after it left the Book as it was for one', async () => {
            await force();
            await d.rewind('X');

            expect(await syncAt(d, away)).toEqual({ conflicts: [], here: ['X: first kb'], cloud: ['X: first kb'] });
        });
    });

    it.each(DIRECTIONS)('takes a rewind downloaded at one on to the other, without a copy, %s', async direction => {
        await other.rewind('X');
        await syncAt(other, home);
        await syncAt(d, home);

        const cloud = [direction === 'pull-only' ? STARTED : 'X: first kb'];
        expect(await syncAt(d, away, direction)).toEqual({ conflicts: [], here: ['X: first kb'], cloud });
    });

    it('goes by the contents at the second, having got its Books at the first', async () => {
        await d.play('X', 'b1');
        await syncAt(d, away);
        const fresh = world.device('N');
        await syncAt(fresh, home);

        expect(await syncAt(fresh, away)).toEqual({ conflicts: [], here: ['X: first second b1 kb'], cloud: ['X: first second b1 kb'] });
    });

    it('uploads a rewind of the version a push-only sync left unjudged once the cloud has that version', async () => {
        d.forgetBaselines();
        await other.play('X', 'c1');
        await syncAt(other, home);
        await syncAt(d, home, 'push-only');
        home.putBook(d.book('X'));
        await d.rewind('X');

        expect(await syncAt(d, home, 'push-only')).toEqual({ conflicts: [], here: ['X: first kb'], cloud: ['X: first kb'] });
    });

    it.each(DIRECTIONS)('keeps its turns when the cloud was emptied and filled again by a device without them, %s', async direction => {
        await d.play('X', 'd1');
        await syncAt(d, home);
        home.files.clear();
        await syncAt(other, home);

        const cloud = [direction === 'pull-only' ? STARTED : 'X: first second d1 kb'];
        expect(await syncAt(d, home, direction)).toEqual({ conflicts: [], here: ['X: first second d1 kb'], cloud });
        expect(d.everKept).toEqual([]);
    });

    describe('one of them without an id, as only builds without places write there', () => {
        let old: SyncDevice;

        async function syncOld(): Promise<void> {
            await syncAt(old, home);
            home.files.delete(LOCATION_KEY);
        }

        beforeEach(async () => {
            old = world.device('O', { old: true });
            await syncOld();
            await syncAt(d, home, 'pull-only');
        });

        it('takes each version of another device without a copy when it only pulls, and creates no id', async () => {
            for (const text of ['c1', 'c2', 'c3']) {
                await old.regenerate('X', text);
                await syncOld();

                expect(await syncAt(d, home, 'pull-only')).toEqual({ conflicts: [], here: [`X: first ${text} kb`], cloud: [`X: first ${text} kb`] });
            }
            expect(home.files.has(LOCATION_KEY)).toBe(false);
        });

        it('takes a rewind of another device', async () => {
            await old.rewind('X');
            await syncOld();

            expect(await syncAt(d, home, 'pull-only')).toEqual({ conflicts: [], here: ['X: first kb'], cloud: ['X: first kb'] });
        });

        it('does not take an older version of a place with an id for a newer one', async () => {
            await old.play('X', 'c1');
            await syncOld();
            await syncAt(d, home, 'pull-only');
            const third = world.addCloud();
            await syncAt(other, third);

            expect(await syncAt(d, third)).toEqual({ conflicts: [], here: ['X: first second c1 kb'], cloud: ['X: first second c1 kb'] });
        });
    });

    describe('one of them refusing to store its id', () => {
        it('syncs there all the same, and judges the next syncs against what it matched there', async () => {
            const third = world.addCloud();
            refuseWrites(third, path => path === LOCATION_KEY);

            expect(await syncAt(d, third)).toEqual({ conflicts: [], here: [STARTED], cloud: [STARTED] });
            await d.rewind('X');

            expect(await syncAt(d, third)).toEqual({ conflicts: [], here: ['X: first kb'], cloud: ['X: first kb'] });
            expect(third.files.has(LOCATION_KEY)).toBe(false);
            expect(d.errors).toEqual([]);
        });

        it('downloads from a cloud that takes no writes at all', async () => {
            await other.play('X', 'c1');
            await syncAt(other, home);
            home.files.delete(LOCATION_KEY);
            refuseWrites(home, () => true);

            expect(await syncAt(d, home)).toEqual({ conflicts: [], here: ['X: first second c1 kb'], cloud: ['X: first second c1 kb'] });
        });
    });

    it('keeps the id over a forced push, a restore and a forced pull, and no snapshot takes it along', async () => {
        const id = idOf(home);
        d.cloud = home;
        const snapshot = await d.snapshot();

        await d.act(() => d.sync.forcePushAll());
        await d.act(() => d.sync.restoreSnapshot(snapshot));
        await d.act(() => d.sync.forcePullAll());

        expect(idOf(home)).toBe(id);
        expect([...home.files.keys()].filter(path => path.endsWith(LOCATION_KEY))).toEqual([LOCATION_KEY]);
    });

    describe('after a build without places', () => {
        const KEY = 'sync_baseline_s3';

        /** Has what is stored under the key without an id name no place, as such a build stores it. */
        function unnamed(): void {
            const { books } = JSON.parse(d.kv.get(KEY)!) as { books: unknown };
            d.kv.set(KEY, JSON.stringify({ books }));
        }

        /** A sync of D at home as such a build does it, neither reading nor making the id. */
        async function syncEarlier(): Promise<void> {
            const spies = [vi.spyOn(home, 'exists').mockResolvedValue(false), refuseWrites(home, path => path === LOCATION_KEY)];
            await syncAt(d, home);
            for (const spy of spies) spy.mockRestore();
            unnamed();
        }

        it('goes on with its baselines at the first place it syncs with, and only there', async () => {
            d.forgetBaselines();
            await syncEarlier();
            home.files.delete(LOCATION_KEY);
            await d.rewind('X');

            expect(await syncAt(d, home)).toEqual({ conflicts: [], here: ['X: first kb'], cloud: ['X: first kb'] });
            expect(d.kv.keys().filter(key => key.startsWith(KEY))).toEqual([`${KEY}:${idOf(home)}`]);
            expect(await syncAt(d, away)).toEqual({ conflicts: [], here: [STARTED], cloud: [STARTED] });
        });

        it.each<[string, () => Promise<void>]>([
            ['a tab of such a build synced last', async () => undefined],
            ['a tab of such a build syncs on', async () => { await syncAt(d, home); }],
            ['it went back to such a build and forth again', async () => { await syncEarlier(); await d.play('X', 'b2'); await syncAt(d, home); }],
        ])('lets no older version at a new place replace its turns after %s', async (_what, meanwhile) => {
            await syncAt(d, home);
            await d.play('X', 'b1');
            await syncEarlier();
            await meanwhile();
            const played = shown(d.books.values());
            const third = world.addCloud();
            await syncAt(other, third);

            expect(await syncAt(d, third)).toEqual({ conflicts: [], here: played, cloud: played });
            expect(await syncAt(d, home)).toEqual({ conflicts: [], here: played, cloud: played });
        });

        it('loses nothing going back to such a build and forth again', async () => {
            const played: string[] = [];
            const play = async (device: SyncDevice, text: string) => { await device.play('X', text); played.push(text); };
            for (const round of [1, 2, 3]) {
                await syncAt(d, home);
                await play(d, `now${round}`);
                await syncAt(d, home);
                await play(d, `earlier${round}`);
                await syncEarlier();
                await syncAt(other, home);
                await play(other, `other${round}`);
                await syncAt(other, home);
            }

            const all = [`X: first second ${played.join(' ')} kb`];
            expect(await syncAt(d, home)).toEqual({ conflicts: [], here: all, cloud: all });
            expect([d.copies(), other.copies()]).toEqual([[], []]);
        });
    });

    it('fails as a whole, changing nothing, when the id cannot be read', async () => {
        await other.play('X', 'c1');
        await syncAt(other, home);
        await d.play('X', 'd1');
        vi.spyOn(home, 'exists').mockRejectedValue(new TypeError('Failed to fetch'));

        await expect(syncAt(d, home)).rejects.toThrow('Failed to fetch');

        expect([shown(d.books.values()), shown(home.books())]).toEqual([['X: first second d1 kb'], ['X: first second c1 kb']]);
    });
});
