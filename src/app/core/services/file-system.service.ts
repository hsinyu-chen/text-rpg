import { Injectable, inject, signal, computed } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FileSystemWindow } from '../models/types';
import { FileRepository } from './storage/file.repository';
import { LOCALES } from '../constants/locales';
import { FILENAME_MIGRATIONS } from '../constants/migrations';
import { normalizeText } from '../utils/normalize-text.util';
import { isNotFound, readFileText } from './sync/fsa-utils';

/** Why a folder load was refused: the folder cannot be listed, or it holds no story file. */
export type FolderRefusal = 'unreadable' | 'noStoryFiles';

/** A folder load refused before anything was written. */
export class FolderRefusedError extends Error {
    constructor(readonly reason: FolderRefusal) {
        super(`The folder was refused: ${reason}`);
        this.name = 'FolderRefusedError';
    }
}

/** A story file the folder has but that could not be read: locked by another program, or not allowed. */
export class StoryFileUnreadableError extends Error {
    constructor(readonly filename: string, cause: unknown) {
        super(`Reading ${filename} failed: ${String(cause)}`, { cause });
        this.name = 'StoryFileUnreadableError';
    }
}

/** The normalized text of a story file in the Book and in the folder; null on a side without the file. */
export interface ComparedFile {
    readonly name: string;
    readonly book: string | null;
    readonly folder: string | null;
}

/** The text of a file of a Book, undefined when it has none of that name, as a {@link ComparedFile} holds it. */
export function comparedBookText(text: string | undefined): string | null {
    return text === undefined ? null : normalizeText(text);
}

@Injectable({
    providedIn: 'root'
})
export class FileSystemService {
    directoryHandle = signal<FileSystemDirectoryHandle | null>(null);

    hasHandle = computed(() => !!this.directoryHandle());

    private http = inject(HttpClient);
    private files = inject(FileRepository);

