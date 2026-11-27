import { describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { KVStore } from '../kv/kv-store';
import { InMemoryKVStore } from '../../testing/in-memory-kv-store';
import { SyncBackendResolver } from './sync-backend-resolver.service';
import { SYNC_BACKENDS } from './sync-backends.providers';
import type { SyncBackend, SyncBackendId } from './sync.types';

function backend(id: SyncBackendId, label: string): SyncBackend {
    return { id, label, supportsBackgroundSync: true } as SyncBackend;
}

/** A resolver over `backends`, the active one stored as `active`. */
function resolverOver(backends: readonly SyncBackend[], active: SyncBackendId): SyncBackendResolver {
    TestBed.configureTestingModule({
        providers: [
            { provide: KVStore, useValue: new InMemoryKVStore({ sync_backend: active }) },
            ...backends.map(b => ({ provide: SYNC_BACKENDS, useValue: b, multi: true })),
        ],
    });
    return TestBed.inject(SyncBackendResolver);
}

const ALL = [backend('gdrive', 'Google Drive'), backend('file', 'Local Folder'), backend('s3', 'S3-compatible')];

describe('SyncBackendResolver — the active backend\'s label', () => {
    it.each([
        ['s3', 'S3-compatible'],
        ['gdrive', 'Google Drive'],
        ['file', 'Local Folder'],
    ] as const)('names the %s source as its backend names itself', (id, label) => {
        expect(resolverOver(ALL, id).activeBackendLabel()).toBe(label);
    });

    it('follows the backend made active', () => {
        const resolver = resolverOver(ALL, 's3');

        resolver.setActiveBackend('file');

        expect(resolver.activeBackendLabel()).toBe('Local Folder');
    });

    it('names a source without a registered backend by its id', () => {
        const resolver = resolverOver([backend('s3', 'S3-compatible')], 's3');

        resolver.setActiveBackend('file');

        expect(resolver.activeBackendLabel()).toBe('file');
    });
});
