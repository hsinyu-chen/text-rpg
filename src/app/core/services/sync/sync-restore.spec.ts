import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncWorld, type SyncDevice } from '../../testing/sync-devices';

describe('Restoring a snapshot and forcing a pull', () => {
    let world: SyncWorld;
    let a: SyncDevice;
    let b: SyncDevice;

    beforeEach(async () => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        world = new SyncWorld();
        [a, b] = ['A', 'B'].map(name => world.device(name));
        await a.create('X', ['first']);
        for (const device of [a, b]) await device.runSync();
        world.tick();
    });

    afterEach(() => vi.restoreAllMocks());

    const restore = (device: SyncDevice, snapshotId: string) => device.act(() => device.sync.restoreSnapshot(snapshotId));

    it.each(['A', 'B'])('a Collection renamed since the snapshot has its old name on every device when %s syncs first', async first => {
        const rename = async (name: string) => {
            await a.nameCollection('c', name);
            for (const device of [a, b]) await device.runSync();
            world.tick(5_000);
        };
        await rename('old');
        const snapshot = await a.snapshot();
        await rename('new');

        await restore(a, snapshot);
        world.tick(5_000);
        for (const device of [first === 'A' ? a : b, a, b, a]) await device.runSync();

        expect([a, b].map(device => device.collections.get('c')?.name)).toEqual(['old', 'old']);
        expect(world.cloud.collection('c')?.name).toBe('old');
    });

    it('a restored Collection is listed with the time of the restore where a listing tells no times', async () => {
        await a.nameCollection('c', 'old');
        await a.runSync();
        const file = world.cloud.files.get('collections/c.json')!;
        // As a restore leaves it.
        file.text = JSON.stringify({ ...JSON.parse(file.text), lastActiveAt: 1 });
        const snapshot = await a.snapshot();
        world.tick(5_000);

        await restore(a, snapshot);

        const now = await a.act(() => Date.now());
        expect(world.cloud.collection('c')).toMatchObject({ lastActiveAt: now, updatedAt: now });
    });
});
