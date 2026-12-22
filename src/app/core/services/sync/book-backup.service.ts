import { Injectable, inject } from '@angular/core';
import type { BookBackupSide } from '../../models/book-backup.types';
import { Book, ROOT_COLLECTION_ID } from '../../models/types';
import { I18nService } from '../../i18n';
import { BookCopyService, withoutServerCache } from '../book-copy.service';
import { CollectionService } from '../collection.service';
import { BookRepository } from '../storage/book.repository';
import { BookBackupRepository, bookBackupKey, parseBookBackupKey } from './book-backup.repository';

/** How many versions of one Book are kept, the newest ones. */
export const BACKUPS_PER_BOOK = 3;
/** How many days a version is kept. */
export const BACKUP_MAX_AGE_DAYS = 14;
const BACKUP_MAX_AGE_MS = BACKUP_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

/** A kept version as a list shows it, without its Book. */
export interface BookBackupEntry {
    readonly key: string;
    readonly name: string;
    readonly replacedAt: number;
    readonly side: BookBackupSide;
}

/**
 * The versions of Books that a sync on this device replaced or deleted, kept on this device: at most {@link BACKUPS_PER_BOOK}
 * per Book, for at most {@link BACKUP_MAX_AGE_DAYS} days.
 */
@Injectable({ providedIn: 'root' })
export class BookBackupService {
    private readonly backups = inject(BookBackupRepository);
    private readonly books = inject(BookRepository);
    private readonly bookCopy = inject(BookCopyService);
    private readonly collections = inject(CollectionService);
    private readonly i18n = inject(I18nService);

    /**
     * Keeps `book` as the version on `side` that a sync replaces or deletes now, then drops the versions beyond the limits;
     * rejects only when the version is not stored. That version (`lastActiveAt`) of the Book takes one place however
     * often it is kept, as by a sync that is retried after keeping it, and counts from the last time.
     */
    async keep(book: Book, side: BookBackupSide): Promise<void> {
        let replacedAt = Date.now();
        // A deletion can keep this device's version and the cloud's within one millisecond.
        while (await this.holdsAnother(book, bookBackupKey(book.id, replacedAt))) replacedAt++;
        await this.backups.put({ bookId: book.id, name: book.name, replacedAt, side, book });
        try {
            await this.dropEarlier(book, bookBackupKey(book.id, replacedAt));
            await this.prune();
        } catch (e) {
            console.error('[BookBackupService] Dropping the versions beyond the limits failed', e);
        }
    }

    /** Whether `key` is taken by another version of `book`. */
    private async holdsAnother(book: Book, key: string): Promise<boolean> {
        const held = await this.backups.get(key);
        return held !== undefined && held.book.lastActiveAt !== book.lastActiveAt;
    }

    /** Drops the version of `book` wherever it is kept but under `key`. */
    private async dropEarlier(book: Book, key: string): Promise<void> {
        for (const other of await this.backups.keys()) {
            if (other === key || parseBookBackupKey(other)?.bookId !== book.id) continue;
            if ((await this.backups.get(other))?.book.lastActiveAt === book.lastActiveAt) await this.backups.delete(other);
        }
    }

    /** Every kept version within the limits, newest first; those beyond them are dropped, as no sync may have run for long. */
    async list(): Promise<BookBackupEntry[]> {
        await this.prune();
        const entries = await this.backups.mapAll(({ bookId, name, replacedAt, side }): BookBackupEntry => (
            { key: bookBackupKey(bookId, replacedAt), name, replacedAt, side }
        ));
        return entries.sort((a, b) => b.replacedAt - a.replacedAt);
    }

    /**
     * Saves the version kept under `key` as a new Book named as restored, in its folder or, when that folder is
     * gone, the root one, naming no server cache; no other Book is touched. Resolves the new Book, or `null` when
     * the version is no longer kept.
     */
    async restoreAsNew(key: string): Promise<Book | null> {
        const backup = await this.backups.get(key);
        if (!backup) return null;
        const kept = backup.book.collectionId || ROOT_COLLECTION_ID;
        const collectionId = await this.collections.exists(kept) ? kept : ROOT_COLLECTION_ID;
        const name = await this.bookCopy.uniqueName(this.i18n.translate('ui.RESTORED_COPY_NAME', { name: backup.name }), collectionId);
        const copy = this.bookCopy.asCopy({ ...withoutServerCache(backup.book), collectionId }, name);
        await this.books.save(copy);
        return copy;
    }

    remove(key: string): Promise<void> {
        return this.backups.delete(key);
    }

    /** Drops each Book's versions beyond its newest {@link BACKUPS_PER_BOOK}, and every version older than {@link BACKUP_MAX_AGE_DAYS} days. */
    async prune(): Promise<void> {
        const now = Date.now();
        const byBook = new Map<string, { key: string; replacedAt: number }[]>();
        for (const key of await this.backups.keys()) {
            const parsed = parseBookBackupKey(key);
            if (!parsed) continue;
            const kept = byBook.get(parsed.bookId) ?? [];
            kept.push({ key, replacedAt: parsed.replacedAt });
            byBook.set(parsed.bookId, kept);
        }
        const doomed = [...byBook.values()].flatMap(kept => kept
            .sort((a, b) => b.replacedAt - a.replacedAt)
            .filter((backup, i) => i >= BACKUPS_PER_BOOK || now - backup.replacedAt > BACKUP_MAX_AGE_MS));
        for (const { key } of doomed) await this.backups.delete(key);
    }
}
