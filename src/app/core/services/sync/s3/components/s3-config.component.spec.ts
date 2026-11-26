import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { of } from 'rxjs';
import { I18nService } from '@app/core/i18n';
import { SyncBackendResolver } from '../../sync-backend-resolver.service';
import { SyncService } from '../../sync.service';
import type { S3Config } from '../../sync.types';
import { S3ConfigService } from '../s3-config.service';
import { S3SyncBackend } from '../s3-sync-backend';
import { S3ConfigComponent } from './s3-config.component';

const CONFIG: S3Config = {
    endpoint: 'https://s3.example.test',
    region: 'us-east-1',
    bucket: 'spec-bucket',
    accessKeyId: 'spec-access',
    secretAccessKey: 'spec-secret',
    forcePathStyle: true,
};

describe('S3ConfigComponent other allowed origins', () => {
    const s3Cfg = { config: signal<S3Config | null>(CONFIG), isConfigured: signal(true), save: vi.fn<(config: S3Config | null) => void>() };
    const backend = { testConfig: vi.fn<(config: S3Config) => Promise<void>>() };
    const snackBar = { open: vi.fn() };
    const matDialog = { open: vi.fn() };

    function makeComponent(): S3ConfigComponent {
        TestBed.configureTestingModule({
            providers: [
                { provide: S3ConfigService, useValue: s3Cfg },
                { provide: S3SyncBackend, useValue: backend },
                { provide: SyncService, useValue: { setAutoSyncMode: vi.fn() } },
                { provide: SyncBackendResolver, useValue: { autoSyncMode: signal({ s3: 'off' }) } },
                { provide: MatSnackBar, useValue: snackBar },
                { provide: MatDialog, useValue: matDialog },
                { provide: I18nService, useValue: { translate: (k: string, p?: Record<string, unknown>) => (p ? [k, ...Object.values(p)].join('|') : k) } },
            ],
        });
        // Constructed directly: the checks need no view, and skipping it avoids resolving the external template.
        return TestBed.runInInjectionContext(() => new S3ConfigComponent());
    }

    /** Imports `json` as if pasted into the import dialog and saved there. */
    async function importJson(c: S3ConfigComponent, json: object): Promise<void> {
        matDialog.open.mockReturnValueOnce({ afterClosed: () => of(JSON.stringify(json)) });
        await c.openImportDialog();
    }

    beforeEach(() => {
        vi.clearAllMocks();
        TestBed.resetTestingModule();
        s3Cfg.config.set(CONFIG);
        backend.testConfig.mockResolvedValue(undefined);
    });

    it('fills the field from the stored config, one origin per line', () => {
        s3Cfg.config.set({ ...CONFIG, extraOrigins: ['https://127.0.0.1:4700', 'tauri://localhost'] });

        expect(makeComponent().extraOrigins()).toBe('https://127.0.0.1:4700\ntauri://localhost');
    });

    it('saves the origins without blank lines or a trailing /', () => {
        const c = makeComponent();
        c.editExtraOrigins('https://127.0.0.1:4700/\n\n  tauri://localhost  \n');

        c.save();

        expect(s3Cfg.save).toHaveBeenCalledExactlyOnceWith({ ...CONFIG, extraOrigins: ['https://127.0.0.1:4700', 'tauri://localhost'] });
    });

    it('saves a config without the field when it is empty', () => {
        const c = makeComponent();

        c.save();

        expect(s3Cfg.save).toHaveBeenCalledOnce();
        expect(s3Cfg.save.mock.calls[0][0]?.extraOrigins).toBeUndefined();
    });

    it('refuses to save while a line is not scheme://host[:port], and marks those lines until the field is edited', () => {
        const c = makeComponent();
        c.editExtraOrigins('localhost:4700\nhttps://ok.test\nhttps://example.test/app');

        c.save();

        expect(s3Cfg.save).not.toHaveBeenCalled();
        expect(c.invalidOrigins()).toEqual(['localhost:4700', 'https://example.test/app']);
        expect(c.originsErrorState.isErrorState(null, null)).toBe(true);
        expect(snackBar.open).toHaveBeenCalledWith('sync.s3.extraOriginsInvalid|localhost:4700, https://example.test/app', 'ui.CLOSE', { duration: 5000 });

        c.editExtraOrigins('https://ok.test');

        expect(c.invalidOrigins()).toEqual([]);
        expect(c.originsErrorState.isErrorState(null, null)).toBe(false);
    });

    it('exports the origins with the rest of the config', () => {
        const c = makeComponent();
        c.editExtraOrigins('tauri://localhost');

        c.openExportDialog();

        const data = matDialog.open.mock.calls[0][1].data as { initial: string };
        expect(JSON.parse(data.initial)).toEqual({ ...CONFIG, extraOrigins: ['tauri://localhost'] });
    });

    it('imports and saves the origins of a JSON config', async () => {
        const c = makeComponent();

        await importJson(c, { ...CONFIG, extraOrigins: ['https://127.0.0.1:4700/', 'tauri://localhost'] });

        expect(c.extraOrigins()).toBe('https://127.0.0.1:4700/\ntauri://localhost');
        expect(s3Cfg.save).toHaveBeenCalledExactlyOnceWith({ ...CONFIG, extraOrigins: ['https://127.0.0.1:4700', 'tauri://localhost'] });
        expect(snackBar.open).toHaveBeenCalledWith('sync.s3.importedAndSaved', 'dialog.ok', { duration: 2500 });
    });

    it('fills but does not save an imported config whose origins are not all valid, marking them', async () => {
        const c = makeComponent();

        await importJson(c, { ...CONFIG, extraOrigins: ['localhost:4700'] });

        expect(s3Cfg.save).not.toHaveBeenCalled();
        expect(c.invalidOrigins()).toEqual(['localhost:4700']);
    });

    it('tests the connection with the origins on the form', async () => {
        const c = makeComponent();
        c.editExtraOrigins('tauri://localhost/');

        await c.testConnection();

        expect(backend.testConfig).toHaveBeenCalledExactlyOnceWith({ ...CONFIG, extraOrigins: ['tauri://localhost'] });
    });

    it('does not test the connection while a line is not scheme://host[:port], and marks it', async () => {
        const c = makeComponent();
        c.editExtraOrigins('localhost:4700');

        await c.testConnection();

        expect(backend.testConfig).not.toHaveBeenCalled();
        expect(c.invalidOrigins()).toEqual(['localhost:4700']);
    });
});
