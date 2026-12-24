import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book, ChatMessage } from '../../models/types';
import { SyncWorld, buildBook, textsOf, type FakeBlobStore, type SyncDevice } from '../../testing/sync-devices';
import { markOf } from './book-containment';
import { LOCATION_KEY } from './layout/sync-paths';
import { SyncBackendResolver } from './sync-backend-resolver.service';
import { SyncBaselineStore, UNJUDGED_REMOTE, UNSEEN_REMOTE, type BookBaseline } from './sync-baseline.store';
import { SyncReconciler } from './sync-reconciler.service';
import type { SyncDirection } from './sync.types';

const message = (text: string): ChatMessage => ({ id: `id-${text}`, role: 'model', content: text });
const version = (lastActiveAt: number, ...texts: string[]): Book => buildBook('X', { lastActiveAt, messages: texts.map(message) });

/** What a sync did to a Book both sides hold. */
type Outcome =
    | 'nothing' | 'matched' | 'uploaded' | 'downloaded' | 'downloaded, own version kept' | 'cloud version kept, uploaded' | 'copied' | 'copied here only' | 'left'
    /** Nothing moved; this device's own version is recorded, the cloud's as not judged. */
    | 'own assumed';

interface Row {
    readonly situation: string;
    readonly here: Book;
    readonly cloud: Book;
    readonly outcomes: Readonly<Record<SyncDirection, Outcome>>;
}

const outcomes = (twoWay: Outcome, pullOnly: Outcome, pushOnly: Outcome): Row['outcomes'] => (
    { 'two-way': twoWay, 'pull-only': pullOnly, 'push-only': pushOnly }
);

const DIRECTIONS: readonly SyncDirection[] = ['two-way', 'pull-only', 'push-only'];
const cells = (rows: readonly Row[]) => rows.flatMap(row => DIRECTIONS.map(direction => [row.situation, direction, row.outcomes[direction], row] as const));

