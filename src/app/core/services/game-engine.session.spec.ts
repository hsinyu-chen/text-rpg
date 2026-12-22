import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncWorld, type SyncDevice } from '../testing/sync-devices';
import { playTurn, type TurnSteps } from '../testing/turn-on-device';

const FAILURE = new Error('connection refused');

describe('A turn and the session it was sent in', () => {
    let world: SyncWorld;
    let device: SyncDevice;

    beforeEach(async () => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        world = new SyncWorld();
        device = world.device('A');
        for (const id of ['X', 'B']) await device.create(id, [`${id} last`]);
        await device.open('X');
        world.tick();
    });

    afterEach(() => vi.restoreAllMocks());

    const openOther = () => device.open('B');
    const theOther = () => {
        const { lastActiveAt, stats } = device.book('B');
        return [device.texts('B'), lastActiveAt, stats.tokenUsage];
    };

    it('is written into its Book', async () => {
        await playTurn(device, 'go', 'answer');

        expect(device.texts('X')).toEqual(['X last', 'go', 'answer', 'kb']);
    });

    it.each<[string, TurnSteps]>([
        ['before the model is asked', { beforeReply: openOther }],
        ['during the reply', { duringReply: openOther }],
        ['during a reply that fails', { duringReply: openOther, failure: FAILURE }],
    ])('writes nothing into another one opened %s', async (_when, steps) => {
        const before = theOther();

        await playTurn(device, 'go', 'answer', steps);
        await device.act(() => device.session.saveCurrentSessionToBook({ bumpTimestamp: false }));

        expect(device.session.currentBookId()).toBe('B');
        expect(theOther()).toEqual(before);
        expect(device.status()).toBe('idle');
        expect(vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes('session was replaced'))).toHaveLength(1);
    });

    it('leaves a turn sent meanwhile in the other one alone', async () => {
        await playTurn(device, 'go', 'answer', { duringReply: async () => {
            await openOther();
            await playTurn(device, 'other', 'other answer');
        } });

        expect(device.texts('B')).toEqual(['B last', 'other', 'other answer', 'kb']);
    });

    it('goes on in the conflict copy its session moved onto', async () => {
        const { lastActiveAt } = device.book('X');

        await playTurn(device, 'go', 'answer', { duringReply: () => device.act(() => device.session.keepBothVersions('X', lastActiveAt, null)) });

        expect(device.copies().map(copy => device.texts(copy.id))).toEqual([['X last', 'go', 'answer', 'kb']]);
    });

    describe('while a sync brings what another device did to the Book', () => {
        let other: SyncDevice;

        beforeEach(async () => {
            other = world.device('other');
            for (const d of [device, other]) await d.runSync();
            world.tick();
        });

        const deletedElsewhere = async () => {
            await other.remove('X');
            await other.runSync();
        };

        it('is saved when the Book was deleted, which the next sync judges again', async () => {
            const before = theOther();
            await deletedElsewhere();
            world.tick();

            await playTurn(device, 'go', 'answer', { duringReply: () => device.runSync() });

            expect(device.session.currentBookId()).toBe('X');
            expect(device.texts('X')).toEqual(['X last', 'go', 'answer', 'kb']);
            expect(theOther()).toEqual(before);

            for (const d of [device, other]) await d.runSync();
            expect(other.texts('X')).toEqual(['X last', 'go', 'answer', 'kb']);
        });

        it('leaves the other Books alone when it fails and the Book was deleted, which the next sync then carries out', async () => {
            const before = theOther();
            await deletedElsewhere();
            world.tick();

            await playTurn(device, 'go', 'answer', { duringReply: () => device.runSync(), failure: FAILURE });

            expect(device.session.currentBookId()).toBe('X');
            expect(theOther()).toEqual(before);

            await device.runSync();
            expect([device.books.has('X'), device.session.currentBookId()]).toEqual([false, 'B']);
            expect(theOther()).toEqual(before);
        });

        it('fails after the sync deleted its Book under it, and the next sync has the session leave the Book', async () => {
            const before = theOther();
            await other.create('Z', ['z']);
            await deletedElsewhere();
            let synced!: () => void;
            const deleted = new Promise<void>(resolve => { synced = resolve; });
            let turn!: Promise<void>;
            // Z is downloaded once X is deleted, before the sync looks at the open Book.
            world.cloud.beforeRead = async () => {
                world.cloud.beforeRead = null;
                await new Promise<void>(begun => { turn = playTurn(device, 'go', 'answer', { duringReply: () => { begun(); return deleted; }, failure: FAILURE }); });
            };

            await device.runSync();
            synced();
            await turn;
            expect([device.books.has('X'), device.session.currentBookId(), device.status()]).toEqual([false, 'X', 'error']);

            await device.runSync();
            expect(device.session.currentBookId()).toBe('Z');
            expect(theOther()).toEqual(before);
        });

        it.each<[string, Error | undefined]>([['ends', undefined], ['fails', FAILURE]])('is not reloaded under when the sync at the start of the app downloaded the Book, and %s', async (_how, failure) => {
            await other.play('X', 'elsewhere');
            await other.runSync();
            world.tick();

            let synced!: () => void;
            const boot = new Promise<void>(resolve => { synced = resolve; });
            let turn!: Promise<void>;
            // The sync does not start while a turn runs, so the turn is sent once it has.
            world.cloud.beforeRead = async () => {
                world.cloud.beforeRead = null;
                await new Promise<void>(begun => { turn = playTurn(device, 'go', 'answer', { duringReply: () => { begun(); return boot; }, failure }); });
            };

            await device.act(() => device.sync.bootSync());
            synced();
            await turn;

            expect(device.sync.remoteUpdateAvailable()).toMatchObject({ bookId: 'X' });
            expect(device.texts('X')).toEqual(['X last', 'elsewhere', 'kb']);
            expect(device.copies().map(copy => device.texts(copy.id))).toEqual([['X last', 'go', failure ? 'ui.ERR_PREFIX' : 'answer', 'kb']]);
        });
    });
});
