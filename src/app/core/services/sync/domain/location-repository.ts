import { BlobStore } from '../blob-store';
import { LOCATION_KEY } from '../layout/sync-paths';

/** The sync location's id, stored as `{ "id": … }`; a file without a string id reads as none. */
export class LocationRepository {
    constructor(private readonly blob: BlobStore) {}

    async read(): Promise<string | null> {
        if (!await this.blob.exists(LOCATION_KEY)) return null;
        const { text } = await this.blob.read(LOCATION_KEY);
        return parseLocationId(text);
    }

    /** Stores a new random id, replacing any file there, and resolves it. */
    async create(): Promise<string> {
        const id = crypto.randomUUID();
        await this.blob.write(LOCATION_KEY, JSON.stringify({ id }));
        return id;
    }
}

function parseLocationId(text: string): string | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    const id = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>)['id'] : undefined;
    return typeof id === 'string' && id !== '' ? id : null;
}
