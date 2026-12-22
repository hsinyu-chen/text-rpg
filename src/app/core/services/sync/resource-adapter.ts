import { Injectable, inject } from '@angular/core';
import { Book, Collection } from '@app/core/models/types';
import { BookRepository } from '../storage/book.repository';
import { CollectionRepository } from '../storage/collection.repository';
import type { RowUpdate } from '../storage/idb-bootstrap.service';
import { SyncResource } from './sync.types';
import { cleanBookForSync, cleanCollectionForSync } from './clean.util';

export type SyncEntity = Book | Collection;

/** What {@link ResourceAdapter.applyRemoteOver} stored: the entity written and the one it replaced, `undefined` when there was none. */
export interface RemoteApplied {
    readonly written: SyncEntity;
    readonly replaced: SyncEntity | undefined;
}

/** Writes `entity` through `update` only while the stored row's `timeOf` is still `expected` (`null`: no row). */
async function writeOver<T extends SyncEntity>(
    update: (id: string, next: (stored: T | undefined) => T | null) => Promise<RowUpdate<T>>,
    timeOf: (item: T) => number,
    entity: T,
    expected: number | null,
): Promise<RemoteApplied | null> {
    let replaced: T | undefined;
    const result = await update(entity.id, stored => {
        if ((stored ? timeOf(stored) : null) !== expected) return null;
        replaced = stored;
        return entity;
    });
    return result.written ? { written: result.written, replaced } : null;
}

/**
 * Per-resource façade for the operations the reconciler / snapshot logic
 * needs without branching on `SyncResource`. Callers loop `for (const r of
 * resources)` and dispatch via `registry.get(r)`; adding a new SyncResource
 * means adding one entry to `adapters` and the rest of the system follows.
 *
 * Methods accept `SyncEntity` (the union) rather than a generic-typed entity
 * because the reconciler treats local rows uniformly — the adapter for a
 * given resource only sees rows of its own type at runtime, so the internal
 * implementations cast safely.
 */
export interface ResourceAdapter {
    list(): Promise<SyncEntity[]>;
    save(item: SyncEntity): Promise<void>;
    delete(id: string): Promise<void>;
    /**
     * Cleans + stringifies + reads the cleaned timestamp in one pass — the
     * only combination the write path ever needs (forcePush, uploadEntity,
     * collectLocalSnapshotPayload). Returns the cleaned timestamp rather
     * than the input's because cleaning may drop fields the source uses
     * for activity time.
     */
    serialize(item: SyncEntity): { json: string; lastActiveAt: number };
    /** Parse JSON, clean, persist locally, return the persisted entity. */
    applyRemote(json: string): Promise<SyncEntity>;
    /**
     * {@link applyRemote} in one transaction with a check: writes only while the stored entity's
     * {@link timestampOf} is still `expected` (`null`: none is stored). Resolves `null`, writing nothing, otherwise.
     */
    applyRemoteOver(json: string, expected: number | null): Promise<RemoteApplied | null>;
    /** Deletes `id` in one transaction, only while its {@link timestampOf} is still `expected`; resolves the entity deleted, or `null`. */
    deleteOver(id: string, expected: number): Promise<SyncEntity | null>;
    /** Device-clock activity time: what names a Book's version to the sync, and what newer-wins compares for collections. 0 if missing. */
    timestampOf(item: SyncEntity): number;
}

@Injectable({ providedIn: 'root' })
export class ResourceAdapterRegistry {
    private books = inject(BookRepository);
    private collections = inject(CollectionRepository);

    private readonly adapters: Record<SyncResource, ResourceAdapter> = {
        book: this.makeBookAdapter(),
        collection: this.makeCollectionAdapter()
    };

    get(resource: SyncResource): ResourceAdapter {
        return this.adapters[resource];
    }

    private makeBookAdapter(): ResourceAdapter {
        // Fallback to 0 for legacy IDB rows missing the timestamp field —
        // `undefined > N` returns false in both directions, so without this
        // a legacy entry would stall forever (never recognised as older or
        // newer than its remote counterpart).
        const tsOf = (b: Book): number => b.lastActiveAt || 0;
        return {
            list: () => this.books.list(),
            save: (b) => this.books.save(b as Book),
            delete: (id) => this.books.delete(id),
            serialize: (b) => {
                const cleaned = cleanBookForSync(b as Book);
                return { json: JSON.stringify(cleaned), lastActiveAt: tsOf(cleaned) };
            },
            applyRemote: async (json) => {
                const book = cleanBookForSync(JSON.parse(json));
                await this.books.save(book);
                return book;
            },
            applyRemoteOver: (json, expected) => writeOver((id, next) => this.books.update(id, next), tsOf, cleanBookForSync(JSON.parse(json)), expected),
            deleteOver: async (id, expected) => (await this.books.deleteIf(id, b => tsOf(b) === expected)) ?? null,
            timestampOf: (b) => tsOf(b as Book)
        };
    }

    private makeCollectionAdapter(): ResourceAdapter {
        const tsOf = (c: Collection): number => c.updatedAt || 0;
        return {
            list: () => this.collections.list(),
            save: (c) => this.collections.save(c as Collection),
            delete: (id) => this.collections.delete(id),
            serialize: (c) => {
                const cleaned = cleanCollectionForSync(c as Collection);
                return { json: JSON.stringify(cleaned), lastActiveAt: tsOf(cleaned) };
            },
            applyRemote: async (json) => {
                const collection = cleanCollectionForSync(JSON.parse(json));
                await this.collections.save(collection);
                return collection;
            },
            applyRemoteOver: (json, expected) => writeOver((id, next) => this.collections.update(id, next), tsOf, cleanCollectionForSync(JSON.parse(json)), expected),
            deleteOver: async (id, expected) => (await this.collections.deleteIf(id, c => tsOf(c) === expected)) ?? null,
            timestampOf: (c) => tsOf(c as Collection)
        };
    }
}

/**
 * Splits a flat list of resource-tagged items into per-resource buckets.
 * Adding a new SyncResource forces this object literal to grow — keeps
 * call sites exhaustively typed without each one re-implementing the
 * filter pair.
 */
export function groupByResource<T extends { resource: SyncResource }>(
    items: readonly T[]
): Record<SyncResource, T[]> {
    const result: Record<SyncResource, T[]> = {
        book: [],
        collection: []
    };
    for (const item of items) result[item.resource].push(item);
    return result;
}
