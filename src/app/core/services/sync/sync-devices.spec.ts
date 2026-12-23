import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book, ChatMessage } from '../../models/types';
import { SyncWorld, textsOf, type DeviceOptions, type FakeBlobStore, type SyncDevice } from '../../testing/sync-devices';
import { LOCATION_KEY } from './layout/sync-paths';
import type { SyncDirection } from './sync.types';

/** Two devices and what was played on them. */
interface Pair {
    readonly world: SyncWorld;
    readonly a: SyncDevice;
    readonly b: SyncDevice;
    readonly cloud: FakeBlobStore;
}

interface Sequence {
    readonly name: string;
    /** Of each device, as the current build. */
    readonly options?: { readonly a?: DeviceOptions; readonly b?: DeviceOptions };
    /** What the first version of the Book holds; `['first']` by default. */
    readonly start?: readonly string[];
    /** After both devices have the Book. */
    run(pair: Pair): Promise<void>;
    /** Every text that must still be somewhere. */
    readonly texts: readonly string[];
    /** Those a build that only compares times loses in the same sequence. */
    readonly lostByOldBuilds: readonly string[];
    /** What else holds at the end with the current build. */
    check?(pair: Pair): void;
}

async function start({ options, start: texts = ['first'] }: Pick<Sequence, 'options' | 'start'>, old: boolean): Promise<Pair> {
    const world = new SyncWorld();
    const [a, b] = (['a', 'b'] as const).map(name => world.device(name.toUpperCase(), old ? { ...options?.[name], old } : options?.[name]));
    await a.create('X', texts);
    for (const device of [a, b]) await device.runSync('two-way');
    world.tick();
    return { world, a, b, cloud: world.cloud };
}

/** `device` plays `text` in X and syncs. */
async function turn({ world }: Pair, device: SyncDevice, text: string): Promise<void> {
    await device.play('X', text);
    await device.runSync();
    world.tick();
}

const copiesOf = (...devices: SyncDevice[]) => devices.flatMap(d => d.copies().map(textsOf));
const keptOf = (...devices: SyncDevice[]) => devices.flatMap(d => d.everKept.map(k => textsOf(k.book)));

const SEQUENCES: readonly Sequence[] = [
    {
        name: 'S1: B plays on without having A\'s turn',
        run: async p => { await turn(p, p.a, 'a2'); await turn(p, p.b, 'b2'); await p.a.runSync(); },
        texts: ['first', 'a2', 'b2'], lostByOldBuilds: ['a2'],
        check: ({ a, b }) => {
            expect(b.texts('X')).toEqual(['first', 'a2', 'kb']);
            expect(copiesOf(a, b)).toEqual([['first', 'b2', 'kb'], ['first', 'b2', 'kb']]);
            expect(b.notices.map(n => n.outcome)).toEqual(['kept']);
            expect(keptOf(a, b)).toEqual([]);
        },
    },
    {
        name: 'S2: A\'s newer version arrives over a turn B has not uploaded',
        run: async p => { await p.b.play('X', 'b2'); p.world.tick(); await turn(p, p.a, 'a2'); await p.b.runSync(); await p.a.runSync(); },
        texts: ['first', 'a2', 'b2'], lostByOldBuilds: ['b2'],
        check: ({ a, b }) => expect([a.books.size, b.books.size]).toEqual([2, 2]),
    },
    {
        name: 'S3: the cloud is emptied and A, without B\'s turn, fills it again',
        run: async p => { await turn(p, p.b, 'b2'); p.cloud.files.clear(); await turn(p, p.a, 'a2'); await p.b.runSync(); },
        texts: ['first', 'a2', 'b2'], lostByOldBuilds: ['b2'],
        check: ({ b }) => expect([copiesOf(b), keptOf(b)]).toEqual([[['first', 'b2', 'kb']], []]),
    },
    {
        name: 'S4: B moves to a cloud where A has gone another way',
        run: async p => {
            await turn(p, p.b, 'b2');
            p.world.clouds.splice(0);
            p.a.cloud = p.b.cloud = p.world.addCloud();
            await turn(p, p.a, 'a2');
            await p.b.runSync();
        },
        texts: ['first', 'a2', 'b2'], lostByOldBuilds: ['b2'],
    },
    {
        name: 'S5: A uploads between B\'s listing and B\'s upload',
        run: async p => {
            await p.a.play('X', 'a2');
            p.world.tick();
            await p.b.play('X', 'b2');
            p.cloud.beforeWrite = async () => { p.cloud.beforeWrite = null; await p.a.runSync(); };
            await p.b.runSync();
            await p.a.runSync();
        },
        texts: ['first', 'a2', 'b2'], lostByOldBuilds: ['a2'],
        check: ({ a }) => expect(keptOf(a)).toEqual([['first', 'a2', 'kb']]),
    },
    {
        name: 'S6: an old build on B uploads over A\'s turn',
        options: { b: { old: true } },
        run: async p => { await turn(p, p.a, 'a2'); await turn(p, p.b, 'b2'); await p.a.runSync(); },
        texts: ['first', 'a2', 'b2'], lostByOldBuilds: ['a2'],
        check: ({ a }) => expect(keptOf(a)).toEqual([['first', 'a2', 'kb']]),
    },
    {
        name: 'S7: A only edits a file, B plays on without it',
        run: async p => { await p.a.editFile('X', 'fact'); await p.a.runSync(); p.world.tick(); await turn(p, p.b, 'b2'); await p.a.runSync(); },
        texts: ['first', 'fact', 'b2'], lostByOldBuilds: ['fact'],
    },
    {
        name: 'S7b: A only edits a summary, B plays on without it',
        run: async p => { await p.a.summarize('X', 'summary'); await p.a.runSync(); p.world.tick(); await turn(p, p.b, 'b2'); await p.a.runSync(); },
        texts: ['first', 'summary', 'b2'], lostByOldBuilds: ['summary'],
    },
    {
        name: 'S9: a pull-only B plays on, then A does',
        options: { b: { direction: 'pull-only' } },
        run: async p => { await turn(p, p.a, 'a2'); await turn(p, p.b, 'b2'); await turn(p, p.a, 'a3'); await p.b.runSync(); },
        texts: ['first', 'a2', 'a3', 'b2'], lostByOldBuilds: ['b2'],
        check: ({ b, cloud }) => {
            expect(b.texts('X')).toEqual(['first', 'a2', 'a3', 'kb']);
            expect(copiesOf(b)).toEqual([['first', 'b2', 'kb']]);
            expect(cloud.books()).toHaveLength(1);
        },
    },
    {
        name: 'S10: a Book without messages opens by itself on B over a played version, two-way',
        start: [],
        run: async p => { await turn(p, p.a, 'played'); await turn(p, p.b, 'opening'); await p.a.runSync(); },
        texts: ['played', 'opening'], lostByOldBuilds: ['played'],
    },
    {
        name: 'S11: the same with a push-only B',
        start: [],
        options: { b: { direction: 'push-only' } },
        run: async p => { await turn(p, p.a, 'played'); await turn(p, p.b, 'opening'); await p.a.runSync(); },
        texts: ['played', 'opening'], lostByOldBuilds: ['played'],
        check: ({ b, cloud }) => {
            expect(textsOf(cloud.book('X')!)).toEqual(['played', 'kb']);
            expect(b.texts('X')).toEqual(['opening', 'kb']);
            expect(b.notices).toEqual([{ bookId: 'X', name: 'X', outcome: 'left' }]);
        },
    },
    {
        name: 'S12: the same with a pull-only B',
        start: [],
        options: { b: { direction: 'pull-only' } },
        run: async p => { await turn(p, p.a, 'played'); await turn(p, p.b, 'opening'); },
        texts: ['played', 'opening'], lostByOldBuilds: [],
        check: ({ b }) => {
            expect(b.texts('X')).toEqual(['played', 'kb']);
            expect(copiesOf(b)).toEqual([['opening', 'kb']]);
        },
    },
    {
        name: 'S13: B deletes the Book while A has a turn not uploaded, older than the deletion',
        run: async p => {
            await p.a.play('X', 'a2');
            p.world.tick();
            await p.b.remove('X');
            for (const device of [p.b, p.a, p.b, p.a]) await device.runSync();
        },
        texts: ['first', 'a2'], lostByOldBuilds: ['first', 'a2'],
        check: ({ a, b, cloud }) => {
            for (const device of [a, b]) {
                expect(device.books.has('X')).toBe(false);
                expect(copiesOf(device)).toEqual([['first', 'a2', 'kb']]);
            }
            expect(a.notices.map(n => n.outcome)).toEqual(['deleted']);
            expect(cloud.book('X')).toBeUndefined();
        },
    },
    {
        name: 'S14: B deletes the Book without having A\'s turn, played before the deletion',
        run: async p => {
            await turn(p, p.a, 'a2');
            await p.b.remove('X');
            for (const device of [p.b, p.a, p.b]) await device.runSync();
        },
        texts: ['first', 'a2'], lostByOldBuilds: ['first', 'a2'],
        check: ({ a, b, cloud }) => {
            for (const device of [a, b]) expect(device.texts('X')).toEqual(['first', 'a2', 'kb']);
            expect(textsOf(cloud.book('X')!)).toEqual(['first', 'a2', 'kb']);
            expect(b.pending.read('book')).toEqual([]);
        },
    },
    {
        name: 'S8: a push-only device plays on after its own uploads',
        options: { a: { direction: 'push-only' } },
        run: async p => { await turn(p, p.a, 'a2'); await turn(p, p.a, 'a3'); },
        texts: ['first', 'a2', 'a3'], lostByOldBuilds: [],
        check: ({ a, cloud }) => {
            expect(textsOf(cloud.book('X')!)).toEqual(['first', 'a2', 'a3', 'kb']);
            expect([a.notices, keptOf(a)]).toEqual([[], []]);
        },
    },
    {
        name: 'S18: B lost its data, downloads the Book again and plays on',
        run: async p => {
            p.b.books.clear();
            for (const key of p.b.kv.keys()) p.b.kv.remove(key);
            await p.b.runSync();
            await turn(p, p.b, 'b2');
            await p.a.runSync();
        },
        texts: ['first', 'b2'], lostByOldBuilds: [],
        check: ({ a, b }) => {
            expect(a.texts('X')).toEqual(['first', 'b2', 'kb']);
            expect([...copiesOf(a, b), ...keptOf(a, b)]).toEqual([]);
        },
    },
];

