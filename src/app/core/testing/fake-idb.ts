interface Request {
    readonly store: string;
    readonly op: 'get' | 'put' | 'delete' | 'clear';
    readonly arg: unknown;
}

/** One Map store per name; a transaction applies its writes in order once it is done, and nothing when aborted. */
export class FakeDb {
    readonly stores: Map<string, Map<string, unknown>>;
    readonly transactions: FakeTx[] = [];

    constructor(storeNames: readonly string[]) {
        this.stores = new Map(storeNames.map(name => [name, new Map<string, unknown>()]));
    }

    transaction(names: string | readonly string[], mode: IDBTransactionMode = 'readonly'): FakeTx {
        const tx = new FakeTx(this, typeof names === 'string' ? [names] : [...names], mode);
        this.transactions.push(tx);
        return tx;
    }
}

export class FakeTx {
    readonly requests: Request[] = [];
    readonly done: Promise<void>;
    aborted = false;
    private readonly writes: (() => void)[] = [];

    constructor(private readonly db: FakeDb, readonly names: readonly string[], readonly mode: IDBTransactionMode) {
        this.done = new Promise<void>((resolve, reject) => setTimeout(() => {
            if (this.aborted) {
                reject(new Error('AbortError'));
                return;
            }
            for (const write of this.writes) write();
            resolve();
        }));
    }

    objectStore(name: string) {
        if (!this.names.includes(name)) throw new Error(`'${name}' is not in the transaction.`);
        const map = this.db.stores.get(name) ?? new Map<string, unknown>();
        const request = <T>(op: Request['op'], arg: unknown, value: () => T): Promise<T> => {
            this.requests.push({ store: name, op, arg });
            return Promise.resolve(value());
        };
        const write = (op: 'put' | 'delete' | 'clear', arg: unknown, apply: () => void): Promise<void> => {
            if (this.mode === 'readonly') throw new Error('ReadOnlyError');
            this.writes.push(apply);
            return request(op, arg, () => undefined);
        };
        return {
            get: (key: string) => request('get', key, () => map.get(key)),
            put: (value: unknown, key: string) => write('put', { key, value }, () => map.set(key, value)),
            delete: (key: string) => write('delete', key, () => map.delete(key)),
            clear: () => write('clear', undefined, () => map.clear()),
        };
    }

    abort(): void {
        this.aborted = true;
    }
}
