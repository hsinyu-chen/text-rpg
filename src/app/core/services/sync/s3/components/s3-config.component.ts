import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatRadioModule } from '@angular/material/radio';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import type { ErrorStateMatcher } from '@angular/material/core';
import { CORE_MAT } from '@app/shared/material/material-groups';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatDialog } from '@angular/material/dialog';
import { firstValueFrom } from 'rxjs';
import { I18nService, TranslatePipe } from '@app/core/i18n';
import { SyncService } from '../../sync.service';
import { AutoSyncMode, S3Config } from '../../sync.types';
import { S3ConfigService } from '../s3-config.service';
import { parseOrigins } from '../s3-cors.util';
import { S3SyncBackend } from '../s3-sync-backend';
import { SyncBackendResolver } from '../../sync-backend-resolver.service';
import {
    S3ConfigJsonDialogComponent,
    S3ConfigJsonDialogData
} from './s3-config-json-dialog.component';
import { S3FileViewerDialogComponent } from './s3-file-viewer-dialog.component';

@Component({
    selector: 'app-s3-config',
    standalone: true,
    imports: [
        ...CORE_MAT,
        MatFormFieldModule,
        MatInputModule,
        MatSlideToggleModule,
        MatRadioModule,
        MatProgressSpinnerModule,
        FormsModule,
        TranslatePipe
    ],
    templateUrl: './s3-config.component.html',
    styleUrl: './s3-config.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush
})
export class S3ConfigComponent {
    private sync = inject(SyncService);
    private s3Cfg = inject(S3ConfigService);
    private s3Backend = inject(S3SyncBackend);
    private backends = inject(SyncBackendResolver);
    private snackBar = inject(MatSnackBar);
    private matDialog = inject(MatDialog);
    private i18n = inject(I18nService);

    endpoint = signal('');
    region = signal('us-east-1');
    bucket = signal('');
    accessKeyId = signal('');
    secretAccessKey = signal('');
    prefix = signal('');
    forcePathStyle = signal(true);
    /** The other allowed origins as typed, one per line. */
    extraOrigins = signal('');
    /** The lines of {@link extraOrigins} the last save refused, until the field is edited. */
    invalidOrigins = signal<string[]>([]);
    readonly originsErrorState: ErrorStateMatcher = { isErrorState: () => this.invalidOrigins().length > 0 };
    testing = signal(false);

    autoMode = computed(() => this.backends.autoSyncMode().s3);
    s3Configured = computed(() => this.s3Cfg.isConfigured());

    isValid = computed(() => !!(
        this.endpoint().trim() &&
        this.bucket().trim() &&
        this.accessKeyId().trim() &&
        this.secretAccessKey().trim()
    ));

    constructor() {
        const cfg = this.s3Cfg.config();
        if (cfg) {
            this.endpoint.set(cfg.endpoint);
            this.region.set(cfg.region || 'us-east-1');
            this.bucket.set(cfg.bucket);
            this.accessKeyId.set(cfg.accessKeyId);
            this.secretAccessKey.set(cfg.secretAccessKey);
            this.prefix.set(cfg.prefix ?? '');
            this.forcePathStyle.set(cfg.forcePathStyle ?? true);
            this.extraOrigins.set((cfg.extraOrigins ?? []).join('\n'));
        }
    }

    editExtraOrigins(text: string): void {
        this.extraOrigins.set(text);
        this.invalidOrigins.set([]);
    }

    /** The form as a config; of the other allowed origins, only the valid ones, normalized. */
    private buildConfig(): S3Config {
        const extraOrigins = parseOrigins(this.extraOrigins()).origins;
        return {
            endpoint: this.endpoint().trim(),
            region: this.region().trim() || 'us-east-1',
            bucket: this.bucket().trim(),
            accessKeyId: this.accessKeyId().trim(),
            secretAccessKey: this.secretAccessKey().trim(),
            prefix: this.prefix().trim() || undefined,
            forcePathStyle: this.forcePathStyle(),
            extraOrigins: extraOrigins.length > 0 ? extraOrigins : undefined
        };
    }

    /** Marks the other allowed origin lines that are not `scheme://host[:port]` and says so; true when there are none. Saving and testing both stop on false. */
    private checkOrigins(): boolean {
        const { invalid } = parseOrigins(this.extraOrigins());
        this.invalidOrigins.set(invalid);
        if (invalid.length === 0) return true;
        this.snackBar.open(
            this.i18n.translate('sync.s3.extraOriginsInvalid', { lines: invalid.join(', ') }),
            this.i18n.translate('ui.CLOSE'),
            { duration: 5000 }
        );
        return false;
    }