/** A sequence about the name, Collection or length of X. */
interface Settling extends Omit<Sequence, 'lostByOldBuilds' | 'check'> {
    /** The Books each device and the cloud have once every device then synced both ways, as {@link listed} shows them. */
    readonly settles: readonly string[];
    readonly errors?: readonly string[];
}

/** A Book as `<name> | <Collection> | <texts>`. */
const listed = (book: Book) => `${book.name} | ${book.collectionId} | ${textsOf(book).join(' ')}`;

/**
 * Has every device sync both ways until a whole round writes nothing to the cloud; resolves the Books of each device and of
 * the cloud then. Rejects when they do not come to rest in 4 rounds.
 */
async function settle(world: SyncWorld): Promise<string[][]> {
    for (let round = 0; round < 4; round++) {
        const before = JSON.stringify([...world.cloud.files]);
        await syncs(world, 'two-way', ...world.devices);
        if (JSON.stringify([...world.cloud.files]) === before) {
            return [...world.devices.map(d => [...d.books.values()]), world.cloud.books()].map(books => books.map(listed).sort());
        }
    }
    throw new Error('The devices go on writing');
}

/** Each of `devices` syncs, its own way with `undefined`. */
async function syncs(world: SyncWorld, direction: SyncDirection | undefined, ...devices: SyncDevice[]): Promise<void> {
    for (const device of devices) {
        await device.runSync(direction);
        world.tick();
    }
}

/** A renames X and moves it to the Collection f. */
async function relabels({ a, world }: Pair): Promise<void> {
    await a.rename('X', 'new');
    await a.move('X', 'f');
    world.tick();
}

/** Of a stored Book, what loading it leaves out or writes in another way. */
const CHANGED_BY_LOADING: readonly (readonly [what: string, message: ChatMessage])[] = [
    ['LaTeX in a summary and a log', { id: 'old', role: 'model', content: 'old', summary: '$\\to$', world_log: ['fog $\\rightarrow$ rain'] }],
    ['a message of the retired save intent', { id: 'old', role: 'model', content: 'saved', intent: 'save' }],
];

/** Both devices have X with `message` before its last one; A then opens and saves it, as each start of the app does. */
async function opensOnA({ a, b, world }: Pair, message: ChatMessage): Promise<void> {
    await a.change('X', book => { book.messages.unshift(message); });
    await syncs(world, undefined, a, b);
    await a.open('X');
    await a.act(() => a.session.saveCurrentSessionToBook({ bumpTimestamp: false }));
    expect(a.book('X').messages).not.toEqual(b.book('X').messages);
}

