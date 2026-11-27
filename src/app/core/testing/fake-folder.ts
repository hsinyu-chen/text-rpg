/** A folder of text files as File System Access readers see one, with the failures a picked folder meets. */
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
}

function notFound(): DOMException {
    return new DOMException('A requested file or directory could not be found.', 'NotFoundError');
}

/** A folder holding `files`; it lists files only, and a file handle reads its text. */
export function fakeFolder(files: Readonly<Record<string, string>> = {}): FakeFolder {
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
                    return text;
                },
            };
        },
    });
    const handle = {
        kind: 'directory' as const,
        name: 'picked',
        async *entries() {
            if (folder.listGate) await folder.listGate;
            if (folder.listError) throw folder.listError;
            for (const name of folder.files.keys()) yield [name, fileHandle(name)] as const;
        },
        async getFileHandle(name: string) {
            if (!folder.files.has(name)) throw notFound();
            return fileHandle(name);
        },
    };
    const folder: FakeFolder = {
        files: new Map(Object.entries(files)),
        handle: handle as unknown as FileSystemDirectoryHandle,
        listError: null,
        listGate: null,
        readErrors: new Map(),
    };
    return folder;
}