    save(): void {
        if (!this.isValid()) {
            this.snackBar.open(this.i18n.translate('sync.s3.requiredFieldsMissing'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
            return;
        }
        if (!this.checkOrigins()) return;
        this.s3Cfg.save(this.buildConfig());
        this.snackBar.open(this.i18n.translate('sync.s3.configSaved'), this.i18n.translate('dialog.ok'), { duration: 2000 });
    }

    openExportDialog(): void {
        const json = JSON.stringify(this.buildConfig(), null, 2);
        this.matDialog.open<S3ConfigJsonDialogComponent, S3ConfigJsonDialogData, string | undefined>(
            S3ConfigJsonDialogComponent,
            { data: { mode: 'export', initial: json } }
        );
    }

    async openImportDialog(): Promise<void> {
        const ref = this.matDialog.open<S3ConfigJsonDialogComponent, S3ConfigJsonDialogData, string | undefined>(
            S3ConfigJsonDialogComponent,
            { data: { mode: 'import' } }
        );
        const raw = await firstValueFrom(ref.afterClosed());
        if (!raw) return;

        let parsed: Partial<S3Config>;
        try {
            parsed = JSON.parse(raw) as Partial<S3Config>;
        } catch (e) {
            this.snackBar.open(this.i18n.translate('sync.s3.invalidJson', { error: (e as Error).message }), this.i18n.translate('ui.CLOSE'), { duration: 4000 });
            return;
        }
        if (typeof parsed !== 'object' || parsed === null) {
            this.snackBar.open(this.i18n.translate('sync.s3.configMustBeObject'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
            return;
        }
        if (typeof parsed.endpoint === 'string') this.endpoint.set(parsed.endpoint);
        if (typeof parsed.region === 'string') this.region.set(parsed.region);
        if (typeof parsed.bucket === 'string') this.bucket.set(parsed.bucket);
        if (typeof parsed.accessKeyId === 'string') this.accessKeyId.set(parsed.accessKeyId);
        if (typeof parsed.secretAccessKey === 'string') this.secretAccessKey.set(parsed.secretAccessKey);
        if (typeof parsed.prefix === 'string') this.prefix.set(parsed.prefix);
        if (typeof parsed.forcePathStyle === 'boolean') this.forcePathStyle.set(parsed.forcePathStyle);
        if (Array.isArray(parsed.extraOrigins) && parsed.extraOrigins.every(o => typeof o === 'string')) {
            this.editExtraOrigins(parsed.extraOrigins.join('\n'));
        }
        // Auto-persist: the import dialog's Save means "apply", not "fill the form for me to save again".
        if (!this.isValid()) {
            this.snackBar.open(this.i18n.translate('sync.s3.importedButIncomplete'), this.i18n.translate('ui.CLOSE'), { duration: 4000 });
        } else if (this.checkOrigins()) {
            this.s3Cfg.save(this.buildConfig());
            this.snackBar.open(this.i18n.translate('sync.s3.importedAndSaved'), this.i18n.translate('dialog.ok'), { duration: 2500 });
        }
    }

    async setAutoMode(next: AutoSyncMode): Promise<void> {
        const prev = this.autoMode();
        if (next === prev) return;
        // Only re-test creds on the transition from `off` to any active
        // mode. Switching between two-way / pull-only / push-only doesn't
        // change the underlying connection — skip the round-trip.
        const turningOn = prev === 'off' && next !== 'off';
        if (turningOn) {
            if (!this.s3Configured()) {
                this.snackBar.open(this.i18n.translate('sync.s3.saveAndTestFirst'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
                return;
            }
            this.testing.set(true);
            try {
                await this.s3Backend.testConfig(this.buildConfig());
            } catch (e) {
                const errorMsg = (e as { message?: string })?.message || this.i18n.translate('sync.autoSync.connectionFailedFallback');
                this.snackBar.open(
                    this.i18n.translate('sync.autoSync.cannotEnable', { error: errorMsg }),
                    this.i18n.translate('ui.CLOSE'),
                    { duration: 5000 }
                );
                return;
            } finally {
                this.testing.set(false);
            }
        }
        this.sync.setAutoSyncMode('s3', next);
    }

    openFileViewer(): void {
        if (!this.s3Configured()) {
            this.snackBar.open(this.i18n.translate('sync.s3.saveAndTestFirst'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
            return;
        }
        this.matDialog.open(S3FileViewerDialogComponent, {
            maxWidth: '95vw',
            maxHeight: '95vh'
        });
    }

    async testConnection(): Promise<void> {
        if (!this.isValid()) {
            this.snackBar.open(this.i18n.translate('sync.s3.requiredFieldsMissing'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
            return;
        }
        if (!this.checkOrigins()) return;
        this.testing.set(true);
        try {
            await this.s3Backend.testConfig(this.buildConfig());
            this.snackBar.open(this.i18n.translate('sync.s3.connectionOK'), this.i18n.translate('dialog.ok'), { duration: 3000 });
        } catch (e) {
            console.error('[S3Config] Test failed', e);
            const errorMsg = (e as { message?: string })?.message || this.i18n.translate('sync.common.unknownError');
            this.snackBar.open(this.i18n.translate('sync.s3.connectionFailed', { error: errorMsg }), this.i18n.translate('ui.CLOSE'), { duration: 5000 });
        } finally {
            this.testing.set(false);
        }
    }
}
