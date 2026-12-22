import { Injectable, inject } from '@angular/core';
import { IdbBootstrap, IdbStore, type RowUpdate } from './idb-bootstrap.service';
import { Collection } from '../../models/types';
import { cleanCollectionForSync } from '../sync/clean.util';

@Injectable({ providedIn: 'root' })
export class CollectionRepository {
    private store = new IdbStore<Collection>(inject(IdbBootstrap).db, 'collections_store');

    list(): Promise<Collection[]> { return this.store.getAll(); }
    get(id: string): Promise<Collection | undefined> { return this.store.get(id); }

    save(collection: Collection): Promise<void> {
        const clean = cleanCollectionForSync(collection);
        return this.store.put(clean.id, clean);
    }

    /** {@link IdbStore.update} of one collection, writing the cleaned collection `next` returns. */
    update(id: string, next: (stored: Collection | undefined) => Collection | null): Promise<RowUpdate<Collection>> {
        return this.store.update(id, stored => {
            const collection = next(stored);
            return collection === null ? null : cleanCollectionForSync(collection);
        });
    }

    delete(id: string): Promise<void> { return this.store.delete(id); }

    /** Deletes the stored collection when `matches` holds for it, in one read-write transaction; resolves the collection deleted. */
    deleteIf(id: string, matches: (stored: Collection) => boolean): Promise<Collection | undefined> {
        return this.store.deleteIf(id, matches);
    }
}
