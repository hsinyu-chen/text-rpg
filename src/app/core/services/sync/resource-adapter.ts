import { Injectable, inject } from '@angular/core';
import { Book, Collection } from '@app/core/models/types';
import { BookRepository } from '../storage/book.repository';
import { CollectionRepository } from '../storage/collection.repository';
import type { RowUpdate } from '../storage/idb-bootstrap.service';
import { SyncResource } from './sync.types';
import { hasDamagedPart } from './book-containment';
import { cleanBookForSync, cleanCollectionForSync } from './clean.util';
import { errMsg } from './error.util';

export type SyncEntity = Book | Collection;

/** A body in the cloud that is not what its name says, so that nothing here gives way to it. */
export class UnusableBodyError extends Error {}

/** The entity in the cloud's body `json`, cleaned, whatever its id and parts; throws an {@link UnusableBodyError} when it does not parse. */
export function readBody<T extends SyncEntity>(json: string, clean: (input: unknown) => T): T {
    try {
        return clean(JSON.parse(json));
    } catch (e) {
        throw new UnusableBodyError(`The cloud version is not valid JSON: ${errMsg(e)}`);
    }
}

function parseBody<T extends SyncEntity>(id: string, json: string, clean: (input: unknown) => T): T {
    const entity = readBody(json, clean);
    if (entity.id !== id) throw new UnusableBodyError(`The cloud version is not of this id but of "${entity.id}"`);
    return entity;
}

/** Writes `entity` through `update` only while the stored row's `timeOf` is still `expected` (`null`: no row). */
async function writeOver<T extends SyncEntity>(
    update: (id: string, next: (stored: T | undefined) => T | null) => Promise<RowUpdate<T>>,
    timeOf: (item: T) => number,
    entity: T,
    expected: number | null,
): Promise<T | null> {
    const { written } = await update(entity.id, stored => ((stored ? timeOf(stored) : null) === expected ? entity : null));
    return written;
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
    get(id: string): Promise<SyncEntity | undefined>;
    save(item: SyncEntity): Promise<void>;
    /**
     * Cleans + stringifies + reads the cleaned timestamp in one pass — the
     * only combination the write path ever needs (forcePush, uploadEntity,
     * collectLocalSnapshotPayload). Returns the cleaned timestamp rather
     * than the input's because cleaning may drop fields the source uses
     * for activity time.
     */
    serialize(item: SyncEntity): { json: string; lastActiveAt: number };
    /**
     * What the cloud's body `json` of `id` holds, cleaned; throws an {@link UnusableBodyError} when it does not
     * parse, is not of `id`, or is a Book with a damaged part.
     */
    parseRemote(id: string, json: string): SyncEntity;
    /**
     * Stores `entity` and resolves it, in one transaction with a check: only while the stored entity's
     * {@link timestampOf} is still `expected` (`null`: none is stored). Resolves `null`, writing nothing, otherwise.
     */
    applyRemoteOver(entity: SyncEntity, expected: number | null): Promise<SyncEntity | null>;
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
            get: (id) => this.books.get(id),
            save: (b) => this.books.save(b as Book),
            serialize: (b) => {
                const cleaned = cleanBookForSync(b as Book);
                return { json: JSON.stringify(cleaned), lastActiveAt: tsOf(cleaned) };
            },
            parseRemote: (id, json) => {
                const book = parseBody(id, json, cleanBookForSync);
                if (hasDamagedPart(book)) throw new UnusableBodyError('The cloud version has a damaged message or file');
                return book;
            },
            applyRemoteOver: (b, expected) => writeOver((id, next) => this.books.update(id, next), tsOf, b as Book, expected),
            deleteOver: async (id, expected) => (await this.books.deleteIf(id, b => tsOf(b) === expected)) ?? null,
            timestampOf: (b) => tsOf(b as Book)
        };
    }

    private makeCollectionAdapter(): ResourceAdapter {
        const tsOf = (c: Collection): number => c.updatedAt || 0;
        return {
            list: () => this.collections.list(),
            get: (id) => this.collections.get(id),
            save: (c) => this.collections.save(c as Collection),
            serialize: (c) => {
                const cleaned = cleanCollectionForSync(c as Collection);
                return { json: JSON.stringify(cleaned), lastActiveAt: tsOf(cleaned) };
            },
            parseRemote: (id, json) => parseBody(id, json, cleanCollectionForSync),
            applyRemoteOver: (c, expected) => writeOver((id, next) => this.collections.update(id, next), tsOf, c as Collection, expected),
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