const PULL: DeviceOptions = { direction: 'pull-only' };
const PUSH: DeviceOptions = { direction: 'push-only' };
const OFFLINE = async () => { throw new Error('offline'); };

const RELABELLED: readonly Settling[] = [
    {
        name: 'A renames and moves, B plays on, B syncs first',
        run: async p => { await relabels(p); await turn(p, p.b, 'b2'); await p.a.runSync(); }, texts: ['first', 'b2'], settles: ['new | f | first b2 kb'],
    },
    {
        name: 'A renames and moves, B plays on, A syncs first',
        run: async p => { await relabels(p); await p.b.play('X', 'b2'); await syncs(p.world, undefined, p.a, p.b); }, texts: ['first', 'b2'], settles: ['new | f | first b2 kb'],
    },
    ...(['a', 'b'] as const).map((first): Settling => ({
        name: `A renames and moves, B regenerates the answer and edits a file, ${first.toUpperCase()} syncs first`,
        run: async p => {
            await relabels(p);
            await p.b.regenerate('X', 'again');
            await p.b.editFile('X', 'fact');
            await syncs(p.world, undefined, p[first], p[first === 'a' ? 'b' : 'a']);
        },
        texts: ['again', 'fact'], settles: ['new | f | again kb fact'],
    })),
    {
        name: 'A renames, B moves',
        run: async p => { await p.a.rename('X', 'new'); p.world.tick(); await p.b.move('X', 'f'); await syncs(p.world, undefined, p.a, p.b); }, texts: ['first'], settles: ['new | f | first kb'],
    },
    {
        name: 'A renames, B renames and plays on, the name with the content stays',
        run: async p => {
            await p.b.rename('X', 'of B');
            await p.b.play('X', 'b2');
            p.world.tick();
            await p.a.rename('X', 'of A');
            await syncs(p.world, undefined, p.b, p.a);
        },
        texts: ['first', 'b2'], settles: ['of B | root | first b2 kb'],
    },
    {
        name: 'both rename, the later name stays',
        run: async p => { await p.b.rename('X', 'of B'); p.world.tick(); await p.a.rename('X', 'of A'); await syncs(p.world, undefined, p.b, p.a); }, texts: ['first'], settles: ['of A | root | first kb'],
    },
    ...([[0, 'the clocks alike'], [500, 'A\'s and C\'s clocks behind B\'s']] as const).map(([skew, clocks]): Settling => ({
        name: `A renames, C moves, both take B's turn at once, the later upload stays, ${clocks}`, options: { b: { skew } },
        run: async p => {
            const c = p.world.device('C');
            await c.runSync();
            await p.a.rename('X', 'new');
            await c.move('X', 'f');
            p.world.tick();
            await turn(p, p.b, 'b2');
            p.cloud.beforeWrite = async () => {
                p.cloud.beforeWrite = null;
                p.world.tick(1);
                await c.runSync();
                p.world.tick(1);
            };
            await p.a.runSync();
        },
        texts: ['first', 'b2'], settles: ['new | root | first b2 kb'],
    })),
    {
        name: 'the upload of A\'s merged version fails, B plays on',
        run: async p => {
            await relabels(p);
            await turn(p, p.b, 'b2');
            p.cloud.beforeWrite = OFFLINE;
            await syncs(p.world, undefined, p.a);
            p.cloud.beforeWrite = null;
            await turn(p, p.b, 'b3');
        },
        texts: ['first', 'b2', 'b3'], settles: ['new | f | first b2 b3 kb'], errors: ['upload X: offline'],
    },
    {
        name: 'the upload of the name A took from B fails, B renames again',
        run: async p => {
            await p.a.play('X', 'a2');
            p.world.tick();
            await p.b.rename('X', 'new');
            await p.b.move('X', 'f');
            p.world.tick();
            await syncs(p.world, undefined, p.b);
            p.cloud.beforeWrite = OFFLINE;
            await syncs(p.world, undefined, p.a);
            p.cloud.beforeWrite = null;
            await p.b.rename('X', 'newer');
            await p.b.move('X', 'g');
            p.world.tick();
            await syncs(p.world, undefined, p.b, p.a);
        },
        texts: ['first', 'a2'], settles: ['newer | g | first a2 kb'], errors: ['upload X: offline'],
    },
    {
        name: 'a pull-only A renames, B plays on twice', options: { a: PULL },
        run: async p => { await relabels(p); for (const text of ['b2', 'b3']) { await turn(p, p.b, text); await syncs(p.world, undefined, p.a); } }, texts: ['first', 'b2', 'b3'], settles: ['new | f | first b2 b3 kb'],
    },
    {
        name: 'a push-only A plays on, B renames', options: { a: PUSH },
        run: async p => { await p.b.rename('X', 'new'); await syncs(p.world, undefined, p.b); await turn(p, p.a, 'a2'); await p.b.runSync(); }, texts: ['first', 'a2'], settles: ['new | root | first a2 kb'],
    },
    {
        name: 'a push-only A renames, B plays on', options: { a: PUSH },
        run: async p => { await relabels(p); await turn(p, p.b, 'b2'); await syncs(p.world, undefined, p.a); }, texts: ['first', 'b2'], settles: ['new | f | first b2 kb'],
    },
    {
        name: 'B, with the Book open, takes A\'s name and plays on',
        run: async p => {
            await p.b.open('X');
            await relabels(p);
            await syncs(p.world, undefined, p.a);
            for (const text of ['b2', 'b3']) await turn(p, p.b, text);
        },
        texts: ['first', 'b2', 'b3'], settles: ['new | f | first b2 b3 kb'],
    },
    {
        name: 'another tab of B has the Book open while B takes A\'s name, and plays on',
        run: async p => {
            const tab = p.world.tab(p.b);
            await tab.open('X');
            await relabels(p);
            await syncs(p.world, undefined, p.a);
            for (const text of ['b2', 'b3']) { await tab.play('X', text); await syncs(p.world, undefined, p.b); }
        },
        texts: ['first', 'b2', 'b3'], settles: ['new | f | first b2 b3 kb'],
    },
    {
        name: 'A, with the Book open, takes B\'s turn under its own name and plays on',
        run: async p => {
            await p.a.open('X');
            await relabels(p);
            await turn(p, p.b, 'b2');
            await syncs(p.world, undefined, p.a);
            await p.a.open('X');
            await turn(p, p.a, 'a3');
        },
        texts: ['first', 'b2', 'a3'], settles: ['new | f | first b2 a3 kb'],
    },
    {
        name: 'A renames, B plays on, A has no baseline: the content decides',
        run: async p => { await relabels(p); await turn(p, p.b, 'b2'); p.a.forgetBaselines(); await p.a.runSync(); }, texts: ['first', 'b2'], settles: ['X | root | first b2 kb'],
    },
];