describe('SyncReconciler over a Book both sides hold', () => {
    let world: SyncWorld;
    let device: SyncDevice;
    let cloud: FakeBlobStore;

    beforeEach(() => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        world = new SyncWorld();
        device = world.device('A');
        cloud = world.cloud;
    });

    afterEach(() => vi.restoreAllMocks());

    const keptHere = () => [...device.kept.values()].map(k => [k.side, textsOf(k.book)]);

    /** Runs `sync` as an app that stops after the first write to the Books or the kept versions of this device. */
    async function stoppedAfterOneWrite(sync: () => Promise<unknown>): Promise<void> {
        let writes = 0;
        const count = () => { if (++writes > 1) throw new Error('stopped'); };
        const { books, kept } = device;
        const [setBook, deleteBook, setKept] = [books.set, books.delete, kept.set];
        const spies = [
            vi.spyOn(books, 'set').mockImplementation((id, book) => { count(); return setBook.call(books, id, book); }),
            vi.spyOn(books, 'delete').mockImplementation(id => { count(); return deleteBook.call(books, id); }),
            vi.spyOn(kept, 'set').mockImplementation((key, backup) => { count(); return setKept.call(kept, key, backup); }),
        ];
        await sync();
        for (const spy of spies) spy.mockRestore();
    }

    async function expectOutcome(outcome: Outcome, { here, cloud: there }: Row, known: BookBaseline | undefined, direction: SyncDirection): Promise<void> {
        device.put(here);
        cloud.putBook(there);
        if (known) device.setBaseline('X', known);

        const report = await device.runSync(direction);

        const taken = { local: there.lastActiveAt, remote: there.lastActiveAt };
        const sent = { local: here.lastActiveAt, remote: here.lastActiveAt };
        const state = {
            here: device.texts('X'), cloud: textsOf(cloud.book('X')!), copies: device.copies().map(textsOf),
            copiesInCloud: cloud.books().filter(b => b.id !== 'X').map(textsOf), kept: device.everKept.map(k => [k.side, textsOf(k.book)]), baseline: device.baseline('X'),
        };
        const unmoved = { here: textsOf(here), cloud: textsOf(there), copies: [], copiesInCloud: [], kept: [], baseline: known && { local: known.local, remote: known.remote } };
        expect(report.errors).toEqual([]);
        expect(state).toEqual({
            'nothing': unmoved,
            'left': unmoved,
            'matched': { ...unmoved, baseline: taken },
            'own assumed': { ...unmoved, baseline: { local: here.lastActiveAt, remote: UNJUDGED_REMOTE } },
            'uploaded': { ...unmoved, cloud: textsOf(here), baseline: sent },
            'cloud version kept, uploaded': { ...unmoved, cloud: textsOf(here), kept: [['remote', textsOf(there)]], baseline: sent },
            'downloaded': { ...unmoved, here: textsOf(there), baseline: taken },
            'downloaded, own version kept': { ...unmoved, here: textsOf(there), kept: [['local', textsOf(here)]], baseline: taken },
            'copied': { ...unmoved, here: textsOf(there), copies: [textsOf(here)], copiesInCloud: [textsOf(here)], baseline: taken },
            'copied here only': { ...unmoved, here: textsOf(there), copies: [textsOf(here)], baseline: taken },
        }[outcome]);
        expect(report.conflicts.map(c => c.outcome)).toEqual(outcome === 'left' ? ['left'] : outcome.startsWith('copied') ? ['kept'] : []);
        expect(world.lost([...textsOf(here), ...textsOf(there)])).toEqual([]);
    }

    describe('with a baseline, whatever the clocks say', () => {
        const known: BookBaseline = { local: 500, remote: 300 };
        const rows: Row[] = [
            { situation: 'same time', here: version(700, 'a'), cloud: version(700, 'a'), outcomes: outcomes('matched', 'matched', 'matched') },
            { situation: 'neither changed', here: version(500, 'a', 'b'), cloud: version(300, 'a'), outcomes: outcomes('nothing', 'nothing', 'nothing') },
            ...[100, 900].flatMap((time): Row[] => [
                { situation: `only this device changed, at ${time}`, here: version(time, 'a', 'b'), cloud: version(300, 'a'), outcomes: outcomes('uploaded', 'nothing', 'uploaded') },
                {
                    situation: `only the cloud changed, at ${time}, and has all of this device's`,
                    here: version(500, 'a'), cloud: version(time, 'a', 'c'), outcomes: outcomes('downloaded', 'downloaded', 'nothing'),
                },
                {
                    situation: `only the cloud changed, at ${time}, and lacks a part`,
                    here: version(500, 'a', 'b'), cloud: version(time, 'a', 'c'), outcomes: outcomes('downloaded, own version kept', 'downloaded, own version kept', 'nothing'),
                },
            ]),
            ...[[600, 900], [900, 600]].flatMap(([mine, theirs]): Row[] => [
                { situation: `both changed, at ${mine} and ${theirs}, this one has all`, here: version(mine, 'a', 'c', 'b'), cloud: version(theirs, 'a', 'c'), outcomes: outcomes('uploaded', 'nothing', 'uploaded') },
                { situation: `both changed, at ${mine} and ${theirs}, the cloud has all`, here: version(mine, 'a'), cloud: version(theirs, 'a', 'c'), outcomes: outcomes('downloaded', 'downloaded', 'nothing') },
                { situation: `both changed, at ${mine} and ${theirs}, neither has all`, here: version(mine, 'a', 'b'), cloud: version(theirs, 'a', 'c'), outcomes: outcomes('copied', 'copied here only', 'left') },
            ]),
        ];

        it.each(cells(rows))('%s, %s: %s', async (_situation, direction, outcome, row) => {
            await expectOutcome(outcome, row, known, direction);
        });
    });

    describe('without a baseline', () => {
        const rows: Row[] = [
            { situation: 'same time', here: version(700, 'a'), cloud: version(700, 'a'), outcomes: outcomes('matched', 'matched', 'matched') },
            { situation: 'this one has all and is newer', here: version(900, 'a', 'b'), cloud: version(600, 'a'), outcomes: outcomes('uploaded', 'nothing', 'uploaded') },
            { situation: 'this one has all and is older', here: version(600, 'a', 'b'), cloud: version(900, 'a'), outcomes: outcomes('uploaded', 'nothing', 'own assumed') },
            { situation: 'the cloud has all and is newer', here: version(600, 'a'), cloud: version(900, 'a', 'c'), outcomes: outcomes('downloaded', 'downloaded', 'own assumed') },
            { situation: 'the cloud has all and is older', here: version(900, 'a'), cloud: version(600, 'a', 'c'), outcomes: outcomes('downloaded', 'downloaded', 'cloud version kept, uploaded') },
            { situation: 'neither has all, this one newer', here: version(900, 'a', 'b'), cloud: version(600, 'a', 'c'), outcomes: outcomes('copied', 'copied here only', 'cloud version kept, uploaded') },
            { situation: 'neither has all, the cloud newer', here: version(600, 'a', 'b'), cloud: version(900, 'a', 'c'), outcomes: outcomes('copied', 'copied here only', 'own assumed') },
            { situation: 'both have the same content, this one newer', here: version(900, 'a'), cloud: version(600, 'a'), outcomes: outcomes('uploaded', 'downloaded', 'uploaded') },
            { situation: 'both have the same content, the cloud newer', here: version(600, 'a'), cloud: version(900, 'a'), outcomes: outcomes('downloaded', 'downloaded', 'own assumed') },
        ];

        it.each(cells(rows))('%s, %s: %s', async (_situation, direction, outcome, row) => {
            await expectOutcome(outcome, row, undefined, direction);
        });
    });

    describe('after a push-only sync that found a newer version in the cloud and had no baseline', () => {
        const rows: Row[] = [
            { situation: 'this one has more', here: version(600, 'a', 'b'), cloud: version(900, 'a'), outcomes: outcomes('uploaded', 'nothing', 'nothing') },
            { situation: 'each lacks something', here: version(600, 'a', 'b'), cloud: version(900, 'a', 'c'), outcomes: outcomes('copied', 'copied here only', 'nothing') },
            { situation: 'the cloud has more', here: version(600, 'a'), cloud: version(900, 'a', 'c'), outcomes: outcomes('downloaded', 'downloaded', 'nothing') },
        ];

        it.each(cells(rows))('%s, %s: %s', async (_situation, direction, outcome, row) => {
            device.put(row.here);
            cloud.putBook(row.cloud);
            await device.runSync('push-only');
            world.tick();

            await expectOutcome(outcome, row, device.baseline('X'), direction);
        });

        it('spares the cloud version from a deletion made here', async () => {
            device.put(version(600, 'a', 'b'));
            cloud.putBook(version(900, 'a', 'c'));
            await device.runSync('push-only');
            world.tick();
            await device.remove('X');

            await device.runSync();

            expect([device.texts('X'), textsOf(cloud.book('X')!), device.pending.read('book')]).toEqual([['a', 'c'], ['a', 'c'], []]);
        });
    });

    describe('a name and Collection changed since the two last matched', () => {
        type Labels = readonly [name: string, collectionId: string];
        const was: Labels = ['X', 'root'];
        const known: BookBaseline = { local: 500, remote: 300 };
        /** The time of the sync. */
        const NOW = 1_000_000;
        const labelled = (time: number, [name, collectionId]: Labels, ...texts: string[]): Book => ({ ...version(time, ...texts), name, collectionId });
        const shown = (book: Book | undefined) => book && [book.lastActiveAt, book.name, book.collectionId, ...textsOf(book)];

        /** One sync of the Book, matched as `was` with the message a at 500 here and 300 in the cloud. */
        async function meet(mine: Book, theirs: Book, direction: SyncDirection = 'two-way') {
            device.collections.set('f', { id: 'f', name: 'F', createdAt: 1, updatedAt: 1 });
            device.put(mine);
            cloud.putBook(theirs);
            device.setBaseline('X', { ...known, matched: markOf(labelled(500, was, 'a')) });
            const report = await device.runSync(direction);
            return { report, here: shown(device.books.get('X')), cloud: shown(cloud.book('X')), baseline: device.baseline('X') };
        }

        it.each<[SyncDirection, unknown[], unknown[], BookBaseline]>([
            ['two-way', [NOW, 'new', 'f', 'a', 'c'], [NOW, 'new', 'f', 'a', 'c'], { local: NOW, remote: NOW }],
            ['pull-only', [NOW, 'new', 'f', 'a', 'c'], [900, 'X', 'root', 'a', 'c'], { local: 900, remote: 900 }],
            ['push-only', [600, 'new', 'f', 'a'], [900, 'X', 'root', 'a', 'c'], known],
        ])('here only go on the cloud\'s content, now, %s', async (direction, here, there, baseline) => {
            const met = await meet(labelled(600, ['new', 'f'], 'a'), labelled(900, was, 'a', 'c'), direction);

            expect(met).toMatchObject({ here, cloud: there, baseline });
            expect([met.report.conflicts, met.report.errors, device.everKept]).toEqual([[], [], []]);
        });

        it.each<[SyncDirection, unknown[], unknown[]]>([
            ['two-way', [600, 'new', 'f', 'a', 'b'], [600, 'new', 'f', 'a', 'b']],
            ['pull-only', [600, 'X', 'root', 'a', 'b'], [900, 'new', 'f', 'a']],
            ['push-only', [600, 'new', 'f', 'a', 'b'], [600, 'new', 'f', 'a', 'b']],
        ])('in the cloud only go on this device\'s content at its own time, %s', async (direction, here, there) => {
            const met = await meet(labelled(600, was, 'a', 'b'), labelled(900, ['new', 'f'], 'a'), direction);

            expect(met).toMatchObject({ here, cloud: there, baseline: direction === 'pull-only' ? known : { local: 600, remote: 600 } });
            expect([met.report.conflicts, met.report.errors, device.everKept]).toEqual([[], [], []]);
        });

        it.each<[string, Book, Book, unknown[]]>([
            ['a side with only another name takes a content that lacks a part of its own', labelled(600, ['new', 'root'], 'a'), labelled(900, was, 'c'), [NOW, 'new', 'root', 'c']],
            ['of a side whose content lacks a part', labelled(600, was, 'b'), labelled(900, ['new', 'root'], 'a'), [600, 'new', 'root', 'b']],
            ['changed on both sides stay with the content taken from the cloud', labelled(600, ['here', 'root'], 'a'), labelled(900, ['cloud', 'f'], 'a', 'c'), [900, 'cloud', 'f', 'a', 'c']],
            ['changed on both sides stay with the content taken from here', labelled(600, ['here', 'root'], 'a', 'b'), labelled(900, ['cloud', 'root'], 'a'), [600, 'here', 'root', 'a', 'b']],
            ['each on one side come together when no content changed', labelled(600, ['new', 'root'], 'a'), labelled(900, ['X', 'f'], 'a'), [NOW, 'new', 'f', 'a']],
            ['also when both contents changed and one has all of the other', labelled(600, ['new', 'root'], 'a', 'b'), labelled(900, was, 'a', 'b', 'c'), [NOW, 'new', 'root', 'a', 'b', 'c']],
        ])('%s', async (_what, mine, theirs, left) => {
            const met = await meet(mine, theirs);

            expect(met).toMatchObject({ here: left, cloud: left });
        });

        it.each<[string, Labels, Labels]>([
            ['is not taken', was, ['new', 'gone']],
            ['is not taken, nor is the one of the content', ['X', 'also gone'], ['new', 'gone']],
        ])('a Collection that is not on this device %s', async (_what, mine, theirs) => {
            device.put(labelled(600, mine, 'a', 'b'));
            cloud.putBook(labelled(900, theirs, 'a'));
            device.setBaseline('X', { ...known, matched: markOf(labelled(500, mine, 'a')) });

            await device.runSync();

            expect(shown(cloud.book('X'))).toEqual([600, 'new', 'root', 'a', 'b']);
        });

        it('go to the cloud a random while after its version when the clock here is behind', async () => {
            vi.spyOn(Math, 'random').mockReturnValue(0.5);

            const met = await meet(labelled(600, ['new', 'root'], 'a'), labelled(NOW + 100, was, 'a', 'c'));

            expect(met).toMatchObject({ here: [NOW + 601, 'new', 'root', 'a', 'c'], cloud: [NOW + 601, 'new', 'root', 'a', 'c'] });
        });

        it('are left to the next sync when the Book changes here meanwhile', async () => {
            cloud.beforeRead = async () => { device.put(labelled(700, was, 'a', 'b', 'next')); };

            const met = await meet(labelled(600, was, 'a', 'b'), labelled(900, ['new', 'root'], 'a'));

            expect(met).toMatchObject({ here: [700, 'X', 'root', 'a', 'b', 'next'], cloud: [900, 'new', 'root', 'a'], baseline: known });
            expect(met.report.errors).toEqual([]);
        });

        it('leave both sides and are reported when they cannot be stored here', async () => {
            cloud.beforeRead = async () => { vi.spyOn(device.books, 'set').mockImplementation(() => { throw new Error('full'); }); };

            const met = await meet(labelled(600, was, 'a', 'b'), labelled(900, ['new', 'root'], 'a'));

            expect(met).toMatchObject({ here: [600, 'X', 'root', 'a', 'b'], cloud: [900, 'new', 'root', 'a'], baseline: known });
            expect(met.report.errors).toEqual([{ resource: 'book', id: 'X', op: 'upload', message: 'full' }]);
        });

        it('go with the content taken when the baseline does not tell them', async () => {
            device.put(labelled(600, ['new', 'root'], 'a'));
            cloud.putBook(labelled(900, was, 'a', 'c'));
            device.setBaseline('X', known);

            await device.runSync();

            expect(shown(device.books.get('X'))).toEqual([900, 'X', 'root', 'a', 'c']);
        });
    });

    describe('a version within the other, with fewer parts than the two last matched with', () => {
        const matched = markOf(version(500, 'a', 'b'));
        const rows: Row[] = [
            { situation: 'here', here: version(600, 'a'), cloud: version(900, 'a', 'b', 'c'), outcomes: outcomes('copied', 'copied here only', 'left') },
            { situation: 'in the cloud', here: version(900, 'a', 'b', 'c'), cloud: version(600, 'a'), outcomes: outcomes('copied', 'copied here only', 'left') },
            { situation: 'on neither side, the fuller one in the cloud', here: version(600, 'a', 'c'), cloud: version(900, 'a', 'c', 'd'), outcomes: outcomes('downloaded', 'downloaded', 'nothing') },
            { situation: 'on neither side, the fuller one here', here: version(600, 'a', 'c', 'd'), cloud: version(900, 'a', 'c'), outcomes: outcomes('uploaded', 'nothing', 'uploaded') },
            { situation: 'on both sides alike', here: version(600, 'a'), cloud: version(900, 'a'), outcomes: outcomes('downloaded', 'downloaded', 'uploaded') },
        ];

        it.each(cells(rows))('%s, %s: %s', async (_situation, direction, outcome, row) => {
            await expectOutcome(outcome, row, { local: 500, remote: 300, matched }, direction);
        });
    });

    it.each<[string, SyncDirection, BookBaseline | undefined]>([
        ['no baseline', 'push-only', undefined],
        ['no baseline', 'two-way', undefined],
        ['the baseline of an older build, which has the time here for both', 'push-only', { local: 600, remote: 600 }],
        ['the baseline of an older build, which has the time here for both', 'two-way', { local: 600, remote: 600 }],
    ])('a push-only sync with %s finds the conflict also when only the name changes here after it, %s', async (_what, direction, known) => {
        device.put(version(600, 'a', 'b'));
        cloud.putBook(version(900, 'a', 'c'));
        if (known) device.setBaseline('X', known);
        for (let i = 0; i < 2; i++) await device.runSync('push-only');
        expect(device.matchedAs('X')).toBeUndefined();

        await device.rename('X', 'renamed');
        const report = await device.runSync(direction);

        expect(report.conflicts.map(c => c.outcome)).toEqual([direction === 'push-only' ? 'left' : 'kept']);
    });

    describe('a cloud version that cannot be used', () => {
        const mine = version(900, 'a', 'b');
        const theirs = version(600, 'a', 'c');

        it.each(DIRECTIONS)('moves nothing and reports an error when it cannot be read, %s', async direction => {
            device.put(mine);
            cloud.putBook(theirs);
            cloud.beforeRead = async () => { throw new Error('offline'); };

            const report = await device.runSync(direction);

            expect(report.errors).toEqual([{ resource: 'book', id: 'X', op: 'download', message: 'offline' }]);
            expect(device.texts('X')).toEqual(['a', 'b']);
            expect(textsOf(cloud.book('X')!)).toEqual(['a', 'c']);
            expect([device.baseline('X'), device.books.size, device.kept.size]).toEqual([undefined, 1, 0]);
        });

        const damaged = { messages: [null as unknown as ChatMessage] };
        it.each<[string, BookBaseline | undefined, Book, Book]>([
            ['in the cloud is damaged and both sides changed', undefined, mine, { ...theirs, ...damaged }],
            ['in the cloud is damaged and only the cloud changed', { local: 900, remote: 500 }, mine, { ...theirs, ...damaged }],
            ['here is damaged', undefined, { ...mine, ...damaged }, theirs],
        ])('moves nothing and reports an error when a message %s, and the other Books go on', async (_what, known, here, there) => {
            device.put(here);
            cloud.putBook(there);
            cloud.putBook(buildBook('Y', { lastActiveAt: 5 }));
            if (known) device.setBaseline('X', known);

            const report = await device.runSync();

            expect(report.errors).toMatchObject([{ resource: 'book', id: 'X', op: 'download' }]);
            expect(device.book('X')).toEqual(here);
            expect(cloud.book('X')).toEqual(there);
            expect(device.books.has('Y')).toBe(true);
            expect(device.kept.size).toBe(0);
        });

        it.each<[string, SyncDirection, BookBaseline | undefined, boolean]>([
            ['is overwritten by an upload the cloud has not had', 'two-way', undefined, true],
            ['is overwritten by an upload the cloud has not had', 'push-only', { local: 800, remote: 500 }, true],
            ['is left alone and reported', 'pull-only', undefined, false],
            ['is left alone and reported when only the cloud changed', 'two-way', { local: 900, remote: 500 }, false],
            ['is left alone and reported when a push-only sync has not judged it', 'two-way', { local: 900, remote: UNJUDGED_REMOTE }, false],
        ])('that is not valid JSON %s, %s', async (_what, direction, known, overwritten) => {
            device.put(mine);
            cloud.putBook(theirs);
            cloud.files.get('books/X.json')!.text = '{"id":';
            if (known) device.setBaseline('X', known);

            const report = await device.runSync(direction);

            expect(report.errors.map(e => e.message)).toEqual(overwritten ? [] : [expect.stringMatching(/^The cloud version is not valid JSON: ./)]);
            expect(cloud.files.get('books/X.json')!.text === '{"id":').toBe(!overwritten);
            expect(device.texts('X')).toEqual(['a', 'b']);
            expect(device.kept.size).toBe(0);
        });
    });

    describe('keeping a version', () => {
        it('does not upload over a cloud version it could not keep', async () => {
            device.put(version(900, 'a', 'b'));
            cloud.putBook(version(600, 'a', 'c'));
            vi.spyOn(device.kept, 'set').mockImplementation(() => { throw new Error('full'); });

            const report = await device.runSync('push-only');

            expect(report.errors).toEqual([{ resource: 'book', id: 'X', op: 'upload', message: 'full' }]);
            expect(textsOf(cloud.book('X')!)).toEqual(['a', 'c']);
        });

        it('keeps one version once however often the upload replacing it fails', async () => {
            device.put(version(900, 'a', 'b'));
            cloud.putBook(version(600, 'a', 'c'));
            cloud.beforeWrite = async () => { throw new Error('offline'); };

            for (let i = 0; i < 5; i++) {
                await device.runSync('push-only');
                world.tick();
            }

            expect([...device.kept.values()].map(k => textsOf(k.book))).toEqual([['a', 'c']]);
        });

        it('still has a version kept 15 days before, when an upload first failed, once the upload replaces it', async () => {
            device.put(version(900, 'a', 'b'));
            cloud.putBook(version(600, 'a', 'c'));
            cloud.beforeWrite = async () => { throw new Error('offline'); };
            await device.runSync('push-only');
            cloud.beforeWrite = null;
            world.tick(15 * 24 * 60 * 60 * 1000);

            await device.runSync('push-only');
            // The sync does not wait for its clean-up of the kept versions.
            await new Promise(resolve => setTimeout(resolve));

            expect(textsOf(cloud.book('X')!)).toEqual(['a', 'b']);
            expect([...device.kept.values()].map(k => textsOf(k.book))).toEqual([['a', 'c']]);
        });

        describe('that a download replaces', () => {
            beforeEach(() => {
                device.put(version(500, 'a', 'b'));
                device.setBaseline('X', { local: 500, remote: 300 });
                cloud.putBook(version(900, 'a', 'c'));
            });

            it('does not download over a version it could not keep, and downloads once it can', async () => {
                const full = vi.spyOn(device.kept, 'set').mockImplementation(() => { throw new Error('full'); });

                expect(await device.runSync()).toMatchObject({ downloaded: 0, uploaded: 0, errors: [{ resource: 'book', id: 'X', op: 'download', message: 'full' }] });
                expect([device.texts('X'), textsOf(cloud.book('X')!), device.baseline('X')]).toEqual([['a', 'b'], ['a', 'c'], { local: 500, remote: 300 }]);

                full.mockRestore();
                expect(await device.runSync()).toMatchObject({ downloaded: 1, errors: [] });
                expect([device.texts('X'), keptHere()]).toEqual([['a', 'c'], [['local', ['a', 'b']]]]);
            });

            it('has it here or kept when the app stops between the two writes', async () => {
                await stoppedAfterOneWrite(() => device.runSync());
                expect(world.lost(['a', 'b', 'c'])).toEqual([]);

                world.tick();
                await device.runSync();
                expect([device.texts('X'), keptHere()]).toEqual([['a', 'c'], [['local', ['a', 'b']]]]);
            });

            it('keeps what is stored by then, as a save that leaves the time alone changed it since the listing', async () => {
                cloud.beforeRead = async () => { device.put(version(500, 'a', 'b', 'unstamped')); };

                await device.runSync();

                expect([device.texts('X'), keptHere()]).toEqual([['a', 'c'], [['local', ['a', 'b', 'unstamped']]]]);
            });
        });

        it.each<[string, SyncDirection, () => void, string, readonly string[]]>([
            ['a download', 'two-way', () => {
                device.put(version(500, 'a', 'b'));
                device.setBaseline('X', { local: 500, remote: 300 });
                cloud.putBook(version(900, 'a', 'c'));
            }, 'local', ['a', 'b']],
            ['a deletion', 'two-way', () => {
                device.put(version(500, 'a', 'b'));
                cloud.files.set('tombstones/books/X/700', { text: '', meta: {}, modifiedAt: 700 });
            }, 'local', ['a', 'b']],
            ['an upload', 'push-only', () => {
                device.put(version(900, 'a', 'b'));
                cloud.putBook(version(600, 'a', 'c'));
            }, 'remote', ['a', 'c']],
        ])('still has the version %s replaced next to three kept before the clock was set back', async (_what, direction, arrange, side, texts) => {
            arrange();
            for (const later of [1_000, 2_000, 3_000]) {
                const replacedAt = Date.now() + later;
                device.kept.set(`X|${replacedAt}`, { bookId: 'X', name: 'X', replacedAt, side: 'local', book: version(later, `kept ${later}`) });
            }

            await device.runSync(direction);
            // The sync does not wait for its clean-up of the kept versions.
            await new Promise(resolve => setTimeout(resolve));

            expect(keptHere()).toEqual([['local', ['kept 2000']], ['local', ['kept 3000']], [side, texts]]);
        });
    });

    describe('a Book saved here during the sync', () => {
        const saveDuringRead = () => {
            cloud.beforeRead = async () => {
                cloud.beforeRead = null;
                await device.play('X', 'just now');
            };
        };

        it('is not replaced by the download, and is judged again by the next sync', async () => {
            device.put(version(500, 'a'));
            device.setBaseline('X', { local: 500, remote: 300 });
            cloud.putBook(version(900, 'a', 'c'));
            saveDuringRead();

            expect(await device.runSync()).toMatchObject({ downloaded: 0, errors: [], conflicts: [] });
            expect(device.texts('X')).toEqual(['a', 'just now']);
            expect(device.baseline('X')).toEqual({ local: 500, remote: 300 });

            await device.runSync();
            expect(device.texts('X')).toEqual(['a', 'c']);
            expect(device.copies().map(textsOf)).toEqual([['a', 'just now']]);
        });

        it('is not moved into a copy of the version listed', async () => {
            device.put(version(600, 'a', 'b'));
            cloud.putBook(version(900, 'a', 'c'));
            saveDuringRead();

            expect(await device.runSync()).toMatchObject({ downloaded: 0, errors: [], conflicts: [] });
            expect(device.texts('X')).toEqual(['a', 'b', 'just now']);

            await device.runSync();
            expect(device.copies().map(textsOf)).toEqual([['a', 'b', 'just now']]);
        });

        it('is not deleted by a tombstone', async () => {
            device.put(version(500, 'a'));
            device.setBaseline('X', { local: 500, remote: 500 });
            cloud.files.set('tombstones/books/X/700', { text: '', meta: {}, modifiedAt: 700 });
            const list = cloud.list.bind(cloud);
            cloud.list = async prefix => {
                if (prefix.startsWith('tombstones/books')) await device.play('X', 'just now');
                return list(prefix);
            };

            await device.runSync();

            expect(device.texts('X')).toEqual(['a', 'just now']);
        });
    });

    describe('a Book deleted elsewhere', () => {
        beforeEach(() => { cloud.files.set('tombstones/books/X/700', { text: '', meta: {}, modifiedAt: 700 }); });

        it('stays here, reported, while its version cannot be kept, and goes once it can', async () => {
            device.put(version(500, 'a'));
            device.setBaseline('X', { local: 500, remote: 500 });
            const full = vi.spyOn(device.kept, 'set').mockImplementation(() => { throw new Error('full'); });

            const report = await device.runSync();
            expect(report).toMatchObject({ uploaded: 0, deleted: 0, errors: [{ resource: 'book', id: 'X', op: 'delete', message: 'full' }] });
            expect([device.texts('X'), cloud.books()]).toEqual([['a'], []]);

            full.mockRestore();
            expect(await device.runSync()).toMatchObject({ deleted: 1, errors: [] });
            expect([device.books.size, keptHere()]).toEqual([0, [['local', ['a']]]]);
        });

        it('is still here or kept when the app stops between the two writes', async () => {
            device.put(version(500, 'a'));
            device.setBaseline('X', { local: 500, remote: 500 });

            await stoppedAfterOneWrite(() => device.runSync());
            expect(world.lost(['a'])).toEqual([]);

            world.tick();
            await device.runSync();
            expect([device.books.size, keptHere()]).toEqual([0, [['local', ['a']]]]);
        });

        it('is kept as stored by then, as a save that leaves the time alone changed it since the listing', async () => {
            device.put(version(500, 'a'));
            device.setBaseline('X', { local: 500, remote: 500 });
            const list = cloud.list.bind(cloud);
            cloud.list = async prefix => {
                if (prefix.startsWith('tombstones/books')) device.put(version(500, 'a', 'unstamped'));
                return list(prefix);
            };

            await device.runSync();

            expect([device.books.size, keptHere()]).toEqual([0, [['local', ['a', 'unstamped']]]]);
        });

        it.each<[string, BookBaseline | undefined]>([
            ['without a baseline', undefined],
            ['with another version last matched', { local: 500, remote: 500 }],
        ])('has the version in the cloud kept next to the one here, %s', async (_what, known) => {
            device.put(version(500, 'a', 'b'));
            cloud.putBook(version(600, 'a', 'c'));
            if (known) device.setBaseline('X', known);

            expect(await device.runSync()).toMatchObject({ deleted: 2, errors: [] });

            expect([device.books.size, cloud.books()]).toEqual([0, []]);
            expect(keptHere()).toEqual([['local', ['a', 'b']], ['remote', ['a', 'c']]]);
        });

        it('has the one with more kept of the two, here with a save that left the time alone', async () => {
            device.put(version(500, 'a', 'unstamped'));
            cloud.putBook(version(500, 'a'));

            expect(await device.runSync()).toMatchObject({ deleted: 2, errors: [] });

            expect(keptHere()).toEqual([['local', ['a', 'unstamped']]]);
        });

        it('has the version last matched removed from the cloud without keeping it again', async () => {
            cloud.putBook(version(600, 'a'));
            device.setBaseline('X', { local: 500, remote: 600 });

            expect(await device.runSync()).toMatchObject({ deleted: 1, errors: [] });

            expect([cloud.books(), keptHere()]).toEqual([[], []]);
        });

        it.each<[string, () => void]>([
            ['read', () => { cloud.beforeRead = async () => { throw new Error('failed'); }; }],
            ['kept', () => { vi.spyOn(device.kept, 'set').mockImplementation(() => { throw new Error('failed'); }); }],
        ])('stays in the cloud, reported, when the version there cannot be %s', async (_what, breakIt) => {
            cloud.putBook(version(600, 'a', 'c'));
            breakIt();

            expect(await device.runSync()).toMatchObject({ deleted: 0, downloaded: 0, errors: [{ resource: 'book', id: 'X', op: 'delete', message: 'failed' }] });

            expect([device.books.size, cloud.books().map(textsOf)]).toEqual([0, [['a', 'c']]]);
        });

        it.each(['{"id": "X", "mess', 'null', '"text"', '[]', '{}'])('is removed from the cloud when what is there is no Book: %s', async text => {
            cloud.putBook(version(600, 'a'));
            cloud.files.get('books/X.json')!.text = text;

            expect(await device.runSync()).toMatchObject({ deleted: 1, errors: [] });

            expect([[...cloud.files.keys()], keptHere()]).toEqual([['tombstones/books/X/700', LOCATION_KEY], []]);
        });
    });

    describe('a pending deletion of a Book the cloud has', () => {
        type Fate = 'deleted' | 'spared' | 'queued';
        const AT = 1_000;
        const rows: [string, number, BookBaseline | undefined, Fate, number][] = [
            ['the version last matched', 600, { local: 500, remote: 600 }, 'deleted', AT],
            ['the version last matched, put later by another clock', 1_600, { local: 500, remote: 1_600 }, 'deleted', 1_600],
            ['a version not seen, older than the deletion', 600, { local: 500, remote: 500 }, 'spared', AT],
            ['a version not seen, newer than the deletion', 1_600, { local: 500, remote: 500 }, 'spared', AT],
            ['an older version, without a baseline', 600, undefined, 'deleted', AT],
            ['a version of the same time, without a baseline', AT, undefined, 'deleted', AT],
            ['a newer version, without a baseline', 1_600, undefined, 'spared', AT],
        ];

        it.each(rows.flatMap(([what, listed, known, fate, time]) => DIRECTIONS.map(direction => (
            [what, direction, direction === 'pull-only' && fate === 'deleted' ? 'queued' : fate, listed, known, time] as const
        ))))('of %s, %s: %s', async (_what, direction, fate, listed, known, time) => {
            cloud.putBook(version(listed, 'a'));
            device.pending.write('book', [{ id: 'X', deletedAt: AT }]);
            if (known) device.setBaseline('X', known);

            const report = await device.runSync(direction);

            const tombstones = [...cloud.files.keys()].filter(path => path.startsWith('tombstones/'));
            expect(report.errors).toEqual([]);
            expect({ inCloud: cloud.book('X') !== undefined, here: device.books.has('X'), pending: device.pending.read('book'), tombstones }).toEqual({
                deleted: { inCloud: false, here: false, pending: [], tombstones: [`tombstones/books/X/${time}`] },
                spared: { inCloud: true, here: direction !== 'push-only', pending: [], tombstones: [] },
                queued: { inCloud: true, here: true, pending: [{ id: 'X', deletedAt: AT }], tombstones: [] },
            }[fate]);
        });

        it.each<[string, SyncDirection, BookBaseline | undefined, unknown[]]>([
            ['keeps it first without a baseline', 'two-way', undefined, [['remote', ['a']]]],
            ['keeps it first without a baseline', 'push-only', undefined, [['remote', ['a']]]],
            ['does not keep the version last matched', 'two-way', { local: 500, remote: 600 }, []],
        ])('%s, %s', async (_what, direction, known, kept) => {
            cloud.putBook(version(600, 'a'));
            device.pending.write('book', [{ id: 'X', deletedAt: AT }]);
            if (known) device.setBaseline('X', known);

            expect(await device.runSync(direction)).toMatchObject({ deleted: 1, errors: [] });

            expect([cloud.books(), device.pending.read('book'), keptHere()]).toEqual([[], [], kept]);
        });

        it.each<[string, () => () => void]>([
            ['cannot be read', () => {
                cloud.beforeRead = async () => { throw new Error('failed'); };
                return () => { cloud.beforeRead = null; };
            }],
            ['cannot be kept', () => {
                const full = vi.spyOn(device.kept, 'set').mockImplementation(() => { throw new Error('failed'); });
                return () => full.mockRestore();
            }],
            ...['{"id": "X", "mess', '{}', JSON.stringify({ ...version(600, 'of Y'), id: 'Y' })].map((text): [string, () => () => void] => [`is not this Book: ${text}`, () => {
                const file = cloud.files.get('books/X.json')!;
                const { text: own } = file;
                file.text = text;
                return () => { file.text = own; };
            }]),
        ])('waits, reported, while the cloud version without a baseline %s, and is carried out by a later sync', async (_what, breakIt) => {
            cloud.putBook(version(600, 'a'));
            const repair = breakIt();
            const files = [...cloud.files.keys()];
            device.pending.write('book', [{ id: 'X', deletedAt: AT }]);

            const report = await device.runSync();

            expect(report).toMatchObject({ deleted: 0, downloaded: 0, errors: [{ resource: 'book', id: 'X', op: 'delete' }] });
            expect([[...cloud.files.keys()], device.books.size, device.pending.read('book')]).toEqual([[...files, LOCATION_KEY], 0, [{ id: 'X', deletedAt: AT }]]);

            repair();
            expect(await device.runSync()).toMatchObject({ deleted: 1, errors: [] });
            expect([cloud.books(), device.pending.read('book')]).toEqual([[], []]);
            expect(keptHere()).toContainEqual(['remote', ['a']]);
        });

        describe('made while a sync carries out another one', () => {
            /** Runs `meanwhile` right before the sync's next removal in the cloud. */
            const atNextRemoval = (meanwhile: () => Promise<void> | void) => {
                const remove = cloud.remove.bind(cloud);
                vi.spyOn(cloud, 'remove').mockImplementationOnce(async path => {
                    await meanwhile();
                    await remove(path);
                });
            };

            it.each<SyncDirection>(['two-way', 'push-only'])('stays, and the Book is still deleted after the next one, %s', async direction => {
                for (const id of ['X', 'Y', 'Z']) await device.create(id, [id]);
                await device.runSync();
                await device.play('X', 'not uploaded');
                world.tick();
                await device.remove('Y');
                atNextRemoval(async () => { for (const id of ['X', 'Z']) await device.remove(id); });

                await device.runSync(direction);
                expect(device.pending.read('book').map(p => p.id)).toEqual(['X', 'Z']);

                world.tick();
                for (let i = 0; i < 2; i++) await device.runSync(direction);
                expect([device.books.size, cloud.books(), device.pending.read('book')]).toEqual([0, [], []]);
            });

            it('of the same Book stays with its own time', async () => {
                cloud.putBook(version(600, 'a'));
                device.setBaseline('X', { local: 500, remote: 600 });
                device.pending.write('book', [{ id: 'X', deletedAt: AT }]);
                const later = [{ id: 'X', deletedAt: AT + 5 }];
                atNextRemoval(() => device.pending.write('book', later));

                await device.runSync();
                expect(device.pending.read('book')).toEqual(later);

                await device.runSync();
                expect(device.pending.read('book')).toEqual([]);
            });
        });

        it('writes the tombstone and leaves the queue when the cloud has nothing under the id, whatever the baseline', async () => {
            device.pending.write('book', [{ id: 'X', deletedAt: AT }]);
            device.setBaseline('X', { local: 1, remote: 1 });

            await device.runSync();

            expect([...cloud.files.keys()]).toEqual([LOCATION_KEY, `tombstones/books/X/${AT}`]);
            expect(device.pending.read('book')).toEqual([]);
        });
    });

    describe.each<[string, () => Promise<{ errors: unknown[] }>]>([
        ['a forced push', () => device.act(() => device.sync.forcePushAll({ skipSnapshot: true }))],
        ['a forced pull', () => device.act(() => device.sync.forcePullAll({ skipSnapshot: true }))],
    ])('%s', (_what, force) => {
        beforeEach(async () => {
            for (const id of ['X', 'Y']) await device.create(id, [id]);
            await device.runSync();
            world.tick();
        });

        it('drops every deletion that waited when it began', async () => {
            device.pending.write('collection', [{ id: 'c', deletedAt: 1 }]);
            // Of a Book on both sides, of one nowhere, as an old build stored it, and one that tells no Book.
            device.kv.set('pending_book_deletions', JSON.stringify([{ id: 'X', deletedAt: 1 }, { id: 'nowhere', deletedAt: 1 }, 'Y', { id: 'no time' }, {}]));

            expect(await force()).toMatchObject({ errors: [] });

            expect(['pending_book_deletions', 'pending_collection_deletions'].map(key => device.kv.get(key))).toEqual(['[]', '[]']);
            expect([[...device.books.keys()], cloud.books().map(b => b.id)]).toEqual([['X', 'Y'], ['X', 'Y']]);
        });

        it.each([['with none waiting', false], ['with an earlier one of the same Book waiting', true]])('leaves a deletion made meanwhile to the next sync, %s', async (_when, earlier) => {
            if (earlier) device.pending.write('book', [{ id: 'Y', deletedAt: 1 }]);
            const once = async () => {
                cloud.beforeRead = cloud.beforeWrite = null;
                await device.remove('Y');
            };
            cloud.beforeRead = cloud.beforeWrite = once;

            await force();
            expect(device.pending.read('book').map(p => p.id)).toEqual(['Y']);

            for (let i = 0; i < 2; i++) {
                world.tick();
                await device.runSync();
            }
            expect([[...device.books.keys()], cloud.books().map(b => b.id), device.pending.read('book')]).toEqual([['X'], ['X'], []]);
        });
    });

    describe('times that differ from the version\'s own', () => {
        it('neither loops nor copies when the server cuts the listed time to whole seconds', async () => {
            cloud.listedMeta = meta => (meta['last-active'] ? { 'last-active': String(Math.floor(Number(meta['last-active']) / 1000) * 1000) } : meta);
            const other = world.device('B');
            world.tick(123);
            await device.create('X', ['a']);
            const reports = [];
            for (let i = 0; i < 4; i++) {
                for (const d of [device, other]) reports.push(await d.runSync());
                world.tick();
            }

            expect(reports.map(r => r.uploaded + r.downloaded)).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
            world.tick(2_000);
            await other.play('X', 'b');
            await other.runSync();
            await device.runSync();
            expect(device.texts('X')).toEqual(['a', 'b', 'kb']);
            expect([...device.copies(), ...other.copies(), ...device.everKept, ...other.everKept]).toEqual([]);
        });

        it('neither loops nor copies a Book whose time is 0, listed by the time the server received it', async () => {
            const other = world.device('B');
            device.put(version(0, 'a'));
            for (let i = 0; i < 4; i++) for (const d of [device, other]) {
                await d.runSync();
                world.tick();
            }
            const { modifiedAt } = cloud.files.get('books/X.json')!;
            for (const d of [device, other]) expect(await d.runSync()).toMatchObject({ uploaded: 0, downloaded: 0, errors: [], conflicts: [] });

            expect(cloud.files.get('books/X.json')!.modifiedAt).toBe(modifiedAt);
            expect([...device.copies(), ...other.copies(), ...device.everKept, ...other.everKept]).toEqual([]);
        });

        it('corrects a listed time that is off and records what it uploaded', async () => {
            cloud.putBook(version(900, 'a'), 5_000);

            await device.runSync();

            expect(cloud.files.get('books/X.json')!.meta).toEqual({ 'last-active': '900' });
            expect(device.baseline('X')).toEqual({ local: 900, remote: 900 });
        });
    });

    describe('baselines', () => {
        it('are stored after each Book: a Book already settled keeps its own when a later one fails', async () => {
            device.put(buildBook('X', { lastActiveAt: 10 }));
            device.put(buildBook('Y', { lastActiveAt: 20 }));
            cloud.beforeWrite = async () => {
                if (cloud.files.has('books/X.json')) throw new Error('offline');
            };

            await device.runSync();

            expect([device.baseline('X'), device.baseline('Y')]).toEqual([{ local: 10, remote: 10 }, undefined]);
        });

        it('are forgotten for a Book on neither side, and kept for one only the cloud has', async () => {
            device.setBaseline('gone', { local: 1, remote: 1 });
            device.setBaseline('X', { local: 1, remote: 1 });
            cloud.putBook(version(5, 'a'));

            await device.runSync('push-only');

            expect([device.baseline('gone'), device.baseline('X')]).toEqual([undefined, { local: 1, remote: 1 }]);
        });

        it.each<[string, string, 'forcePullAll' | 'pullRestored']>([
            ['a force pull cannot list the Books in the cloud', 'books/', 'forcePullAll'],
            ['the pull of a restore cannot list the Books in the cloud', 'books/', 'pullRestored'],
            ['the pull of a restore cannot list the deletions of Books', 'tombstones/books/', 'pullRestored'],
        ])('stay as they were, and the Book here too, when %s', async (_case, unlisted, pull) => {
            device.put(version(300, 'mine'));
            cloud.putBook(version(200, 'a'));
            for (const id of ['X', 'gone']) device.setBaseline(id, { local: 1, remote: 1 });
            const backend = await device.app.get(SyncBackendResolver).getActiveBackend();
            const baseline = device.app.get(SyncBaselineStore).open(backend.id, await backend.locationId(false));
            const list = cloud.list.bind(cloud);
            vi.spyOn(cloud, 'list').mockImplementation(async prefix => {
                if (prefix === unlisted) throw new Error('offline');
                return list(prefix);
            });

            await expect(device.app.get(SyncReconciler)[pull](backend, null, baseline)).rejects.toThrow('offline');

            expect([device.texts('X'), device.kept.size]).toEqual([['mine'], 0]);
            expect([device.baseline('X'), device.baseline('gone')]).toEqual([{ local: 1, remote: 1 }, { local: 1, remote: 1 }]);
        });

        describe('with what the Book was matched as', () => {
            it.each<[string, SyncDirection, Book | null, Book | null, 'here' | 'cloud']>([
                ['uploaded', 'two-way', version(300, 'a', 'b'), null, 'here'],
                ['downloaded', 'two-way', null, version(300, 'a', 'b'), 'cloud'],
                ['downloaded over the one here', 'pull-only', version(200, 'a'), version(300, 'a', 'b'), 'cloud'],
                ['found at one time on both sides', 'two-way', version(300, 'a'), version(300, 'a'), 'here'],
                ['taken from the cloud next to a copy', 'two-way', version(200, 'a', 'c'), version(300, 'a', 'b'), 'cloud'],
            ])('for a version %s, %s', async (_what, direction, mine, theirs, which) => {
                if (mine) device.put(mine);
                if (theirs) cloud.putBook(theirs);

                await device.runSync(direction);

                expect(device.matchedAs('X')).toEqual(markOf((which === 'here' ? mine : theirs)!));
            });

            it.each<[string, () => Promise<unknown>, 'here' | 'cloud']>([
                ['a force push', () => device.sync.forcePushAll({ skipSnapshot: true }), 'here'],
                ['a force pull', () => device.sync.forcePullAll({ skipSnapshot: true }), 'cloud'],
            ])('after %s', async (_what, force, which) => {
                const [mine, theirs] = [version(300, 'a'), version(300, 'a', 'b')];
                device.put(mine);
                cloud.putBook(theirs);
                device.setBaseline('X', { local: 300, remote: 300, matched: markOf(version(300)) });

                await device.act(force);

                expect(device.matchedAs('X')).toEqual(markOf(which === 'here' ? mine : theirs));
            });

            it.each<[string, Book, boolean]>([
                ['is filled in while the version here still is that one', version(500, 'a'), true],
                ['is left out once this device changed the Book', version(600, 'a'), false],
            ])('when the baseline does not tell it, %s', async (_what, mine, filled) => {
                device.put(mine);
                cloud.putBook(version(300, 'a'));
                device.setBaseline('X', { local: 500, remote: 300 });

                await device.runSync('pull-only');

                expect([device.baseline('X'), device.matchedAs('X')]).toEqual([{ local: 500, remote: 300 }, filled ? markOf(mine) : undefined]);
            });

            it.each([500, 300])('and leaves it, last listed at %d, when only the content here changed, by a save that left the time alone', async remote => {
                device.put(version(500, 'a', 'failed turn'));
                cloud.putBook(version(500, 'a'));
                const matched = markOf(version(500, 'a'));
                device.setBaseline('X', { local: 500, remote, matched });

                await device.runSync();

                expect([device.baseline('X'), device.matchedAs('X')]).toEqual([{ local: 500, remote: 500 }, matched]);
            });

            it.each([UNSEEN_REMOTE, UNJUDGED_REMOTE, 500])('is not filled in while the cloud version is one this device has not taken (%d)', async remote => {
                device.put(version(500, 'a'));
                cloud.putBook(version(300, 'a'));
                device.setBaseline('X', { local: 500, remote });

                await device.runSync('push-only');

                expect([device.baseline('X'), device.matchedAs('X')]).toEqual([{ local: 500, remote }, undefined]);
            });
        });
    });
});
