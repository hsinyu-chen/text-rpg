import { Injectable } from '@angular/core';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { BookBackup } from '../../models/book-backup.types';

const KEY_SEPARATOR = '|';

/** `<bookId>|<replacedAt>`. */
export function bookBackupKey(bookId: string, replacedAt: number): string {
    return `${bookId}${KEY_SEPARATOR}${replacedAt}`;
}

/** The Book and time a {@link bookBackupKey} names; `null` for a key of another shape. */
export function parseBookBackupKey(key: string): { readonly bookId: string; readonly replacedAt: number } | null {
    const at = key.lastIndexOf(KEY_SEPARATOR);
    const time = key.slice(at + KEY_SEPARATOR.length);
    if (at <= 0 || !/^\d+$/.test(time)) return null;
    return { bookId: key.slice(0, at), replacedAt: Number(time) };
}

const STORE = 'book_backups_store';

interface BackupsDB extends DBSchema {
    [STORE]: {
        key: string;
        value: BookBackup;
    };
}

/**
 * `book_backups_store`, keyed by {@link bookBackupKey}, in a database of its own: `TextRPG_DB` keeps its version, so every
 * build can open it. Each call opens the database and closes it again, so one that does not open fails only that call.
 */
@Injectable({ providedIn: 'root' })
export class BookBackupRepository {
    put(backup: BookBackup): Promise<void> {
        return this.withDb(async db => { await db.put(STORE, backup, bookBackupKey(backup.bookId, backup.replacedAt)); });
    }

    get(key: string): Promise<BookBackup | undefined> {
        return this.withDb(db => db.get(STORE, key));
    }

    /** Reads keys only. */
    keys(): Promise<string[]> {
        return this.withDb(db => db.getAllKeys(STORE));
    }

    /** What `map` returns of each backup, read one at a time. */
    mapAll<T>(map: (backup: BookBackup) => T): Promise<T[]> {
        return this.withDb(async db => {
            const results: T[] = [];
            let cursor = await db.transaction(STORE).store.openCursor();
            while (cursor) {
                results.push(map(cursor.value));
                cursor = await cursor.continue();
            }
            return results;
        });
    }

    delete(key: string): Promise<void> {
        return this.withDb(db => db.delete(STORE, key));
    }

    private async withDb<T>(work: (db: IDBPDatabase<BackupsDB>) => Promise<T>): Promise<T> {
        const db = await openDB<BackupsDB>('TextRPG_Backups', 1, {
            upgrade: created => { created.createObjectStore(STORE); },
        });
        try {
            return await work(db);
        } finally {
            db.close();
        }
    }
}
