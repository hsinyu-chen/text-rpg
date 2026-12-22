import { beforeEach, describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { Book, Collection } from '../../models/types';
import { BookRepository } from '../storage/book.repository';
import { CollectionRepository } from '../storage/collection.repository';
import type { RowUpdate } from '../storage/idb-bootstrap.service';
import { ResourceAdapterRegistry, UnusableBodyError } from './resource-adapter';
import type { SyncResource } from './sync.types';

/** A repository's conditional writes over a Map, as one transaction each. */
function fakeRepository<V extends { id: string }>(rows: Map<string, V>) {
    return {
        update: async (id: string, next: (stored: V | undefined) => V | null): Promise<RowUpdate<V>> => {
            const stored = rows.get(id);
            const written = next(stored);
            if (written === null) return { written: null, stored };
            rows.set(id, written);
            return { written };
        },
        deleteIf: async (id: string, matches: (stored: V) => boolean): Promise<V | undefined> => {
            const stored = rows.get(id);
            if (!stored || !matches(stored)) return undefined;
            rows.delete(id);
            return stored;
        },
    };
}

function book(lastActiveAt: number, name = 'Act 1'): Book {
    return {
        id: 'x', name, collectionId: 'root', createdAt: 1, lastActiveAt, preview: '', messages: [], files: [],
        stats: {
            tokenUsage: { freshInput: 0, cached: 0, output: 0, total: 0 }, estimatedCost: 0, historyStorageUsage: 0, sunkUsageHistory: [],
            kbStorageUsageAcc: 0, kbCacheName: null, kbCacheExpireTime: null, kbCacheTokens: 0, estimatedKbTokens: 0, kbCacheHash: null,
        },
    };
}

function collection(updatedAt: number, name = 'Folder'): Collection {
    return { id: 'x', name, createdAt: 1, updatedAt };
}

const CASES: readonly [SyncResource, (time: number, name?: string) => Book | Collection][] = [['book', book], ['collection', collection]];

describe.each(CASES)('ResourceAdapter of %s, its conditional writes', (resource, entity) => {
    let rows: Map<string, Book | Collection>;
    let registry: ResourceAdapterRegistry;

    beforeEach(() => {
        rows = new Map();
        TestBed.configureTestingModule({
            providers: [
                { provide: BookRepository, useValue: fakeRepository(rows) },
                { provide: CollectionRepository, useValue: fakeRepository(rows) },
            ],
        });
        registry = TestBed.inject(ResourceAdapterRegistry);
    });

    it('reads a cloud body of its id, and refuses one that does not parse or is of another id', () => {
        const adapter = registry.get(resource);

        expect(adapter.parseRemote('x', JSON.stringify(entity(200, 'cloud')))).toEqual(entity(200, 'cloud'));
        for (const json of ['{"id": "x"', 'null', '[]', '{}']) expect(() => adapter.parseRemote('x', json)).toThrow(UnusableBodyError);
        expect(() => adapter.parseRemote('y', JSON.stringify(entity(200, 'cloud')))).toThrow(UnusableBodyError);
    });

    it('writes the cloud version over the stored entity while it is still at the expected time, and resolves it', async () => {
        rows.set('x', entity(100, 'here'));

        const applied = await registry.get(resource).applyRemoteOver(entity(200, 'cloud'), 100);

        expect(applied).toEqual(entity(200, 'cloud'));
        expect(rows.get('x')).toEqual(entity(200, 'cloud'));
    });

    it('writes the cloud version when nothing is stored and none was expected', async () => {
        const applied = await registry.get(resource).applyRemoteOver(entity(200, 'cloud'), null);

        expect(applied).toEqual(entity(200, 'cloud'));
    });

    it.each<[string, () => void, number | null]>([
        ['at another time', () => rows.set('x', entity(150, 'here')), 100],
        ['stored where none was expected', () => rows.set('x', entity(150, 'here')), null],
        ['gone', () => undefined, 100],
    ])('writes nothing and resolves null when the stored entity is %s', async (_case, arrange, expected) => {
        arrange();
        const before = rows.get('x');

        await expect(registry.get(resource).applyRemoteOver(entity(200, 'cloud'), expected)).resolves.toBeNull();

        expect(rows.get('x')).toBe(before);
    });

    it('deletes the stored entity while it is still at the expected time, and resolves it', async () => {
        rows.set('x', entity(100, 'here'));

        await expect(registry.get(resource).deleteOver('x', 100)).resolves.toEqual(entity(100, 'here'));

        expect(rows.has('x')).toBe(false);
    });

    it('deletes nothing and resolves null when the stored entity is at another time or gone', async () => {
        rows.set('x', entity(150, 'here'));

        await expect(registry.get(resource).deleteOver('x', 100)).resolves.toBeNull();
        await expect(registry.get(resource).deleteOver('gone', 100)).resolves.toBeNull();

        expect(rows.get('x')).toEqual(entity(150, 'here'));
    });
});
