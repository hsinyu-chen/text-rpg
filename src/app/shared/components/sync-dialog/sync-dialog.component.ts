import { ChangeDetectionStrategy, Component, computed, inject, signal, type Signal, type WritableSignal } from '@angular/core';
import { MatDialogModule, MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatTabsModule, MatTabChangeEvent } from '@angular/material/tabs';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { FormsModule } from '@angular/forms';
import { MatSnackBar } from '@angular/material/snack-bar';
import { DialogService } from '@app/core/services/dialog.service';
import { FileSystemService, StoryFileUnreadableError, comparedBookText, type ComparedFile } from '@app/core/services/file-system.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { SessionService, type SessionMark } from '@app/core/services/session.service';
import { CacheManagerService } from '@app/core/services/cache-manager.service';
import { MonacoEditorComponent } from '../monaco-editor/monaco-editor.component';
import { I18nService, TranslatePipe } from '@app/core/i18n';

/** What a comparison of the open Book with a folder found. */
export interface SyncDialogData {
    readonly files: readonly ComparedFile[];
    readonly folder: FileSystemDirectoryHandle;
    /** The session whose files were compared. */
    readonly session: SessionMark;
}

/** A compared file with the text both sides hold once it is written. */
interface SyncItem extends ComparedFile {
    readonly text: WritableSignal<string>;
    readonly selected: WritableSignal<boolean>;
    readonly toFolder: Signal<boolean>;
    readonly toBook: Signal<boolean>;
    /** Whether the text is another one than it started with. */
    readonly edited: Signal<boolean>;
    /** Selected, and different from what a side holds. */
    readonly writes: Signal<boolean>;
}

/** What the tag beside a file says of it. */
type ItemState = 'edited' | 'only-in-folder' | 'only-in-book' | 'identical' | 'different';

/** How many files were written to each side, and how many are in the open Book that could not be saved with them. */
interface Written {
    folder: number;
    book: number;
    unsaved: number;
}

function hasText(text: string | null): boolean {
    return text !== null && text.trim() !== '';
}

/** Shows the files of a comparison side by side and writes the selected ones to the side that differs from the text on the right. */
@Component({
    selector: 'app-sync-dialog',
    standalone: true,
    imports: [
        MatDialogModule,
        MatButtonModule,
        MatCheckboxModule,
        MatTabsModule,
        MatIconModule,
        MatProgressSpinnerModule,
        FormsModule,
        MonacoEditorComponent,
        TranslatePipe
    ],
    templateUrl: './sync-dialog.component.html',
    styleUrl: './sync-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush
})
export class SyncDialogComponent {
    private readonly dialogRef = inject<MatDialogRef<SyncDialogComponent>>(MatDialogRef);
    private readonly data = inject<SyncDialogData>(MAT_DIALOG_DATA);

    private readonly snackBar = inject(MatSnackBar);
    private readonly i18n = inject(I18nService);
    private readonly dialog = inject(DialogService);
    private readonly fileSystem = inject(FileSystemService);
    private readonly session = inject(SessionService);
    private readonly state = inject(GameStateService);
    private readonly cacheManager = inject(CacheManagerService);

    readonly stateKeys: Record<ItemState, string> = {
        'edited': 'dialog.syncEdited',
        'only-in-folder': 'dialog.syncOnlyInFolder',
        'only-in-book': 'dialog.syncOnlyInBook',
        'identical': 'dialog.syncIdentical',
        'different': 'dialog.syncDifferent',
    };
    readonly items = this.itemsOf(this.data.files);
    readonly isSyncing = signal(false);
    private readonly currentTabIndex = signal(0);

    readonly currentItem = computed(() => this.items[this.currentTabIndex()]);
    readonly editorOptions = computed(() => ({
        readOnly: this.isSyncing(),
        renderSideBySide: true
    }));

    /** The files a confirm writes. */
    readonly toWrite = computed(() => this.items.filter(item => item.writes()));

    readonly summary = computed(() => {
        const toFolder = this.toWrite().filter(item => item.toFolder());
        const overwritten = toFolder.filter(item => hasText(item.folder)).length;
        const toBook = this.toWrite().filter(item => item.toBook()).length;
        const parts: string[] = [];
        if (toFolder.length > 0) {
            parts.push(overwritten > 0
                ? this.t('syncPlanFolderOverwrites', { count: toFolder.length, overwritten })
                : this.t('syncPlanFolder', { count: toFolder.length }));
        }
        if (toBook > 0) parts.push(this.t('syncPlanBook', { count: toBook }));
        return parts.length > 0 ? parts.join(this.t('syncPlanSeparator')) : this.t('syncPlanNone');
    });

    private t(key: string, params?: Record<string, string | number>): string {
        return this.i18n.translate(`dialog.${key}`, params);
    }

