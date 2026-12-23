import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../models/types';
import { SyncWorld, buildBook, textsOf, type FakeBlobStore, type SyncDevice } from '../../testing/sync-devices';
import { UNSEEN_REMOTE } from './sync-baseline.store';
import type { ForcePullReport, SyncDirection } from './sync.types';

const DIRECTIONS: readonly SyncDirection[] = ['two-way', 'pull-only', 'push-only'];

describe('Restoring a snapshot and forcing a pull', () => {
    let world: SyncWorld;
    let cloud: FakeBlobStore;
    let a: SyncDevice;
    let b: SyncDevice;
    /** Of the cloud with the first version of X, which both devices have. */
    let snapshot: string;

    beforeEach(async () => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        world = new SyncWorld();
        cloud = world.cloud;
        [a, b] = ['A', 'B'].map(name => world.device(name));
        await a.create('X', ['first']);
        for (const device of [a, b]) await device.runSync();
        world.tick();
        snapshot = await a.snapshot();
        world.tick();
    });

    afterEach(() => vi.restoreAllMocks());

    const keptBy = (device: SyncDevice) => [...device.kept.values()].map(k => [k.bookId, textsOf(k.book)]);
    /** Which of `texts` are in no Book, on a device or in the cloud, and in no version still kept. */
    const missing = (...texts: string[]) => {
        const held = new Set([...world.devices.flatMap(d => [...d.books.values(), ...[...d.kept.values()].map(k => k.book)]), ...cloud.books()].flatMap(textsOf));
        return texts.filter(text => !held.has(text));
    };
    const cannotKeep = (device: SyncDevice) => vi.spyOn(device.kept, 'set').mockImplementation(() => { throw new Error('full'); });

    describe.each<[string, (device: SyncDevice) => Promise<ForcePullReport>]>([
        ['a restore', device => device.act(() => device.sync.restoreSnapshot(snapshot))],
        ['a force pull', device => device.act(() => device.sync.forcePullAll())],
    ])('%s', (_what, run) => {
        it('leaves a turn not uploaded, a Book only here and what the open Book holds unsaved among the kept versions', async () => {
            await a.play('X', 'unsent');
            await a.create('only', ['only here']);
            await a.open('X');
            a.type('stopped');
            world.tick();

            await run(a);

            expect([...a.books.keys()]).toEqual(['X']);
            expect(a.texts('X')).toEqual(['first', 'kb']);
            expect(a.session.currentBookId()).toBe('X');
            expect(keptBy(a)).toEqual([['X', ['first', 'unsent', 'stopped', 'kb']], ['only', ['only here', 'kb']]]);

            for (const device of [b, a, b]) await device.runSync();
            expect([a.texts('X'), b.texts('X'), textsOf(cloud.book('X')!)]).toEqual([['first', 'kb'], ['first', 'kb'], ['first', 'kb']]);
            expect(missing('first', 'unsent', 'stopped', 'only here')).toEqual([]);
        });

        it('leaves a Book opened meanwhile open', async () => {
            await a.create('Z', ['z']);
            await a.runSync();
            snapshot = await a.snapshot();
            await a.open('X');
            cloud.beforeRead = async () => {
                cloud.beforeRead = null;
                await a.open('Z');
            };

            await run(a);

            expect(a.session.currentBookId()).toBe('Z');
        });

        it('offers the version of the open Book it stored while the file agent runs', async () => {
            await a.open('X');
            await a.play('X', 'unsent');
            a.agentRuns = true;

            await run(a);

            expect(a.sync.remoteUpdateAvailable()).toEqual({ bookId: 'X', remoteModifiedAt: a.book('X').lastActiveAt });
            expect([a.texts('X'), a.session.currentBookId()]).toEqual([['first', 'kb'], 'X']);
        });

        it('has the next sync leave an open Book only here that it deleted while the file agent ran', async () => {
            await a.create('only', ['only here']);
            await a.open('only');
            a.agentRuns = true;
            await run(a);
            expect([a.books.has('only'), a.session.currentBookId(), a.sync.remoteUpdateAvailable()]).toEqual([false, 'only', null]);

            a.agentRuns = false;
            await a.runSync();

            expect(a.session.currentBookId()).toBe('X');
        });

        it('stays on a Book it brought back after a sync deleted it, when that is deleted in another tab', async () => {
            await a.open('X');
            await b.remove('X');
            await b.runSync();
            await b.create('Z', ['z']);
            await b.runSync();
            cloud.beforeRead = async () => {
                cloud.beforeRead = null;
                a.dialogOpen = true;
            };
            await a.runSync();
            expect([a.books.has('X'), a.session.currentBookId()]).toEqual([false, 'X']);
            a.dialogOpen = false;
            cloud.putBook(buildBook('X', { lastActiveAt: await a.act(() => Date.now()), messages: [{ id: 'back', role: 'model', content: 'back' }] }));

            await run(a);
            expect(a.session.currentBookId()).toBe('X');
            await a.remove('X');
            await a.runSync();

            expect(a.session.currentBookId()).toBe('X');
        });

        it('shows the Book it replaced also while a dialog is open', async () => {
            await a.open('X');
            await a.play('X', 'unsent');
            a.dialogOpen = true;

            await run(a);
            await a.act(() => a.session.saveCurrentSessionToBook());

            expect([a.texts('X'), a.copies()]).toEqual([['first', 'kb'], []]);
        });

        it('keeps no version of a Book that is the same in the cloud', async () => {
            await a.open('X');

            await run(a);

            expect(a.kept.size).toBe(0);
        });

        it('keeps a turn saved after the Books were listed', async () => {
            cloud.beforeRead = async () => {
                cloud.beforeRead = null;
                await a.play('X', 'meanwhile');
            };

            await run(a);

            expect(a.texts('X')).toEqual(['first', 'kb']);
            expect(keptBy(a)).toEqual([['X', ['first', 'meanwhile', 'kb']]]);
        });

        it('leaves a Book with a turn saved after its version was kept, and the next sync brings the cloud\'s', async () => {
            await a.play('X', 'unsent');
            await a.create('only', ['only here']);
            const store = a.kept.set;
            vi.spyOn(a.kept, 'set').mockImplementation((key, backup) => {
                const { bookId } = backup;
                if (!textsOf(a.book(bookId)).includes(`late ${bookId}`)) {
                    world.tick();
                    void a.play(bookId, `late ${bookId}`);
                }
                return store.call(a.kept, key, backup);
            });

            await run(a);

            expect(a.texts('X')).toEqual(['first', 'unsent', 'late X', 'kb']);
            expect(a.texts('only')).toEqual(['only here', 'late only', 'kb']);

            world.tick();
            await a.runSync();
            expect(a.texts('X')).toEqual(['first', 'kb']);
            expect(keptBy(a)).toContainEqual(['X', ['first', 'unsent', 'late X', 'kb']]);
            expect(a.texts('only')).toEqual(['only here', 'late only', 'kb']);
        });

        describe('that cannot keep a version', () => {
            let report: ForcePullReport;

            beforeEach(async () => {
                await a.play('X', 'unsent');
                await a.nameCollection('mine', 'Mine');
                await a.nameCollection('unused', 'Unused');
                await a.nameCollection('root', 'Root');
                await a.create('only', ['only here']);
                a.put({ ...a.book('only'), collectionId: 'mine' });
                world.tick();
                const full = cannotKeep(a);
                report = await run(a);
                full.mockRestore();
                world.tick();
            });

            it('leaves those Books as they were, and the Collection one of them is in, and reports them', () => {
                expect(report.errors).toEqual([
                    { resource: 'book', id: 'X', op: 'download', message: 'full' },
                    { resource: 'book', id: 'only', op: 'delete', message: 'full' },
                ]);
                expect([a.texts('X'), a.texts('only'), a.kept.size]).toEqual([['first', 'unsent', 'kb'], ['only here', 'kb'], 0]);
                expect([...a.collections.keys()]).toEqual(['mine', 'root']);
                expect(a.baseline('X')).toEqual({ local: a.book('X').lastActiveAt, remote: UNSEEN_REMOTE });
            });

            it.each(DIRECTIONS)('has the next sync go on with it, %s', async direction => {
                await a.runSync(direction);

                const pulled = direction !== 'push-only';
                expect(a.texts('X')).toEqual(pulled ? ['first', 'kb'] : ['first', 'unsent', 'kb']);
                expect(keptBy(a)).toEqual(pulled ? [['X', ['first', 'unsent', 'kb']]] : []);
                expect(textsOf(cloud.book('X')!)).toEqual(['first', 'kb']);
                expect([a.texts('only'), cloud.book('only') !== undefined]).toEqual([['only here', 'kb'], direction !== 'pull-only']);
            });

            it.each(DIRECTIONS)('has a turn played before the next sync judged by what both versions hold, %s', async direction => {
                await a.play('X', 'next');

                await a.runSync(direction);

                expect(a.texts('X')).toEqual(['first', 'unsent', 'next', 'kb']);
                expect(textsOf(cloud.book('X')!)).toEqual(direction === 'pull-only' ? ['first', 'kb'] : ['first', 'unsent', 'next', 'kb']);
            });
        });

        it('stops before it changes anything when the open Book cannot be saved', async () => {
            await a.play('X', 'unsent');
            await a.open('X');
            a.type('stopped');
            const before = [new Map(a.books), new Map(cloud.files)];
            const full = vi.spyOn(a.books, 'set').mockImplementation(() => { throw new Error('full'); });

            await expect(run(a)).rejects.toThrow('full');

            full.mockRestore();
            expect([a.books, cloud.files, a.kept.size]).toEqual([...before, 0]);
            await a.act(() => a.session.saveCurrentSessionToBook());
            expect(a.texts('X')).toEqual(['first', 'unsent', 'stopped', 'kb']);
        });

        it('keeps, and removes, the copy made of an open Book that had not taken the newer version downloaded', async () => {
            await a.open('X');
            await b.play('X', 'b2');
            await b.runSync();
            await a.runSync();
            a.type('mine');
            world.tick();

            await run(a);

            expect([...a.books.keys()]).toEqual(['X']);
            expect(a.session.currentBookId()).toBe('X');
            expect(keptBy(a).map(([, texts]) => texts)).toContainEqual(['first', 'mine', 'kb']);
            expect([...a.kept.values()].map(k => k.name)).toContain('X (copy)');
            expect(missing('mine')).toEqual([]);
        });

        it('replaces a Book with a damaged message by the cloud\'s version, keeping it', async () => {
            a.put({ ...a.book('X'), messages: [null as unknown as ChatMessage, ...a.book('X').messages] });

            await run(a);

            expect(a.texts('X')).toEqual(['first', 'kb']);
            expect([...a.kept.values()].map(k => k.book.messages.length)).toEqual([2]);
        });
    });

    it('two snapshots restored in turn leave the version that is nowhere else among the kept ones', async () => {
        await a.play('X', 'v2');
        await a.runSync();
        world.tick();
        const later = await a.snapshot();
        await a.play('X', 'unsent');
        world.tick();

        for (let round = 0; round < 6; round++) for (const id of [snapshot, later]) {
            await a.act(() => a.sync.restoreSnapshot(id));
            world.tick();
        }

        expect(a.texts('X')).toEqual(['first', 'v2', 'kb']);
        expect(keptBy(a)).toEqual([['X', ['first', 'v2', 'unsent', 'kb']]]);
    });

    it.each<[string, readonly string[], readonly string[]]>([
        ['nothing not uploaded', [], []],
        ['a turn not uploaded, which goes on in a copy,', ['b3'], ['first', 'v2', 'b3', 'kb']],
    ])('after a restore on A, B with a later version and %s loses nothing when both sync', async (_what, turns, copy) => {
        await a.play('X', 'v2');
        for (const device of [a, b]) await device.runSync();
        world.tick();
        for (const text of turns) await b.play('X', text);
        world.tick();

        await a.act(() => a.sync.restoreSnapshot(snapshot));
        for (const device of [b, a, b, a]) {
            world.tick();
            await device.runSync();
        }

        for (const device of [a, b]) expect([device.texts('X'), device.copies().flatMap(textsOf)]).toEqual([['first', 'kb'], copy]);
        expect(missing('first', 'v2', ...turns)).toEqual([]);
    });

    it('a Book the pull could not read stays as it is, and the next sync brings the cloud\'s', async () => {
        await a.play('X', 'unsent');
        world.tick();
        cloud.beforeRead = async () => { throw new Error('offline'); };

        const report = await a.act(() => a.sync.forcePullAll());

        cloud.beforeRead = null;
        expect(report).toEqual({ downloaded: 0, deletedLocal: 0, errors: [{ resource: 'book', id: 'X', op: 'download', message: 'offline' }] });
        expect(a.texts('X')).toEqual(['first', 'unsent', 'kb']);

        await a.runSync();
        expect([a.texts('X'), keptBy(a)]).toEqual([['first', 'kb'], [['X', ['first', 'unsent', 'kb']]]]);
    });

    describe('a body in the cloud that is not the Book\'s', () => {
        const other = JSON.stringify(buildBook('Y', { lastActiveAt: 2_000_000, messages: [{ id: 'y', role: 'model', content: 'of Y' }] }));
        const damaged = JSON.stringify({ ...buildBook('X', { lastActiveAt: 2_000_000 }), messages: [null] });
        const put = (text: string) => { Object.assign(cloud.files.get('books/X.json')!, { text, meta: { 'last-active': '2000000' } }); };

        it.each(['{"id": "X", "mess', 'null', '{}', other, damaged])('is not pulled over the one here, and the other Books are: %s', async text => {
            await a.play('X', 'unsent');
            put(text);
            cloud.putBook(buildBook('Z', { lastActiveAt: 5 }));
            const known = a.baseline('X');

            const report = await a.act(() => a.sync.forcePullAll());

            expect(report).toMatchObject({ downloaded: 1, errors: [{ resource: 'book', id: 'X', op: 'download' }] });
            expect([[...a.books.keys()], a.texts('X'), a.kept.size, a.baseline('X')]).toEqual([['X', 'Z'], ['first', 'unsent', 'kb'], 0, known]);
        });

        it.each([['{}', false], [other, false], [damaged, false], ['{}', true], [other, true]])('is not stored by a sync: %s, with the Book here: %s', async (text, here) => {
            if (!here) a.books.clear();
            put(text);
            const before = new Map(a.books);

            const report = await a.runSync();

            expect(report.errors).toMatchObject([{ resource: 'book', id: 'X', op: 'download' }]);
            expect([a.books, a.kept.size]).toEqual([before, 0]);
        });

        it.each([true, false])('is said not to be valid JSON when it does not parse, with the Book here: %s', async here => {
            if (!here) a.books.clear();
            put('{"id": "X", "mess');

            const report = await a.runSync();

            expect(report.errors.map(e => e.message)).toEqual([expect.stringMatching(/^The cloud version is not valid JSON: ./)]);
        });

        it.each([
            [other, /^The cloud version is not of this id but of "Y"$/],
            [damaged, /damaged message or file$/],
        ])('makes no conflict of a Book changed here, and is not uploaded over: %s', async (text, message) => {
            await a.play('X', 'unsent');
            put(text);

            const report = await a.runSync();

            expect(report).toMatchObject({ uploaded: 0, conflicts: [], errors: [{ resource: 'book', id: 'X', op: 'download', message: expect.stringMatching(message) }] });
            expect([[...a.books.keys()], cloud.files.get('books/X.json')!.text]).toEqual([['X'], text]);
        });
    });

    it.each(['A', 'B'])('a Collection renamed since the snapshot has its old name on every device when %s syncs first', async first => {
        const rename = async (name: string) => {
            await a.nameCollection('c', name);
            for (const device of [a, b]) await device.runSync();
            world.tick(5_000);
        };
        await rename('old');
        snapshot = await a.snapshot();
        await rename('new');

        await a.act(() => a.sync.restoreSnapshot(snapshot));
        world.tick(5_000);
        for (const device of [first === 'A' ? a : b, a, b, a]) await device.runSync();

        expect([a, b].map(device => device.collections.get('c')?.name)).toEqual(['old', 'old']);
        expect(cloud.collection('c')?.name).toBe('old');
    });

    it('a restored Collection is listed with the time of the restore where a listing tells no times', async () => {
        await a.nameCollection('c', 'old');
        await a.runSync();
        const file = cloud.files.get('collections/c.json')!;
        // As a restore leaves it.
        file.text = JSON.stringify({ ...JSON.parse(file.text), lastActiveAt: 1 });
        snapshot = await a.snapshot();
        world.tick(5_000);

        await a.act(() => a.sync.restoreSnapshot(snapshot));

        const now = await a.act(() => Date.now());
        expect(cloud.collection('c')).toMatchObject({ lastActiveAt: now, updatedAt: now });
    });
});