/** A's Book X goes back `count` messages. */
async function rewinds({ a, world }: Pair, count = 1): Promise<void> {
    await a.rewind('X', count);
    world.tick();
}

const REWOUND: readonly Settling[] = [
    ...(['a', 'b'] as const).flatMap(first => [false, true].map((open): Settling => ({
        name: `on A, B plays on, ${open ? 'both with the Book open, ' : ''}${first.toUpperCase()} syncs first`, start: ['first', 'second'],
        run: async p => {
            if (open) for (const device of [p.a, p.b]) await device.open('X');
            await rewinds(p);
            await p.b.play('X', 'b3');
            p.world.tick();
            await syncs(p.world, undefined, p[first], p[first === 'a' ? 'b' : 'a']);
            expect([p.a, p.b].flatMap(d => d.notices.map(n => `${d.name} ${n.outcome}`))).toEqual([first === 'a' ? 'B kept' : 'A kept']);
        },
        texts: ['first', 'second', 'b3'],
        settles: first === 'a'
            ? ['X (copy) | root | first second b3 kb', 'X | root | first kb']
            : ['X (copy) | root | first kb', 'X | root | first second b3 kb'],
    }))),
    {
        name: 'on A, nothing on B', start: ['first', 'second'],
        run: async p => { await rewinds(p); await syncs(p.world, undefined, p.a, p.b); }, texts: ['first'], settles: ['X | root | first kb'],
    },
    {
        name: 'on A, then on to the length it had, B plays on', start: ['first', 'second'],
        run: async p => { await rewinds(p); await p.a.play('X', 'a2'); p.world.tick(); await turn(p, p.b, 'b3'); await syncs(p.world, undefined, p.a); },
        texts: ['first', 'second', 'a2', 'b3'], settles: ['X (copy) | root | first a2 kb', 'X | root | first second b3 kb'],
    },
    {
        name: 'the same on both, no copy', start: ['first', 'second'],
        run: async p => { await rewinds(p); await p.b.rewind('X'); p.world.tick(); await syncs(p.world, undefined, p.a, p.b); }, texts: ['first'], settles: ['X | root | first kb'],
    },
    {
        name: 'on A, B renames, no copy', start: ['first', 'second'],
        run: async p => { await rewinds(p); await p.b.rename('X', 'new'); p.world.tick(); await syncs(p.world, undefined, p.b, p.a); }, texts: ['first'], settles: ['new | root | first kb'],
    },
    {
        name: 'A empties the Book, B plays on', start: ['first', 'second'],
        run: async p => { await rewinds(p, 2); await turn(p, p.b, 'b3'); await syncs(p.world, undefined, p.a); },
        texts: ['first', 'second', 'b3'], settles: ['X (copy) | root | kb', 'X | root | first second b3 kb'],
    },
    {
        name: 'A deletes the KB file, B plays on',
        run: async p => { await p.a.change('X', book => { book.files = []; }); p.world.tick(); await turn(p, p.b, 'b2'); await syncs(p.world, undefined, p.a); },
        texts: ['first', 'b2'], settles: ['X (copy) | root | first', 'X | root | first b2 kb'],
    },
    {
        name: 'on A, which only pulls, B plays on', options: { a: PULL }, start: ['first', 'second'],
        run: async p => { await rewinds(p); await turn(p, p.b, 'b3'); await syncs(p.world, undefined, p.a); },
        texts: ['first', 'second', 'b3'], settles: ['X (copy) | root | first kb', 'X | root | first second b3 kb'],
    },
    {
        name: 'on A, which only pushes, B plays on: left on both sides', options: { a: PUSH }, start: ['first', 'second'],
        run: async p => {
            await rewinds(p);
            await turn(p, p.b, 'b3');
            await syncs(p.world, undefined, p.a);
            expect([p.a.notices, p.a.texts('X'), textsOf(p.cloud.book('X')!)]).toEqual([
                [{ bookId: 'X', name: 'X', outcome: 'left' }], ['first', 'kb'], ['first', 'second', 'b3', 'kb'],
            ]);
        },
        texts: ['first', 'second', 'b3'], settles: ['X (copy) | root | first kb', 'X | root | first second b3 kb'],
    },
    {
        name: 'on A, B plays on, A has no baseline: the fuller version stays', start: ['first', 'second'],
        run: async p => { await rewinds(p); await turn(p, p.b, 'b3'); p.a.forgetBaselines(); await p.a.runSync(); },
        texts: ['first', 'second', 'b3'], settles: ['X | root | first second b3 kb'],
    },
];