    /** A blank or missing file in the Book never starts as the text to write over one the folder has. */
    private itemsOf(files: readonly ComparedFile[]): readonly SyncItem[] {
        return files.map(file => {
            const { book, folder } = file;
            const start = (hasText(book) ? book : folder ?? book) ?? '';
            const text = signal(start);
            const selected = signal(hasText(book) && book !== folder);
            const toFolder = computed(() => text() !== folder);
            const toBook = computed(() => text() !== book);
            return {
                ...file, text, selected, toFolder, toBook,
                edited: computed(() => text() !== start),
                writes: computed(() => selected() && (toFolder() || toBook())),
            };
        });
    }

    directionKey(item: SyncItem): string {
        if (item.toFolder()) return item.toBook() ? 'dialog.syncToBoth' : 'dialog.syncToFolder';
        return item.toBook() ? 'dialog.syncToBook' : 'dialog.syncNowhere';
    }

    stateOf({ book, folder, edited }: SyncItem): ItemState {
        if (edited()) return 'edited';
        if (book === null) return 'only-in-folder';
        if (folder === null) return 'only-in-book';
        return book === folder ? 'identical' : 'different';
    }

    onTabChange(event: MatTabChangeEvent) {
        this.currentTabIndex.set(event.index);
    }

    /** Takes the text of the editor, which also reports the text it was just given. */
    onEdit(item: SyncItem, text: string) {
        if (text === item.text()) return;
        item.text.set(text);
        item.selected.set(true);
    }

    onCancel() { this.dialogRef.close(); }

    /** Writes the selected files one by one, one that fails leaving the others to go on, then closes and says what was written and what was not. */
    async onConfirm() {
        this.isSyncing.set(true);
        const written: Written = { folder: 0, book: 0, unsaved: 0 };
        const failures: string[] = [];
        for (const item of this.toWrite()) {
            try {
                await this.write(item, written);
            } catch (e) {
                console.error(`[SyncDialog] ${item.name} was not synced`, e);
                failures.push(this.t('syncFailureLine', { file: item.name, message: this.reasonOf(e) }));
            }
        }
        if (written.book + written.unsaved > 0) await this.cacheManager.clearAllServerCaches();
        this.dialogRef.close();

        const done = this.doneMessage(written);
        if (done) this.snackBar.open(done, this.i18n.translate('ui.CLOSE'), { duration: 3000 });
        if (failures.length > 0) await this.dialog.alert(failures.join('\n'), this.t('syncIncomplete'));
    }

    /**
     * Writes `item` to each side that differs from its text, the Book first, and counts it in `written`. Rejects at the
     * first thing in the way: neither side is written when one of them is not as it was compared, nor the folder after
     * the Book was refused or could not be saved.
     */
    private async write(item: SyncItem, written: Written): Promise<void> {
        await this.requireFolderAsCompared(item);
        const inBook = await this.writeToBook(item, written);
        if (!item.toFolder()) return;

        try {
            // The Book's queue can hold this up for as long as a save takes.
            await this.requireFolderAsCompared(item);
            await this.fileSystem.writeToDiskHandle(this.data.folder, item.name, item.text());
        } catch (e) {
            throw new Error(this.t(inBook ? 'syncBookWithoutFolder' : 'syncFolderWriteFailed', { error: this.reasonOf(e) }), { cause: e });
        }
        written.folder++;
    }

    /** Whether `item` differed from the Book and is in it now; rejects when the Book is not as it was compared, also with nothing to write. */
    private async writeToBook(item: SyncItem, written: Written): Promise<boolean> {
        let asCompared = false;
        try {
            const inBook = await this.session.editSingleFile(item.name, content => {
                asCompared = comparedBookText(content) === item.book;
                if (!asCompared) throw new Error(this.t('syncBookChanged'));
                return item.toBook() ? item.text() : null;
            }, this.data.session);
            if (inBook) written.book++;
            return inBook;
        } catch (e) {
            // The file is written before the Book is saved with it, which can fail on its own.
            if (!asCompared || this.state.loadedFiles().get(item.name) !== item.text()) throw e;
            written.unsaved++;
            throw new Error(this.t(item.toFolder() ? 'syncBookUnsavedWithoutFolder' : 'syncBookUnsaved', { error: this.reasonOf(e) }), { cause: e });
        }
    }

    private async requireFolderAsCompared(item: SyncItem): Promise<void> {
        const now = await this.fileSystem.readStoryFile(this.data.folder, item.name);
        if (now !== item.folder) throw new Error(this.t('syncFolderChanged'));
    }

    private reasonOf(e: unknown): string {
        if (e instanceof StoryFileUnreadableError) return this.t('syncFileUnreadable');
        return (e instanceof Error && e.message) || this.i18n.translate('sync.common.unknownError');
    }

    /** Null when nothing was written. */
    private doneMessage({ folder, book }: Written): string | null {
        if (folder > 0 && book > 0) return this.t('syncDoneBoth', { folder, book });
        if (folder > 0) return this.t('syncDoneFolder', { count: folder });
        return book > 0 ? this.t('syncDoneBook', { count: book }) : null;
    }
}
