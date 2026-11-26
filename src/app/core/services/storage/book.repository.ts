import { Injectable, inject } from '@angular/core';
import { IdbBootstrap, IdbStore, settled } from './idb-bootstrap.service';
import { Book } from '../../models/types';
import { cleanBookForSync } from '../sync/clean.util';

/** What {@link BookRepository.update} did: the Book as written, or the stored one it left alone. */
export type BookUpdate = { written: Book } | { written: null; stored: Book | undefined };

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
     * One read-write transaction: reads the stored Book, hands it to `next` and writes what `next`
     * returns; `null` leaves the store as it is. `next` runs synchronously inside the transaction;
     * when it throws, nothing is written and its error is the one reported.
     */
    async update(id: string, next: (stored: Book | undefined) => Book | null): Promise<BookUpdate> {
        const db = await this.db;
        // IndexedDB runs overlapping read-write transactions on one store one after the other, across tabs too.
        const tx = db.transaction('books_store', 'readwrite');
        return settled(tx, (async (): Promise<BookUpdate> => {
            const books = tx.objectStore('books_store');
            const stored = await books.get(id);
            let book: Book | null;
            try {
                book = next(stored);
            } catch (e: unknown) {
                tx.abort();
                throw e;
            }
            if (book === null) return { written: null, stored };
            const clean = cleanBookForSync(book);
            await books.put(clean, id);
            return { written: clean };
        })());
    }

    delete(id: string): Promise<void> { return this.store.delete(id); }
}
