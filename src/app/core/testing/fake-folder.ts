/** A folder of text files as File System Access shows one, with the failures a picked folder meets. */
export interface FakeFolder {
    /** The files the folder holds, by name. */
    readonly files: Map<string, string>;
    readonly handle: FileSystemDirectoryHandle;
    /** Set, listing the folder rejects with it, as it does for a folder renamed, moved or no longer allowed. */
    listError: unknown;
    /** Set, listing the folder waits for it before it lists or rejects. */
    listGate: Promise<void> | null;
    /** Reading the file of a name here rejects with the error given. */
    readonly readErrors: Map<string, unknown>;
    /** Writing the file of a name here rejects with the error given, once the file is there. */
    readonly writeErrors: Map<string, unknown>;
    /** Set, the folder is moved away once the file of that name is read: every later lookup and listing rejects with NotFoundError. */
    goneAfterReading: string | null;
}

function notFound(): DOMException {
    return new DOMException('A requested file or directory could not be found.', 'NotFoundError');
}

/**
 * A folder holding `files`; it lists files only. A file handle reads its text, and writes it as the browser does:
 * asking for a file to create makes a blank one at once, whose text comes when the write is closed.
 */
export function fakeFolder(files: Readonly<Record<string, string>> = {}): FakeFolder {
    let gone = false;
    const fileHandle = (name: string) => ({
        kind: 'file' as const,
        name,
        async getFile() {
            return {
                name,
                async text() {
                    if (folder.readErrors.has(name)) throw folder.readErrors.get(name);
                    const text = folder.files.get(name);
                    if (text === undefined) throw notFound();
                    if (name === folder.goneAfterReading) gone = true;
                    return text;
                },
            };
        },
        async createWritable() {
            let written = '';
            return {
                async write(text: string) {
                    if (folder.writeErrors.has(name)) throw folder.writeErrors.get(name);
                    written += text;
                },
                async close() { folder.files.set(name, written); },
                async abort() { /* drops what was written */ },
            };
        },
    });
    const handle = {
        kind: 'directory' as const,
        name: 'picked',
        async *entries() {
            if (folder.listGate) await folder.listGate;
            if (gone) throw notFound();
            if (folder.listError) throw folder.listError;
            for (const name of folder.files.keys()) yield [name, fileHandle(name)] as const;
        },
        async getFileHandle(name: string, options?: { create?: boolean }) {
            if (gone) throw notFound();
            if (!folder.files.has(name)) {
                if (!options?.create) throw notFound();
                folder.files.set(name, '');
            }
            return fileHandle(name);
        },
        async removeEntry(name: string) {
            if (!folder.files.delete(name)) throw notFound();
        },
    };
    const folder: FakeFolder = {
        files: new Map(Object.entries(files)),
        handle: handle as unknown as FileSystemDirectoryHandle,
        listError: null,
        listGate: null,
        readErrors: new Map(),
        writeErrors: new Map(),
        goneAfterReading: null,
    };
    return folder;
}