describe('Books on several devices', () => {
    beforeEach(() => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
    });

    afterEach(() => vi.restoreAllMocks());

    describe.each(SEQUENCES.map(s => [s.name, s] as const))('%s', (_name, sequence) => {
        it('loses nothing', async () => {
            const pair = await start(sequence, false);

            await sequence.run(pair);

            expect(pair.world.lost(sequence.texts)).toEqual([]);
            expect([...pair.a.errors, ...pair.b.errors]).toEqual([]);
            sequence.check?.(pair);
        });

        it(`loses ${sequence.lostByOldBuilds.join(', ') || 'nothing'} where every build only compares times`, async () => {
            const pair = await start(sequence, true);

            await sequence.run(pair);

            expect(pair.world.lost(sequence.texts)).toEqual(sequence.lostByOldBuilds);
        });
    });

    describe.each([
        ['a name and Collection changed while another device goes on', RELABELLED],
        ['a rewind', REWOUND],
    ])('%s', (_what, sequences) => {
        beforeEach(() => {
            let random = 0;
            vi.spyOn(Math, 'random').mockImplementation(() => (random = (random + 0.37) % 1));
        });

        it.each(sequences.map(s => [s.name, s] as const))('%s', async (_name, sequence) => {
            const pair = await start(sequence, false);

            await sequence.run(pair);
            expect(pair.world.lost(sequence.texts)).toEqual([]);

            const { world } = pair;
            expect(await settle(world)).toEqual([...world.devices, world.cloud].map(() => sequence.settles));
            expect(world.lost(sequence.texts)).toEqual([]);
            expect(world.devices.flatMap(d => d.errors)).toEqual(sequence.errors ?? []);
        });
    });

    describe.each(CHANGED_BY_LOADING)('a Book opened and saved on A, which changes %s', (_what, message) => {
        it.each(['a', 'b'] as const)('takes B\'s turn under the name A gives it, without a copy, %s syncing first', async first => {
            const p = await start({}, false);
            await opensOnA(p, message);
            await relabels(p);
            await p.b.play('X', 'b2');
            p.world.tick();

            await syncs(p.world, undefined, p[first], p[first === 'a' ? 'b' : 'a']);

            for (const books of await settle(p.world)) expect(books).toEqual([expect.stringMatching(/^new \| f \| .*first b2 kb$/)]);
        });

        it.each<[string, (a: SyncDevice) => Promise<void>, string[]]>([
            ['A edits a file', a => a.editFile('X', 'fact'), ['first', 'b2', 'kb', 'fact']],
            ['A rewinds', a => a.rewind('X'), ['first', 'b2', 'kb']],
        ])('keeps both versions when %s besides and B plays on', async (_change, change, texts) => {
            const p = await start({}, false);
            await opensOnA(p, message);
            await change(p.a);
            p.world.tick();
            await turn(p, p.b, 'b2');
            await syncs(p.world, undefined, p.a);

            expect(p.a.notices.map(n => n.outcome)).toEqual(['kept']);
            for (const books of await settle(p.world)) expect(books).toHaveLength(2);
            expect(p.world.lost(texts)).toEqual([]);
        });
    });

    describe('the open Book', () => {
        it('goes on in the copy when both sides changed it, and the next turn goes there', async () => {
            const p = await start(SEQUENCES[0], false);
            await p.b.open('X');
            await turn(p, p.a, 'a2');
            await turn(p, p.b, 'b2');

            const [copy] = p.b.copies();
            expect(p.b.session.currentBookId()).toBe(copy.id);
            expect(p.b.sync.remoteUpdateAvailable()).toBeNull();

            await p.b.play(copy.id, 'b3');
            for (const device of [p.b, p.a]) await device.runSync();
            for (const device of [p.a, p.b]) {
                expect(device.texts('X')).toEqual(['first', 'a2', 'kb']);
                expect(device.texts(copy.id)).toEqual(['first', 'b2', 'b3', 'kb']);
            }
        });

        it('goes on in the copy when it was deleted elsewhere with a turn not uploaded, no other Book opening', async () => {
            const p = await start(SEQUENCES[0], false);
            await p.a.create('other', ['elsewhere']);
            await p.a.open('X');
            await p.a.play('X', 'a2');
            p.world.tick();
            await p.b.remove('X');
            await p.b.runSync();
            await p.a.runSync();

            expect(p.a.session.currentBookId()).toBe(p.a.copies()[0].id);
            expect(p.a.books.has('X')).toBe(false);
        });

        it('is offered the cloud version when only the cloud changed, and gives way to another Book when deleted elsewhere', async () => {
            const p = await start(SEQUENCES[0], false);
            await p.a.create('other', ['elsewhere']);
            await p.b.open('X');
            await turn(p, p.a, 'a2');
            await p.b.runSync();

            expect(p.b.sync.remoteUpdateAvailable()).toMatchObject({ bookId: 'X' });
            expect(p.b.session.currentBookId()).toBe('X');

            await p.a.remove('X');
            await p.a.runSync();
            await p.b.runSync();
            expect(p.b.session.currentBookId()).toBe('other');
            expect(copiesOf(p.a, p.b)).toEqual([]);
        });

        it.each<SyncDirection>(['two-way', 'pull-only'])('stays while a dialog is open, though deleted elsewhere, and goes with a later sync, %s', async direction => {
            const p = await start(SEQUENCES[0], false);
            await p.b.create('other', ['here']);
            await p.b.open('X');
            await p.a.remove('X');
            await p.a.runSync();
            p.b.dialogOpen = true;

            await p.b.runSync(direction);
            expect([p.b.session.currentBookId(), p.b.texts('X'), p.a.cloud.book('X')]).toEqual(['X', ['first', 'kb'], undefined]);

            p.b.dialogOpen = false;
            await p.b.runSync(direction);
            expect([p.b.session.currentBookId(), p.b.books.has('X')]).toEqual(['other', false]);
        });

        it('stays while a dialog opened after the sync deleted it is open, and goes with the first sync after that', async () => {
            const p = await start(SEQUENCES[0], false);
            await p.b.open('X');
            await p.a.create('other', ['elsewhere']);
            await p.a.remove('X');
            await p.a.runSync();
            p.cloud.beforeRead = async () => { p.b.dialogOpen = true; };

            for (let i = 0; i < 2; i++) {
                await p.b.runSync();
                expect([p.b.session.currentBookId(), p.b.books.has('X')]).toEqual(['X', false]);
            }

            p.b.dialogOpen = false;
            await p.b.runSync();
            expect(p.b.session.currentBookId()).toBe('other');
        });

        it('stays when it was deleted in another tab here, and its next turn makes a copy of all of it', async () => {
            const p = await start(SEQUENCES[0], false);
            await p.a.create('other', ['here']);
            await p.a.open('X');
            p.a.type('stopped');
            await p.a.remove('X');

            for (let i = 0; i < 2; i++) await p.a.runSync();
            expect(p.a.session.currentBookId()).toBe('X');

            await p.a.play('X', 'next');
            const copyId = p.a.session.currentBookId()!;
            expect(copyId).not.toBe('X');
            expect(p.a.texts(copyId)).toEqual(['first', 'stopped', 'next', 'kb']);
        });

        it('goes on in the copy while in use when it was deleted elsewhere with a turn not uploaded', async () => {
            const p = await start(SEQUENCES[0], false);
            await p.a.open('X');
            await p.a.play('X', 'a2');
            p.world.tick();
            await p.b.remove('X');
            await p.b.runSync();
            p.a.dialogOpen = true;

            await p.a.runSync();

            expect([p.a.session.currentBookId(), p.a.books.has('X')]).toEqual([p.a.copies()[0].id, false]);
        });
    });

    describe('the first sync after an upgrade', () => {
        it('keeps both versions of a Book changed on two old builds, and later ones settle on them', async () => {
            const p = await start({ ...SEQUENCES[0], options: { a: { old: true }, b: { old: true } } }, false);
            await turn(p, p.a, 'a2');
            await p.b.play('X', 'b2');
            for (const device of [p.a, p.b]) device.start();
            for (const device of [p.b, p.a, p.b, p.a]) await device.runSync();

            expect(p.world.lost(['first', 'a2', 'b2'])).toEqual([]);
            for (const device of [p.a, p.b]) expect([device.texts('X'), copiesOf(device)]).toEqual([['first', 'a2', 'kb'], [['first', 'b2', 'kb']]]);
        });

        it('makes no copy of a Book that only went on, on either side', async () => {
            const p = await start({ ...SEQUENCES[0], options: { a: { old: true }, b: { old: true } } }, false);
            await turn(p, p.a, 'a2');
            for (const device of [p.a, p.b]) device.start();
            for (const device of [p.b, p.a]) await device.runSync();

            expect([p.a.texts('X'), p.b.texts('X')]).toEqual([['first', 'a2', 'kb'], ['first', 'a2', 'kb']]);
            expect([...copiesOf(p.a, p.b), ...keptOf(p.a, p.b)]).toEqual([]);
        });

        it('keeps the cloud version once on a push-only device whose last answer was regenerated, then uploads as before (S8b)', async () => {
            const p = await start({ ...SEQUENCES[0], options: { a: { old: true, direction: 'push-only' } } }, false);
            await p.a.regenerate('X', 'again');
            await p.a.editFile('X', 'fact');
            p.a.start();
            await p.a.runSync();
            p.world.tick();
            await turn(p, p.a, 'a2');

            expect(textsOf(p.cloud.book('X')!)).toEqual(['again', 'a2', 'kb', 'fact']);
            expect(keptOf(p.a)).toEqual([['first', 'kb']]);
            expect(p.a.notices).toEqual([]);
        });

        it('keeps the cloud version not seen of a Book the old build deleted, and deletes it', async () => {
            const p = await start({ ...SEQUENCES[0], options: { a: { old: true }, b: { old: true } } }, false);
            await turn(p, p.a, 'a2');
            p.a.books.clear();
            p.world.tick();
            await p.b.remove('X');
            for (const device of [p.a, p.b]) device.start();
            for (const device of [p.b, p.a]) await device.runSync();

            expect([p.a.books.size, p.b.books.size, p.cloud.books()]).toEqual([0, 0, []]);
            expect(keptOf(p.b)).toEqual([['first', 'a2', 'kb']]);
        });

        it('keeps the version of a Book deleted elsewhere', async () => {
            const p = await start({ ...SEQUENCES[0], options: { a: { old: true } } }, false);
            await p.a.play('X', 'a2');
            p.a.start();
            p.world.tick();
            await p.b.remove('X');
            await p.b.runSync();
            await p.a.runSync();

            expect(p.a.books.size).toBe(0);
            expect(keptOf(p.a)).toEqual([['first', 'a2', 'kb']]);
        });
    });

    describe('an app stopped after a write and before its baseline', () => {
        it('goes on after an upload whose answer was lost, making no copy', async () => {
            const p = await start({ ...SEQUENCES[0], options: { a: { direction: 'push-only' } } }, false);
            await p.a.play('X', 'a2');
            p.cloud.afterWrite = async () => { throw new Error('connection lost'); };
            await p.a.runSync();
            p.cloud.afterWrite = null;
            p.world.tick();
            for (const text of ['a3', 'a4']) await turn(p, p.a, text);

            expect(textsOf(p.cloud.book('X')!)).toEqual(['first', 'a2', 'a3', 'a4', 'kb']);
            expect([p.a.notices, p.a.copies(), p.a.everKept]).toEqual([[], [], []]);
        });

        it('takes the version it had downloaded for matched, and makes one copy of a conflict it had settled', async () => {
            const p = await start(SEQUENCES[0], false);
            await turn(p, p.a, 'a2');
            p.b.kv.losesBaselines = true;
            await p.b.runSync();
            p.b.kv.losesBaselines = false;
            expect(p.b.baseline('X')!.local).not.toBe(p.b.book('X').lastActiveAt);
            await p.b.runSync();
            expect(p.b.baseline('X')!.local).toBe(p.b.book('X').lastActiveAt);

            await p.b.play('X', 'b3');
            p.world.tick();
            await turn(p, p.a, 'a3');
            p.b.kv.losesBaselines = true;
            await p.b.runSync();
            p.b.kv.losesBaselines = false;
            for (const device of [p.b, p.a, p.b]) await device.runSync();

            expect(p.world.lost(['a2', 'a3', 'b3'])).toEqual([]);
            expect(copiesOf(p.a)).toEqual([['first', 'a2', 'b3', 'kb']]);
            expect(keptOf(p.a, p.b)).toEqual([]);
        });
    });

    it('a conflict copy deleted elsewhere goes here too, unless this device played on in it', async () => {
        for (const playedOn of [false, true]) {
            const p = await start(SEQUENCES[0], false);
            await turn(p, p.a, 'a2');
            await turn(p, p.b, 'b2');
            await p.a.runSync();
            const [copy] = p.b.copies();
            expect(p.b.baseline(copy.id)).toEqual({ local: copy.lastActiveAt, remote: copy.lastActiveAt });
            if (playedOn) await p.b.play(copy.id, 'b3');
            p.world.tick();
            await p.a.remove(copy.id);
            await p.a.runSync();
            await p.b.runSync();

            expect(p.b.books.has(copy.id)).toBe(false);
            expect(copiesOf(p.b)).toEqual(playedOn ? [['first', 'b2', 'b3', 'kb']] : []);
        }
    });

    describe('a Book deleted elsewhere whose version here matched the cloud once and is nowhere else', () => {
        type Turns = (pair: Pair) => Promise<void>;
        /** A uploads between B's listing and B's upload, which replaces A's. */
        const raced: Turns = async p => {
            await p.a.play('X', 'a2');
            p.world.tick();
            await p.b.play('X', 'b2');
            p.cloud.beforeWrite = async () => { p.cloud.beforeWrite = null; await p.a.runSync(); };
            await p.b.runSync();
        };
        const deletedBy = (name: 'a' | 'b'): Turns => async p => {
            p.world.tick();
            await p[name].remove('X');
            await p[name].runSync();
            p.world.tick();
        };

        it.each<[string, DeviceOptions, readonly Turns[], 'a' | 'b', readonly string[]]>([
            ['P1: a push-only B uploads it again after the deletion', { direction: 'push-only' }, [
                async p => { await p.b.play('X', 'b2'); }, deletedBy('a'), async p => { await p.b.runSync(); await p.b.runSync('two-way'); },
            ], 'b', ['first', 'b2', 'kb']],
            ['P2: a push-only B took its own version for the matched one after an upgrade', { direction: 'push-only', old: true }, [
                async p => { await p.b.play('X', 'b2'); p.world.tick(); await turn(p, p.a, 'a2'); p.b.start(); await p.b.runSync(); },
                deletedBy('a'), async p => { await p.b.runSync('two-way'); },
            ], 'b', ['first', 'b2', 'kb']],
            ['P3: B\'s upload replaced it unseen', {}, [raced, deletedBy('b'), async p => { await p.a.runSync(); }], 'a', ['first', 'a2', 'kb']],
            ['P4: an old build replaced it', { old: true }, [
                async p => { await turn(p, p.a, 'a2'); await turn(p, p.b, 'b2'); }, deletedBy('b'), async p => { await p.a.runSync(); },
            ], 'a', ['first', 'a2', 'kb']],
            ['P5: B filled an emptied cloud again', {}, [
                async p => { await turn(p, p.a, 'a2'); p.cloud.files.clear(); await turn(p, p.b, 'b2'); }, deletedBy('b'), async p => { await p.a.runSync(); },
            ], 'a', ['first', 'a2', 'kb']],
        ])('stays among the kept versions. %s', async (_name, b, steps, holder, version) => {
            const p = await start({ ...SEQUENCES[0], options: { b } }, false);

            for (const step of steps) await step(p);

            expect(p[holder].books.has('X')).toBe(false);
            expect([...p[holder].kept.values()].map(k => textsOf(k.book))).toEqual([version]);
        });
    });

    describe('a version an old build uploads after another device deleted the Book, dated before the deletion', () => {
        it.each<[string, DeviceOptions, boolean, (b: SyncDevice, when: 'before' | 'after') => Promise<void>, readonly string[]]>([
            ['played before the deletion', {}, false, async (b, when) => { if (when === 'before') await b.play('X', 'b2'); }, ['first', 'b2', 'kb']],
            ['played before it, the removal in the cloud failing at first', {}, true, async (b, when) => { if (when === 'before') await b.play('X', 'b2'); }, ['first', 'b2', 'kb']],
            ['its answer regenerated after it, on a slower clock', { skew: -100 }, false, async (b, when) => { if (when === 'after') await b.regenerate('X', 'b2'); }, ['b2', 'kb']],
        ])('is kept on the device that removes it from the cloud: %s', async (_name, options, removalFails, play, version) => {
            const p = await start({ ...SEQUENCES[0], options: { b: { ...options, old: true } } }, false);
            await play(p.b, 'before');
            p.world.tick();
            await p.a.remove('X');
            if (removalFails) vi.spyOn(p.cloud, 'remove').mockRejectedValueOnce(new Error('offline'));
            await p.a.runSync('push-only');
            p.world.tick();
            await play(p.b, 'after');
            await p.b.runSync('push-only');
            await p.b.runSync('pull-only');
            expect([p.b.books.size, p.cloud.books().map(textsOf)]).toEqual([0, [version]]);

            await p.a.runSync();

            expect([p.a.books.size, p.cloud.books(), p.a.pending.read('book')]).toEqual([0, [], []]);
            expect([...p.a.kept.values()].map(k => [k.side, textsOf(k.book)])).toEqual([['remote', version]]);
        });
    });

    it.each<[string, boolean]>([['a pull-only sync', true], ['a two-way sync whose tombstone fails', false]])(
        'a deletion waiting while the cloud was empty keeps the older version filled in since before it removes it, after %s', async (_name, pullOnly) => {
            const p = await start({ ...SEQUENCES[0], options: { b: { old: true } } }, false);
            await p.b.play('X', 'b2');
            p.world.tick();
            await p.a.remove('X');
            p.cloud.files.clear();
            const write = p.cloud.write.bind(p.cloud);
            const refusing = vi.spyOn(p.cloud, 'write').mockImplementation(async (path, text, meta) => {
                if (path.startsWith('tombstones/')) throw new Error('offline');
                await write(path, text, meta);
            });
            await p.a.runSync(pullOnly ? 'pull-only' : 'two-way');
            refusing.mockRestore();
            expect(p.a.pending.read('book')).toHaveLength(1);
            await p.b.runSync('push-only');
            for (const device of [p.a, p.b]) await device.runSync();

            expect([p.a.books.size, p.b.books.size, p.cloud.books()]).toEqual([0, 0, []]);
            expect(keptOf(p.a)).toEqual([['first', 'b2', 'kb']]);
        },
    );

    it('a deletion waiting while the Books were gone from the cloud still spares a version not seen', async () => {
        const p = await start({ ...SEQUENCES[0], options: { b: { old: true } } }, false);
        await p.b.play('X', 'b2');
        p.world.tick();
        await p.a.remove('X');
        for (const path of [...p.cloud.files.keys()]) if (path !== LOCATION_KEY) p.cloud.files.delete(path);
        await p.a.runSync('pull-only');
        await p.b.runSync('push-only');
        for (const device of [p.a, p.b]) await device.runSync();

        for (const device of [p.a, p.b]) expect(device.texts('X')).toEqual(['first', 'b2', 'kb']);
    });

    describe('a Book deleted on this device', () => {
        it('S15: goes everywhere though the clock of the device that played it last is ahead', async () => {
            const p = await start({ ...SEQUENCES[0], options: { a: { skew: 500 } } }, false);
            const played = p.a.book('X').lastActiveAt;
            await p.b.remove('X');
            for (const device of [p.b, p.a, p.b]) await device.runSync();

            expect([p.a.books.size, p.b.books.size, p.cloud.books()]).toEqual([0, 0, []]);
            expect([...p.cloud.files.keys()].filter(path => path.startsWith('tombstones/'))).toEqual([`tombstones/books/X/${played}`]);
        });

        it.each([[true, ['first', 'a2', 'kb']], [false, undefined]])(
            'S16: comes back under pull-only; a later two-way sync carries the deletion out, sparing a turn played since (%s)', async (played, left) => {
                const p = await start(SEQUENCES[0], false);
                await p.a.remove('X');
                await p.a.runSync('pull-only');
                expect(p.a.texts('X')).toEqual(['first', 'kb']);
                p.world.tick();
                if (played) await p.a.play('X', 'a2');
                for (const device of [p.a, p.a, p.b, p.a]) await device.runSync();

                for (const device of [p.a, p.b]) expect(device.books.has('X') ? device.texts('X') : undefined).toEqual(left);
            },
        );

        it('stays when a pull-only sync brings a version it had not seen, as the next two-way sync leaves it', async () => {
            const p = await start(SEQUENCES[0], false);
            await p.a.remove('X');
            p.world.tick();
            await turn(p, p.b, 'b2');
            await p.a.runSync('pull-only');
            expect(p.a.pending.read('book')).toEqual([]);
            for (const device of [p.a, p.b, p.a]) await device.runSync();

            for (const device of [p.a, p.b]) expect(device.texts('X')).toEqual(['first', 'b2', 'kb']);
        });
    });

    it('a pull-only conflict copy is uploaded by the first two-way sync', async () => {
        const p = await start({ ...SEQUENCES[0], options: { b: { direction: 'pull-only' } } }, false);
        await turn(p, p.a, 'a2');
        await turn(p, p.b, 'b2');
        expect(p.cloud.books()).toHaveLength(1);
        await p.b.runSync('two-way');
        expect(p.cloud.books().map(textsOf)).toEqual([['first', 'a2', 'kb'], ['first', 'b2', 'kb']]);
    });

    it('S17: a forced upload of an older version reaches a device that did not change the Book, which keeps its own', async () => {
        const p = await start(SEQUENCES[0], false);
        await turn(p, p.b, 'b2');
        await p.a.act(() => p.a.sync.forcePushAll({ skipSnapshot: true }));
        await p.b.runSync();

        expect(p.b.texts('X')).toEqual(['first', 'kb']);
        expect(keptOf(p.b)).toEqual([['first', 'b2', 'kb']]);
        expect(p.a.baseline('X')).toEqual({ local: p.a.book('X').lastActiveAt, remote: p.a.book('X').lastActiveAt });
    });

    it('a forced download replaces the Book and its baseline', async () => {
        const p = await start(SEQUENCES[0], false);
        await turn(p, p.a, 'a2');
        p.b.put({ ...p.b.book('X'), id: 'only here' });
        p.b.setBaseline('only here', { local: 1, remote: 1 });
        await p.b.play('X', 'b2');
        await p.b.act(() => p.b.sync.forcePullAll({ skipSnapshot: true }));

        const time = p.a.book('X').lastActiveAt;
        expect(p.b.texts('X')).toEqual(['first', 'a2', 'kb']);
        expect([p.b.baseline('X'), p.b.baseline('only here')]).toEqual([{ local: time, remote: time }, undefined]);
    });

    it.each([false, true])('S20: a Book handed back and forth between clocks 600 apart (old builds: %s) never forks', async old => {
        const world = new SyncWorld();
        const a = world.device('A', { skew: 600, old });
        const b = world.device('B', { old });
        await a.create('X', ['first']);
        await a.runSync();
        const texts: string[] = [];
        for (let round = 0; round < 10; round++) for (const device of [b, a]) {
            world.tick();
            await device.runSync();
            texts.push(`${device.name}${round}`);
            await device.play('X', texts[texts.length - 1]);
            world.tick();
            await device.runSync();
        }

        expect(world.lost(texts)).toHaveLength(old ? 10 : 0);
        if (!old) expect([...copiesOf(a, b), ...keptOf(a, b)]).toEqual([]);
    });

    it('S21: an answer regenerated elsewhere again and again makes no copies and fills only the kept versions\' own limit', async () => {
        const p = await start(SEQUENCES[0], false);
        for (let round = 0; round < 10; round++) {
            await p.a.regenerate('X', `r${round}`);
            await p.a.runSync();
            await p.b.runSync();
            p.world.tick();
        }

        expect([p.b.texts('X'), copiesOf(p.a, p.b), p.b.kept.size, p.a.kept.size]).toEqual([['r9', 'kb'], [], 3, 0]);
    });

    it('S22: a push-only and a two-way device that both play leave the Book as it is, until a two-way sync keeps both', async () => {
        const p = await start({ ...SEQUENCES[0], options: { a: { direction: 'push-only' } } }, false);
        const texts = ['first'];
        for (let round = 0; round < 10; round++) {
            texts.push(`a${round}`, `b${round}`);
            await turn(p, p.a, `a${round}`);
            await p.b.runSync();
            await turn(p, p.b, `b${round}`);
        }
        expect(p.world.lost(texts)).toEqual([]);
        expect(new Set(p.a.notices.map(n => n.outcome))).toEqual(new Set(['left']));

        await p.a.runSync('two-way');
        await p.b.runSync();
        expect(p.world.lost(texts)).toEqual([]);
        expect(p.a.notices.filter(n => n.outcome !== 'left').map(n => n.outcome)).toEqual(['kept']);
    });

    it('an old build in between loses only what it alone had', async () => {
        const p = await start({ ...SEQUENCES[0], options: { b: { old: true } } }, false);
        await p.b.play('X', 'b2');
        p.world.tick();
        await turn(p, p.a, 'a2');
        await p.b.runSync();
        await turn(p, p.b, 'b3');
        await p.a.runSync();

        expect(p.world.lost(['first', 'a2', 'b2', 'b3'])).toEqual(['b2']);
        expect(p.a.texts('X')).toEqual(['first', 'a2', 'b3', 'kb']);
    });

    describe('sequences drawn at random, the open Book of each device among them', () => {
        /** Repeatable numbers in [0, 1). */
        function numbers(seed: number): () => number {
            let state = seed;
            return () => {
                state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
                return state / 0x80000000;
            };
        }

        const MIXED: readonly SyncDirection[] = ['two-way', 'pull-only', 'push-only'];
        it.each<[string, readonly DeviceOptions[]]>([
            ['two-way', [{}, {}, {}]],
            ['two-way, clocks apart', [{ skew: 101 }, {}, { skew: -103 }]],
            ['each its own direction', MIXED.map(direction => ({ direction }))],
        ])('lose nothing: %s', async (_name, options) => {
            for (let seed = 1; seed <= 25; seed++) {
                const next = numbers(seed);
                const world = new SyncWorld();
                const devices = options.map((o, i) => world.device(`D${i}`, o));
                await devices[0].create('X', ['first']);
                for (const device of devices) await device.runSync('two-way');
                const alive = new Set(['first']);
                for (let step = 0; step < 30; step++) {
                    world.tick(5);
                    const device = devices[Math.floor(next() * devices.length)];
                    const ids = [...device.books.keys()];
                    if (ids.length === 0) {
                        await device.runSync();
                        continue;
                    }
                    const id = ids[Math.floor(next() * ids.length)];
                    const what = next();
                    const text = `t${step}`;
                    if (what < 0.4) {
                        await device.play(id, text);
                        alive.add(text);
                    } else if (what < 0.5) {
                        await device.editFile(id, text);
                        alive.add(text);
                    } else if (what < 0.55) {
                        await device.open(id);
                    } else if (what < 0.6 && device.session.currentBookId() !== id) {
                        for (const gone of device.texts(id)) alive.delete(gone);
                        await device.remove(id);
                    } else {
                        await device.runSync();
                    }
                    expect([seed, step, world.lost(alive)]).toEqual([seed, step, []]);
                }
            }
        });
    });
});
