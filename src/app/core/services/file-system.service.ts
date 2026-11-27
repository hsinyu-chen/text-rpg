import { Injectable, inject, signal, computed } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FileSystemWindow } from '../models/types';
import { FileRepository } from './storage/file.repository';
import { LOCALES } from '../constants/locales';
import { FILENAME_MIGRATIONS } from '../constants/migrations';
import { readFileText } from './sync/fsa-utils';

/** Why a folder load was refused: the folder cannot be listed, or it holds no story file. */
export type FolderRefusal = 'unreadable' | 'noStoryFiles';

/** A folder load refused before anything was written. */
export class FolderRefusedError extends Error {
    constructor(readonly reason: FolderRefusal) {
        super(`The folder was refused: ${reason}`);
        this.name = 'FolderRefusedError';
    }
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
     * Helper to normalize file content:
     * 1. Remove BOM
     * 2. Convert CRLF to LF
     */
    private normalizeContent(content: string): string {
        return content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    }

    /**
     * Prompts the user to select a directory using the File System Access API.
     * @returns The directory handle of the selected folder.
     */
    async selectDirectory(): Promise<FileSystemDirectoryHandle> {
        try {
            const handle = await (window as unknown as FileSystemWindow).showDirectoryPicker();
            this.directoryHandle.set(handle);
            return handle;
        } catch (err) {
            console.error('Directory selection failed or cancelled', err);
            throw err;
        }
    }

    /**
     * Replaces `file_store` with the known story files the picked folder holds, once every one of them is read;
     * a known file the folder lacks is left out. Rejects, writing nothing, with a {@link FolderRefusedError} when
     * no folder is picked, when the folder cannot be listed before or after its files are read (dropping it while
     * it is still the picked folder), or when it holds no story file, and with the read's error when reading a
     * file fails.
     */
    async syncDiskToDb(): Promise<void> {
        const dir = this.directoryHandle();
        if (!dir) throw new FolderRefusedError('unreadable');
        await this.ensureListable(dir);

        // Aggregate known story files from all locales
        const storyFiles = new Set<string>();
        Object.values(LOCALES).forEach(locale => {
            Object.values(locale.coreFilenames).forEach(filename => {
                storyFiles.add(filename);
            });
        });

        const read = new Map<string, string>();
        for (const filename of storyFiles) {
            const text = await this.readStoryFile(dir, filename);
            if (text !== null) read.set(filename, this.normalizeContent(text));
        }
        // A folder moved away part-way reads as lacking every file after that point, so it must still list.
        await this.ensureListable(dir);
        if (read.size === 0) throw new FolderRefusedError('noStoryFiles');
        await this.files.replaceAll(read);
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

    /** `filename`'s text in `dir`, read under its legacy name when only that one is there; `null` when neither is. */
    private async readStoryFile(dir: FileSystemDirectoryHandle, filename: string): Promise<string | null> {
        const text = await readFileText(dir, filename);
        if (text !== null) return text;
        // //MIGRATION CODE START - Try new filename first, fallback to legacy
        const legacyName = Object.entries(FILENAME_MIGRATIONS)
            .find(([, newName]) => newName === filename)?.[0];
        if (!legacyName) return null;
        const legacy = await readFileText(dir, legacyName);
        if (legacy !== null) console.log(`[Migration] Found legacy file: ${legacyName} → saving as ${filename}`);
        return legacy;
        // //MIGRATION CODE END
    }



    /**
     * Reads the text content of a file within a directory handle.
     * @param handle The directory handle.
     * @param filename The name of the file to read.
     * @returns The file content as a string.
     */
    async readFromDiskHandle(handle: FileSystemDirectoryHandle, filename: string): Promise<string> {
        try {
            const fileHandle = await handle.getFileHandle(filename);
            const file = await fileHandle.getFile();
            const raw = await file.text();
            return this.normalizeContent(raw);
        } catch (err) {
            console.warn(`File ${filename} not found in selected directory.`);
            throw err;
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
        return this.normalizeContent(raw);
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
     * Compares IndexedDB contents with the physical disk files.
     * @returns A list of files and their difference status.
     */
    async compareStorageToDisk(handle: FileSystemDirectoryHandle): Promise<{ name: string, dbContent: string, diskContent: string, status: 'changed' | 'identical' | 'new_in_db' | 'new_on_disk' }[]> {
        const dbFiles = await this.files.list();
        const results: { name: string, dbContent: string, diskContent: string, status: 'changed' | 'identical' | 'new_in_db' | 'new_on_disk' }[] = [];

        // Aggregate known story files from all locales
        const storyFiles = new Set<string>();
        Object.values(LOCALES).forEach(locale => {
            Object.values(locale.coreFilenames).forEach(filename => {
                storyFiles.add(filename);
            });
        });

        for (const filename of storyFiles) {
            const dbFile = dbFiles.find(f => f.name === filename);
            let diskContent: string | null = null;
            try {
                const fileHandle = await handle.getFileHandle(filename);
                const file = await fileHandle.getFile();
                diskContent = await file.text();
            } catch {
                diskContent = null;
            }

            const dbContent = dbFile?.content || '';
            const actualDisk = diskContent || '';

            if (dbFile && diskContent !== null) {
                if (dbContent === actualDisk) {
                    results.push({ name: filename, dbContent, diskContent: actualDisk, status: 'identical' });
                } else {
                    results.push({ name: filename, dbContent, diskContent: actualDisk, status: 'changed' });
                }
            } else if (dbFile && diskContent === null) {
                results.push({ name: filename, dbContent, diskContent: '', status: 'new_in_db' });
            } else if (!dbFile && diskContent !== null) {
                results.push({ name: filename, dbContent: '', diskContent: actualDisk, status: 'new_on_disk' });
            }
        }

        return results;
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

    /**
     * Low-level write to a directory handle.
     * Used only during manual sync to local disk.
     */
    async writeToDiskHandle(handle: FileSystemDirectoryHandle, filename: string, content: string): Promise<void> {
        try {
            const fileHandle = await handle.getFileHandle(filename, { create: true });
            const writable = await fileHandle.createWritable();
            await writable.write(content);
            await writable.close();
        } catch (err) {
            console.error(`Failed to write file ${filename} to disk`, err);
            throw err;
        }
    }

    // ========== Save Slot Management (Local Folder Sync) ==========

    /**
     * Gets or creates the 'saves' subdirectory within the current directory handle.
     */
}
