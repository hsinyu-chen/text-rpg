import { Injectable, inject } from '@angular/core';
import type { BookBackup, BookBackupSide } from '../../models/book-backup.types';
import { Book, ROOT_COLLECTION_ID } from '../../models/types';
import { I18nService } from '../../i18n';
import { BookCopyService, withoutServerCache } from '../book-copy.service';
import { CollectionService } from '../collection.service';
import { BookRepository } from '../storage/book.repository';
import { BookBackupRepository, bookBackupKey, parseBookBackupKey } from './book-backup.repository';
import { holdsAllOf } from './book-containment';
import { cleanBookForSync } from './clean.util';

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
 * per Book, for at most {@link BACKUP_MAX_AGE_DAYS} days from its `replacedAt`.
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
     * rejects only when the version is not stored. Of versions of one Book that contain one another only the one with the
     * most stays, counting from the last time any of them was kept, so a version met again and again takes one place.
     */
    async keep(book: Book, side: BookBackupSide): Promise<void> {
        const earlier = (await this.backups.keys()).filter(key => parseBookBackupKey(key)?.bookId === book.id);
        // The limits drop the earliest, so it comes after every version of the Book kept before, also when the clock was set
        // back or one sync keeps two in the same millisecond.
        const replacedAt = Math.max(Date.now(), ...earlier.map(key => (parseBookBackupKey(key)?.replacedAt ?? 0) + 1));
        const added: BookBackup = { bookId: book.id, name: book.name, replacedAt, side, book };
        await this.backups.put(added);
        try {
            await this.dropContained(added, earlier);
            await this.prune();
        } catch (e) {
            console.error('[BookBackupService] Dropping the versions beyond the limits failed', e);
        }
    }

    /**
     * Puts the version under `earlier` that has all of `added` and more, if any, in the place of `added`, then drops each
     * one under `earlier` that the version there now has all of.
     */
    private async dropContained(added: BookBackup, earlier: readonly string[]): Promise<void> {
        const kept = await Promise.all(earlier.map(async key => ({ key, backup: await this.backups.get(key) })));
        const holds = (a: BookBackup, b: BookBackup) => holdsAllOf(cleanBookForSync(a.book), cleanBookForSync(b.book));
        const most = kept.reduce((held, { backup }) => (backup && holds(backup, held) && !holds(held, backup) ? backup : held), added);
        if (most !== added) await this.backups.put({ ...most, replacedAt: added.replacedAt });
        for (const { key, backup } of kept) if (backup && holds(most, backup)) await this.backups.delete(key);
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
