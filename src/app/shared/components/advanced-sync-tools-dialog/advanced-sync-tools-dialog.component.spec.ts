import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MATERIAL_ANIMATIONS } from '@angular/material/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { OverlayContainer } from '@angular/cdk/overlay';
import { DialogService } from '@app/core/services/dialog.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { KVStore } from '@app/core/services/kv/kv-store';
import { LoadingService } from '@app/core/services/loading.service';
import { SnapshotService } from '@app/core/services/sync/snapshot.service';
import { SYNC_BACKENDS } from '@app/core/services/sync/sync-backends.providers';
import { SyncService } from '@app/core/services/sync/sync.service';
import { InMemoryKVStore } from '@app/core/testing/in-memory-kv-store';
import { AdvancedSyncToolsDialogComponent } from './advanced-sync-tools-dialog.component';

describe('AdvancedSyncToolsDialogComponent, its title', () => {
    let overlay: HTMLElement;

    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [
                { provide: MATERIAL_ANIMATIONS, useValue: { animationsDisabled: true } },
                { provide: KVStore, useValue: new InMemoryKVStore({ app_interface_language: 'en', sync_backend: 'file' }) },
                { provide: SnapshotService, useValue: { getDeviceId: () => 'device-1', listSnapshots: async () => [] } },
                { provide: SyncService, useValue: {} },
                { provide: SYNC_BACKENDS, useValue: { id: 'file', label: 'Local Folder', supportsBackgroundSync: true }, multi: true },
                { provide: GameStateService, useValue: { isBusy: signal(false) } },
                { provide: DialogService, useValue: {} },
                { provide: LoadingService, useValue: { show: vi.fn(), hide: vi.fn() } },
                { provide: MatSnackBar, useValue: { open: vi.fn() } },
            ],
        });
        overlay = TestBed.inject(OverlayContainer).getContainerElement();
    });

    afterEach(() => {
        TestBed.inject(MatDialog).closeAll();
    });

    async function open(): Promise<void> {
        TestBed.inject(MatDialog).open(AdvancedSyncToolsDialogComponent);
        for (let i = 0; i < 3; i++) {
            TestBed.tick();
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        TestBed.tick();
    }

    it('names the backend in use as it names itself, a local folder as Local Folder', async () => {
        await open();

        expect(overlay.querySelector('.backend-tag')!.textContent!.trim()).toBe('Local Folder');
    });
});
