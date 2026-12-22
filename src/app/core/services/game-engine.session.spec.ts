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
});
