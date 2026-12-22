import { Injectable, inject } from '@angular/core';
import { IdbBootstrap, IdbStore, settled, type RowUpdate } from './idb-bootstrap.service';
import { Book } from '../../models/types';
import { cleanBookForSync } from '../sync/clean.util';

/** What {@link BookRepository.update} did: the Book as written, or the stored one it left alone. */
export type BookUpdate = RowUpdate<Book>;

@Injectable({ providedIn: 'root' })
export class BookRepository {
    private readonly db = inject(IdbBootstrap).db;
    private store = new IdbStore<Book>(this.db, 'books_store');

    list(): Promise<Book[]> { return this.store.getAll(); }
    get(id: string): Promise<Book | undefined> { return this.store.get(id); }

    /** Run every write through the cleaner so legacy / forward-compat fields
     * (e.g. removed `book.prompts`) never persist past this layer. */
    save(book: Book): Promise<void> {
        const clean = cleanBookForSync(book);
        return this.store.put(clean.id, clean);
    }

    /**
     * One read-write transaction: reads the stored Book, hands it to `next` and writes the cleaned Book
     * `next` returns; `null` leaves the store as it is. `next` runs synchronously inside the transaction;
     * when it throws, nothing is written and its error is the one reported.
     */
    update(id: string, next: (stored: Book | undefined) => Book | null): Promise<BookUpdate> {
        return this.store.update(id, stored => {
            const book = next(stored);
            return book === null ? null : cleanBookForSync(book);
        });
    }

    /**
     * One read-write transaction: while the Book stored under `id` is still at `expected`, stores `copyOf` of
     * it under the copy's own id and leaves `incoming`, or nothing when that is `null`, under `id`. Resolves
     * the copy as written, or `null`, writing nothing, when that Book is gone or at another version.
     */
    async replaceKeepingCopy(id: string, expected: number, incoming: Book | null, copyOf: (stored: Book) => Book): Promise<Book | null> {
        const db = await this.db;
        const tx = db.transaction('books_store', 'readwrite');
        return settled(tx, (async (): Promise<Book | null> => {
            const books = tx.objectStore('books_store');
            const stored = await books.get(id);
            if (!stored || (stored.lastActiveAt || 0) !== expected) return null;
            const copy = cleanBookForSync(copyOf(stored));
            await books.put(copy, copy.id);
            if (incoming) await books.put(cleanBookForSync({ ...incoming, id }), id);
            else await books.delete(id);
            return copy;
        })());
    }

    delete(id: string): Promise<void> { return this.store.delete(id); }

    /** Deletes the stored Book when `matches` holds for it, in one read-write transaction; resolves the Book deleted. */
    deleteIf(id: string, matches: (stored: Book) => boolean): Promise<Book | undefined> {
        return this.store.deleteIf(id, matches);
    }
}
