import { vi } from 'vitest';

interface StoredDatabase {
    version: number;
    readonly stores: Map<string, Map<string, unknown>>;
}

class FakeRequest extends EventTarget {
    result: unknown = undefined;
    error: DOMException | null = null;
    transaction: FakeTransaction | null = null;
}

class FakeTransaction extends EventTarget {
    readonly error = null;
    private pending = 0;

    constructor(private readonly data: StoredDatabase, readonly objectStoreNames: readonly string[]) {
        super();
        this.completeWhenIdle();
    }

    objectStore(name: string): FakeObjectStore {
        const rows = this.data.stores.get(name);
        if (!rows) throw new DOMException(`No object store '${name}'.`, 'NotFoundError');
        return new FakeObjectStore(this, rows);
    }

    /** Fires `success` with what `read` returns, on `request`; the transaction completes once a task ends with no request pending. */
    run(read: () => unknown, request = new FakeRequest()): FakeRequest {
        this.pending++;
        setTimeout(() => {
            request.result = read();
            request.dispatchEvent(new Event('success'));
            this.pending--;
            this.completeWhenIdle();
        });
        return request;
    }

    private completeWhenIdle(): void {
        setTimeout(() => {
            if (this.pending === 0) this.dispatchEvent(new Event('complete'));
        });
    }
}

class FakeObjectStore {
    constructor(private readonly tx: FakeTransaction, private readonly rows: Map<string, unknown>) {}

    get(key: string): FakeRequest { return this.tx.run(() => structuredClone(this.rows.get(key))); }
    getAllKeys(): FakeRequest { return this.tx.run(() => [...this.rows.keys()].sort()); }
    delete(key: string): FakeRequest { return this.tx.run(() => { this.rows.delete(key); }); }

    put(value: unknown, key: string): FakeRequest {
        const stored: unknown = structuredClone(value);
        return this.tx.run(() => {
            this.rows.set(key, stored);
            return key;
        });
    }

    openCursor(): FakeRequest {
        const cursor = new FakeCursor(this.tx, this.rows);
        return this.tx.run(() => cursor.at(0), cursor.request);
    }
}

class FakeCursor {
    readonly request = new FakeRequest();
    value: unknown;
    private index = 0;

    constructor(private readonly tx: FakeTransaction, private readonly rows: Map<string, unknown>) {}

    at(index: number): this | null {
        const key = [...this.rows.keys()].sort()[index];
        if (key === undefined) return null;
        this.index = index;
        this.value = structuredClone(this.rows.get(key));
        return this;
    }

    continue(): void {
        this.tx.run(() => this.at(this.index + 1), this.request);
    }
}

class FakeDatabase extends EventTarget {
    constructor(private readonly data: StoredDatabase, private readonly onClose: () => void) {
        super();
    }

    get objectStoreNames(): { contains(name: string): boolean } {
        return { contains: name => this.data.stores.has(name) };
    }

    createObjectStore(name: string): void { this.data.stores.set(name, new Map()); }

    transaction(names: string | readonly string[]): FakeTransaction {
        return new FakeTransaction(this.data, typeof names === 'string' ? [names] : names);
    }

    close(): void { this.onClose(); }
}

/** What an origin's IndexedDB holds, behind the globals `idb` uses; `vi.unstubAllGlobals()` takes it away. */
export interface FakeIndexedDb {
    readonly databases: Map<string, StoredDatabase>;
    /** The name and version of each open asked for, in order. */
    readonly opened: [string, number][];
    /** The number of connections open now. */
    connections: number;
    /** What every open fails with while one is set. */
    failure: DOMException | null;
}

/** Stubs the IndexedDB globals with an in-memory origin: string keys, one connection's requests in order, no aborts. */
export function stubIndexedDb(): FakeIndexedDb {
    const origin: FakeIndexedDb = { databases: new Map(), opened: [], connections: 0, failure: null };
    const open = (name: string, version: number): FakeRequest => {
        origin.opened.push([name, version]);
        const request = new FakeRequest();
        setTimeout(() => {
            const stored = origin.databases.get(name)?.version ?? 0;
            const failure = origin.failure ?? (stored > version ? new DOMException('The stored version is higher.', 'VersionError') : null);
            if (failure) {
                request.error = failure;
                request.dispatchEvent(new Event('error'));
                return;
            }
            const data = origin.databases.get(name) ?? { version: 0, stores: new Map<string, Map<string, unknown>>() };
            origin.databases.set(name, data);
            request.result = new FakeDatabase(data, () => { origin.connections--; });
            if (stored < version) {
                data.version = version;
                request.transaction = new FakeTransaction(data, []);
                request.dispatchEvent(Object.assign(new Event('upgradeneeded'), { oldVersion: stored, newVersion: version }));
            }
            origin.connections++;
            request.dispatchEvent(new Event('success'));
        });
        return request;
    };
    vi.stubGlobal('indexedDB', { open });
    vi.stubGlobal('IDBRequest', FakeRequest);
    vi.stubGlobal('IDBTransaction', FakeTransaction);
    vi.stubGlobal('IDBObjectStore', FakeObjectStore);
    vi.stubGlobal('IDBCursor', FakeCursor);
    vi.stubGlobal('IDBDatabase', FakeDatabase);
    vi.stubGlobal('IDBIndex', class {});
    return origin;
}