    /**
     * Opens the folder picker and takes the folder picked. Null, with nothing changed, when the player closes the picker;
     * rejects when it fails.
     */
    async selectDirectory(): Promise<FileSystemDirectoryHandle | null> {
        try {
            const handle = await (window as unknown as FileSystemWindow).showDirectoryPicker();
            this.directoryHandle.set(handle);
            return handle;
        } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') return null;
            throw err;
        }
    }

    /** The story files of every locale, by name. */
    private knownStoryFiles(): Set<string> {
        return new Set(Object.values(LOCALES).flatMap(locale => Object.values(locale.coreFilenames)));
    }

    /**
     * Replaces `file_store` with the known story files the picked folder holds, once every one of them is read;
     * a known file the folder lacks is left out. Rejects, writing nothing, as {@link readStoryFiles} does, and
     * with a {@link FolderRefusedError} when no folder is picked or it holds no story file.
     */
    async syncDiskToDb(): Promise<void> {
        const dir = this.directoryHandle();
        if (!dir) throw new FolderRefusedError('unreadable');
        const read = await this.readStoryFiles(dir);
        if (read.size === 0) throw new FolderRefusedError('noStoryFiles');
        await this.files.replaceAll(read);
    }

    /**
     * The known story files `dir` holds, by name. Rejects with a {@link FolderRefusedError} when the folder cannot be
     * listed before or after the reads, dropping it while it is still the picked folder, and with a
     * {@link StoryFileUnreadableError} when reading a file fails.
     */
    private async readStoryFiles(dir: FileSystemDirectoryHandle): Promise<Map<string, string>> {
        await this.ensureListable(dir);
        const read = new Map<string, string>();
        for (const filename of this.knownStoryFiles()) {
            const text = await this.readStoryFile(dir, filename);
            if (text !== null) read.set(filename, text);
        }
        // A folder moved away part-way reads as lacking every file after that point, so it must still list.
        await this.ensureListable(dir);
        return read;
    }

    /** Refuses `dir` as unreadable when listing it fails, dropping it while it is still the picked folder. */
    private async ensureListable(dir: FileSystemDirectoryHandle): Promise<void> {
        try {
            await dir.entries().next();
        } catch (e) {
            console.warn('[FileSystemService] Listing the picked folder failed', e);
            if (this.directoryHandle() === dir) this.directoryHandle.set(null);
            throw new FolderRefusedError('unreadable');
        }
    }

    /**
     * `filename`'s normalized text in `dir`, read under its legacy name when only that one is there; null when neither
     * is. Rejects with a {@link StoryFileUnreadableError}, naming the file as the folder does, when reading it fails.
     */
    async readStoryFile(dir: FileSystemDirectoryHandle, filename: string): Promise<string | null> {
        const text = await this.readNormalized(dir, filename);
        if (text !== null) return text;
        // //MIGRATION CODE START - Try new filename first, fallback to legacy
        const legacyName = Object.entries(FILENAME_MIGRATIONS)
            .find(([, newName]) => newName === filename)?.[0];
        return legacyName ? this.readNormalized(dir, legacyName) : null;
        // //MIGRATION CODE END
    }

    private async readNormalized(dir: FileSystemDirectoryHandle, name: string): Promise<string | null> {
        try {
            const text = await readFileText(dir, name);
            return text === null ? null : normalizeText(text);
        } catch (e) {
            throw new StoryFileUnreadableError(name, e);
        }
    }

    /**
     * Fetches a file's content from the application's assets or via HTTP.
     * @param path The URL or relative path to the asset.
     * @returns The file content as a string.
     */
    async getFallbackContent(path: string): Promise<string> {
        const cacheBuster = `?t=${Date.now()}`;
        const raw = await firstValueFrom(this.http.get(path + cacheBuster, { responseType: 'text' }));
        return normalizeText(raw);
    }

    /**
     * Loads initial files.
     * Logic: Loads system files from assets, and story files from the selected directory.
     */
    /**
     * Loads system files from assets and story files from the selected directory.
     * @returns A map of file paths to their content strings.
     */
    /**
     * Loads story files from the persistent store (IndexedDB).
     * @returns A map of file paths to their content strings.
     */
    async loadInitialFiles(): Promise<Map<string, { content: string, tokens?: number }>> {
        const files = new Map<string, { content: string, tokens?: number }>();

        // Load story files from DB
        const dbFiles = await this.files.list();
        if (dbFiles && dbFiles.length > 0) {
            dbFiles.forEach(f => {
                files.set(f.name, { content: f.content, tokens: f.tokens });
            });
        }

        return files;
    }

    /**
     * Captures a directory handle from the user.
     */
    async getDirectoryHandle(): Promise<FileSystemDirectoryHandle> {
        const handle = await (window as unknown as FileSystemWindow).showDirectoryPicker();
        this.directoryHandle.set(handle);
        return handle;
    }

    /**
     * The known story files that `files`, the open Book's by name, or the folder holds, with the text of each side.
     * Rejects as {@link readStoryFiles} does.
     */
    async compareWithDisk(files: ReadonlyMap<string, string>, handle: FileSystemDirectoryHandle): Promise<ComparedFile[]> {
        const inFolder = await this.readStoryFiles(handle);
        return [...this.knownStoryFiles()]
            .filter(name => files.has(name) || inFolder.has(name))
            .map(name => ({ name, book: comparedBookText(files.get(name)), folder: inFolder.get(name) ?? null }));
    }

    /**
     * Reads a file. Strictly from DB.
     */
    async readTextFile(filename: string): Promise<string> {
        const fromDb = await this.files.get(filename);
        if (fromDb) return fromDb.content;
        throw new Error(`File ${filename} not found in database.`);
    }

    /**
     * Writes content to a file. Strictly to DB.
     */
    async writeTextFile(filename: string, content: string): Promise<void> {
        await this.files.save(filename, content);
    }

    /** Writes `content` as the file `filename`; a write that fails leaves the folder as it was. */
    async writeToDiskHandle(handle: FileSystemDirectoryHandle, filename: string, content: string): Promise<void> {
        const existed = await handle.getFileHandle(filename).then(() => true, (e: unknown) => {
            if (isNotFound(e)) return false;
            throw e;
        });
        let writable: FileSystemWritableFileStream | undefined;
        try {
            // `create: true` makes an empty file under the final name at once; the text replaces it only on `close()`.
            const fileHandle = await handle.getFileHandle(filename, { create: true });
            writable = await fileHandle.createWritable();
            await writable.write(content);
            await writable.close();
        } catch (e) {
            await writable?.abort().catch((cleanup: unknown) => console.warn('[FileSystemService] Aborting a failed write failed', cleanup));
            if (!existed) await handle.removeEntry(filename).catch((cleanup: unknown) => console.warn('[FileSystemService] Removing an unwritten file failed', cleanup));
            throw e;
        }
    }
}
