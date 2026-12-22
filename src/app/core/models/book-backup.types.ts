import type { Book } from './types';

/** Whose version a backup holds: this device's, or the cloud's. */
export type BookBackupSide = 'local' | 'remote';

/** A version of a Book that a sync on this device replaced or deleted, kept on this device only. */
export interface BookBackup {
    readonly bookId: string;
    /** The Book's name in that version. */
    readonly name: string;
    readonly replacedAt: number;
    readonly side: BookBackupSide;
    readonly book: Book;
}
