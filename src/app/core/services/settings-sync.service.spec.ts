import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';
import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryKVStore } from '../testing/in-memory-kv-store';
import { WINDOW } from '../tokens/window.token';
import { BRIDGE_CLIENT_ID_KEY, BRIDGE_ENABLED_KEY, BRIDGE_EVAL_ENABLED_KEY, BRIDGE_URL_KEY } from './dev/bridge-setting-keys';
import { KVStore } from './kv/kv-store';
import { LoadingService } from './loading.service';
import { SettingsSyncService } from './settings-sync.service';
import { SyncService } from './sync/sync.service';

describe('SettingsSyncService', () => {
    let kv: InMemoryKVStore;
    let service: SettingsSyncService;

    beforeEach(() => {
        kv = new InMemoryKVStore({ app_font_size: '18', other: 'x' });
        TestBed.configureTestingModule({
            providers: [
                { provide: KVStore, useValue: kv },
                { provide: SyncService, useValue: {} },
                { provide: LoadingService, useValue: {} },
                { provide: MatSnackBar, useValue: {} },
                { provide: WINDOW, useValue: {} },
            ],
        });
        service = TestBed.inject(SettingsSyncService);
    });

    it.each([
        ['the relay\'s address', BRIDGE_URL_KEY, 'wss://localhost:5050/app', 'wss://relay.test/app'],
        ['the switch', BRIDGE_ENABLED_KEY, 'false', 'true'],
        ['the id at the relay', BRIDGE_CLIENT_ID_KEY, 'app-here', 'app-there'],
        ['running code through the relay', BRIDGE_EVAL_ENABLED_KEY, 'false', 'true'],
    ])('leaves %s of the dev bridge out of an upload, and as it is on a download', (_what, key, here, there) => {
        kv.set(key, here);
        expect(service.buildSnapshot().entries).toEqual({ app_font_size: '18' });

        service.applySnapshot({ version: 1, exportedAt: '', entries: { app_font_size: '20', [key]: there } });
        expect([kv.get('app_font_size'), kv.get(key)]).toEqual(['20', here]);

        service.applySnapshot({ version: 1, exportedAt: '', entries: { app_font_size: '22' } });
        expect(kv.get(key)).toBe(here);
    });

    it('takes on no setting of the dev bridge from a file an older version uploaded', () => {
        service.applySnapshot({ version: 1, exportedAt: '', entries: { [BRIDGE_CLIENT_ID_KEY]: 'app-there' } });

        expect(kv.get(BRIDGE_CLIENT_ID_KEY)).toBeNull();
    });
});
