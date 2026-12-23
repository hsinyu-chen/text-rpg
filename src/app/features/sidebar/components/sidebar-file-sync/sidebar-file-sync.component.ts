import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { CORE_MAT } from '@app/shared/material/material-groups';
import { FULLSCREEN_DIALOG_CONFIG } from '@app/shared/material/dialog-presets';

import { GameStateService } from '@app/core/services/game-state.service';
import { SessionService } from '@app/core/services/session.service';
import { FileSystemService, StoryFileUnreadableError, type ComparedFile } from '@app/core/services/file-system.service';
import { DialogService } from '@app/core/services/dialog.service';
import { LoadingService } from '@app/core/services/loading.service';
import { SyncDialogComponent, type SyncDialogData } from '@app/shared/components/sync-dialog/sync-dialog.component';
import { I18nService, TranslatePipe } from '@app/core/i18n';
import { AppAgentHintDirective } from '@app/core/services/agent-hints/agent-hints.directive';

@Component({
    selector: 'app-sidebar-file-sync',
    standalone: true,
    imports: [...CORE_MAT, TranslatePipe, AppAgentHintDirective],
    templateUrl: './sidebar-file-sync.component.html',
    styleUrl: './sidebar-file-sync.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush
})
export class SidebarFileSyncComponent {
    state = inject(GameStateService);
    fileSystem = inject(FileSystemService);
    matDialog = inject(MatDialog);
    dialog = inject(DialogService);
    loading = inject(LoadingService);
    snackBar = inject(MatSnackBar);
    private session = inject(SessionService);
    private i18n = inject(I18nService);

    private t(key: string, params?: Record<string, string | number>): string {
        return this.i18n.translate(`sidebar.fileSync.${key}`, params);
    }

    async loadFolder() {
        try {
            await this.fileSystem.selectDirectory();
        } catch (err) {
            console.error('Folder selection failed', err);
        }
    }

    /** Loads the picked folder into the Book that was open when the button was pressed; a Book opened meanwhile is left alone. */
    async loadFilesOnly() {
        const session = this.session.mark();
        if (!this.fileSystem.hasHandle()) {
            await this.loadFolder();
            if (!this.fileSystem.hasHandle()) return;
        }

        if (this.state.loadedFiles().size > 0) {
            if (!await this.dialog.confirm(
                this.t('loadConfirm'),
                this.t('loadDialogTitle'),
                this.t('loadConfirmBtn'),
                this.t('cancelBtn'),
            )) {
                return;
            }
        }

        this.loading.show('Loading files from local folder...');
        try {
            // The session reports a changed session or a refused folder itself.
            const outcome = await this.session.loadFiles('folder', true, session);
            if (outcome === 'loaded') {
                this.snackBar.open(this.t('loadSuccess'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
            } else if (outcome === 'failed') {
                this.snackBar.open(this.t('loadFailed'), this.i18n.translate('ui.CLOSE'), { duration: 5000 });
            }
        } finally {
            this.loading.hide();
        }
    }

    /** Compares the open Book's files with the picked folder's and opens the dialog on them; a comparison that fails, or finds no difference, only says so. */
    async syncToDisk() {
        if (!this.fileSystem.hasHandle()) {
            await this.loadFolder();
            if (!this.fileSystem.hasHandle()) return;
        }

        const folder = this.fileSystem.directoryHandle()!;
        const session = this.session.mark();
        let files: ComparedFile[];
        try {
            files = await this.fileSystem.compareWithDisk(this.state.loadedFiles(), folder);
        } catch (err) {
            console.error('Comparing with the folder failed', err);
            await this.dialog.alert(err instanceof StoryFileUnreadableError
                ? this.t('compareFileUnreadable', { name: err.filename })
                : this.t('compareFolderUnreadable'));
            return;
        }

        if (files.every(file => file.book === file.folder)) {
            await this.dialog.alert(this.t('alreadyInSync'));
            return;
        }
        this.matDialog.open<SyncDialogComponent, SyncDialogData>(SyncDialogComponent, {
            ...FULLSCREEN_DIALOG_CONFIG,
            disableClose: true,
            data: { files, folder, session },
        });
    }
}
