import { beforeEach, describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { KVStore } from '../../kv/kv-store';
import { InMemoryKVStore } from '../../../testing/in-memory-kv-store';
import type { S3Config } from '../sync.types';
import { S3ConfigService } from './s3-config.service';

const CONFIG: S3Config = {
    endpoint: 'https://s3.example.test',
    region: 'us-east-1',
    bucket: 'spec-bucket',
    accessKeyId: 'spec-access',
    secretAccessKey: 'spec-secret',
    forcePathStyle: true,
};

describe('S3ConfigService other allowed origins', () => {
    let kv: InMemoryKVStore;

    /** A service reading what an earlier one stored, as a reload does. */
    function reload(): S3ConfigService {
        TestBed.resetTestingModule();
        TestBed.configureTestingModule({ providers: [{ provide: KVStore, useValue: kv }] });
        return TestBed.inject(S3ConfigService);
    }

    beforeEach(() => {
        kv = new InMemoryKVStore();
    });

    it('stores them one per line under sync_s3_extra_origins and reads them back', () => {
        reload().save({ ...CONFIG, extraOrigins: ['https://127.0.0.1:4700', 'tauri://localhost'] });

        expect(kv.get('sync_s3_extra_origins')).toBe('https://127.0.0.1:4700\ntauri://localhost');
        expect(reload().config()).toEqual({ ...CONFIG, extraOrigins: ['https://127.0.0.1:4700', 'tauri://localhost'] });
    });

    it('removes the key when a config without them is saved, and reads none back', () => {
        const service = reload();
        service.save({ ...CONFIG, extraOrigins: ['tauri://localhost'] });

        service.save({ ...CONFIG, extraOrigins: [] });

        expect(kv.get('sync_s3_extra_origins')).toBeNull();
        expect(reload().config()?.extraOrigins).toBeUndefined();
    });

    it('removes them with the rest of the config', () => {
        const service = reload();
        service.save({ ...CONFIG, extraOrigins: ['tauri://localhost'] });

        service.save(null);

        expect(kv.keys()).toEqual([]);
    });
});
