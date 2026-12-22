import { Injectable, inject } from '@angular/core';
import { Book, ROOT_COLLECTION_ID } from '../models/types';
import { BookRepository } from './storage/book.repository';

/** `book` naming no server cache: the four fields of its KB cache cleared, the rest as it was. */
export function withoutServerCache(book: Book): Book {
    return { ...book, stats: { ...book.stats, kbCacheName: null, kbCacheExpireTime: null, kbCacheTokens: 0, kbCacheHash: null } };
}

/** Making a Book a new one with a name of its own; the callers pass the name already translated. */
@Injectable({ providedIn: 'root' })
export class BookCopyService {
    private readonly books = inject(BookRepository);

    /**
     * Returns `base`, or `base-1` / `base-2` / … if a book with that name already
     * exists in the same collection — keeps auto-generated `Act.N` names from
     * silently colliding when the act number can't advance (e.g. a fresh KB).
     */
    async uniqueName(base: string, collectionId: string): Promise<string> {
        const taken = new Set(
            (await this.books.list())
                .filter(b => (b.collectionId || ROOT_COLLECTION_ID) === collectionId)
                .map(b => b.name)
        );
        if (!taken.has(base)) return base;
        let i = 1;
        while (taken.has(`${base}-${i}`)) i++;
        return `${base}-${i}`;
    }

    /** `book` as a new Book named `name`: a new id, created and active now, the rest as it was, its server cache included. */
    asCopy(book: Book, name: string): Book {
        const now = Date.now();
        return { ...book, id: crypto.randomUUID(), name, createdAt: now, lastActiveAt: now };
    }
}
