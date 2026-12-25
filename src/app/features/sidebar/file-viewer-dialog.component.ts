import { Component, inject, signal, computed, viewChild, effect, OnDestroy } from '@angular/core';
import { WINDOW } from '@app/core/tokens/window.token';
import { firstValueFrom } from 'rxjs';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatListModule } from '@angular/material/list';
import { MatInputModule } from '@angular/material/input';
import { MatFormFieldModule } from '@angular/material/form-field';
import { CORE_MAT } from '@app/shared/material/material-groups';
import { FormsModule } from '@angular/forms';
import { MonacoEditorComponent } from '@app/shared/components/monaco-editor/monaco-editor.component';
import { GameEngineService } from '@app/core/services/game-engine.service';
import { MatSnackBar } from '@angular/material/snack-bar';
import { ConfirmDialogComponent } from '@app/shared/components/confirm-dialog/confirm-dialog.component';
import { MatDialog } from '@angular/material/dialog';
import { GameStateService } from '@app/core/services/game-state.service';
import { CacheManagerService } from '@app/core/services/cache-manager.service';
import { FileAgentService } from '@app/core/services/file-agent/file-agent.service';
import { AgentPanelStateService } from '@app/core/services/file-agent/agent-panel-state.service';
import { WorldCompletionValidator } from '@app/core/services/file-agent/world-completion-validator';
import { SessionService } from '@app/core/services/session.service';
import { DialogService } from '@app/core/services/dialog.service';
import { isStatsYamlFilename } from '@app/core/services/stats/stats-opt-in.util';
import { validateStatsYaml } from '@app/core/services/stats/stats-validation.util';
import { getLocale } from '@app/core/constants/locales';
import { AppConfigStore } from '@app/core/services/app-config-store';
import { findAtxHeadings } from '@app/core/utils/markdown.util';
import { normalizeText } from '@app/core/utils/normalize-text.util';
import { FileSearchEngine, type SearchResult } from './file-search/file-search-engine';
import { I18nService, TranslatePipe } from '@app/core/i18n';

/** Dialog data interface for multi-file viewer */
export interface FileViewerDialogData {
  /** All files to load: filename -> content */
  files: Map<string, string>;
  /** Initially selected file name */
  initialFile: string;
  /** Whether to start in edit mode */
  editMode?: boolean;
  /** Create World mode: hides Save, shows Start Game, auto-runs agent */
  createWorldMode?: boolean;
  /** Prompt auto-sent to the agent on open (used with createWorldMode) */
  initialAgentPrompt?: string;
  /** Book name used when starting the game in createWorldMode */
  worldName?: string;
  /** Completion validator injected by the caller (createWorldMode only). */
  completionValidator?: WorldCompletionValidator;
  /** LLM profile ID to pre-select when the agent panel opens (createWorldMode only). */
  initialProfileId?: string;
  /** Auto-open the right-side agent panel on dialog mount. Used by the dev bridge to land the user directly on the agent surface. */
  openAgentPanelOnInit?: boolean;
}

/** Markdown header interface */
export interface MarkdownHeader {
  level: number;
  text: string;
  lineNumber: number;
}

@Component({
  selector: 'app-file-viewer-dialog',
  standalone: true,
  imports: [
    ...CORE_MAT,
    MatDialogModule,
    MatListModule,
    MatInputModule,
    MatFormFieldModule,
    FormsModule,
    MonacoEditorComponent,
    TranslatePipe
  ],
  templateUrl: './file-viewer-dialog.component.html',
  styleUrl: './file-viewer-dialog.component.scss',
  // FileAgentService is now a root singleton (state survives panel/dialog
  // close). createWorldMode entry warns + offers a clear when the singleton
  // already holds non-empty chat from a previous turn.
  providers: [FileSearchEngine]
})
export class FileViewerDialogComponent implements OnDestroy {
  data = inject(MAT_DIALOG_DATA) as FileViewerDialogData;
  private dialogRef = inject(MatDialogRef<FileViewerDialogComponent>);
  private engine = inject(GameEngineService);
  private state = inject(GameStateService);
  private session = inject(SessionService);
  private dialogService = inject(DialogService);
  private appConfig = inject(AppConfigStore);
  private snackBar = inject(MatSnackBar);
  private matDialog = inject(MatDialog);
  private cacheManager = inject(CacheManagerService);
  private fileAgentService = inject(FileAgentService);
  protected panelState = inject(AgentPanelStateService);
  private unregisterEditChannel: (() => void) | null = null;
  searchEngine = inject(FileSearchEngine);
  private readonly win = inject(WINDOW);
  private i18n = inject(I18nService);

  private t(key: string, params?: Record<string, string | number>): string {
    return this.i18n.translate(`sidebar.fileViewer.${key}`, params);
  }

  isStartingGame = signal(false);

  // Editor reference
  editorRef = viewChild<MonacoEditorComponent>('editorRef');

  // Active file selection
  activeFile = signal('');

  // Saving state
  isSaving = signal(false);

  // Set of filenames with unsaved changes - now tracked in GameStateService
  unsavedFiles = this.state.unsavedFiles;

  // File list sidebar collapsed state (for mobile)
  isSidebarCollapsed = signal(false);

  // Active file content (updated by Monaco to keep outline reactive)
  activeFileContent = signal('');

  // Sidebar view mode: 'files' or 'search' (agent moved to its own right-column toggle)
  sidebarView = signal<'files' | 'search'>('files');

  /** Toggles the chat-side agent panel (canonical agent surface). This dialog
   *  registers its Monaco buffer as the agent's edit channel on mount, so
   *  any writes the chat-side agent makes flow back into this editor. The
   *  former in-dialog agent panel is kept only for Create World mode where
   *  no chat-side surface exists yet. */
  toggleChatSideAgent(): void {
    this.panelState.isOpen.update(v => !v);
  }

  // Template aliases for shared signals on FileAgentService (which is
  // private in this component).
  isAgentRunningHidden = this.fileAgentService.isAgentRunningHidden;
  isAgentRunning = this.fileAgentService.isAgentRunning;

  // Manual toggle for diff view (independent of sidebar mode)
  isDiffView = signal(false);

  /**
   * Snapshot of the files as they exist in the database (last saved state).
   * Used as the "original" side of the multi-file diff editor in the agent tab.
   * Updated only when a file is successfully saved.
   */
  dbBaselineSnapshot = signal<Map<string, string>>(new Map());

  // Reactive set of file names. data.files is a plain Map (content store, not
  // a signal), so create/delete must drive the sidebar list through this
  // signal — mutating data.files alone would not refresh fileList.
  private fileNames = signal<string[]>([...this.data.files.keys()]);

  // Derived file list for sidebar display
  fileList = computed(() => [...this.fileNames()].sort());

  /** True once a numeric-stats ledger exists (any locale) — hides the create-ledger action. */
  protected readonly hasStatsLedger = computed(() => this.fileNames().some(name => isStatsYamlFilename(name)));

  // Check if current file can be edited
  canEdit = computed(() => {
    const active = this.activeFile();
    // Only allow editing files that aren't in system_files directory
    return active && !active.startsWith('system_files/');
  });

  // Extract outline from markdown content
  outline = computed(() => {
    const content = this.activeFileContent();
    const active = this.activeFile();
    if (!active.endsWith('.md')) return [];

    return findAtxHeadings(content.split('\n')).map(h => ({
      level: h.level,
      text: h.text,
      lineNumber: h.index + 1,
    } as MarkdownHeader));
  });

  // Monaco editor options - always allowing editing now
  editorOptions = computed(() => ({
    readOnly: false,
    minimap: { enabled: false }
  }));

  // Diff-mode options used while the agent tab is open. Inline diff
  // (renderSideBySide:false) keeps the visual the same column-width as
  // the normal editor; modified side stays editable so the user can
  // tweak the agent's output before saving.
  agentDiffEditorOptions = computed(() => ({
    readOnly: false,
    originalEditable: false,
    renderSideBySide: false,
    minimap: { enabled: false }
  }));

  // Store decoration collection for cleanup
  private decorationsCollection: import('monaco-editor').editor.IEditorDecorationsCollection | null = null;
  private highlightTimeoutId: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // Defensive copy: sidebar passes state.loadedFiles() by reference, so
    // every keystroke would otherwise mutate the caller's Map and persist
    // unsaved edits across cancel + reopen. Normalized as the editor gives
    // its text, so an edit undone in a CRLF file leaves nothing unsaved.
    this.data.files = new Map(Array.from(this.data.files, ([name, text]) => [name, normalizeText(text)]));
    this.dbBaselineSnapshot.set(new Map(this.data.files));

    this.searchEngine.bind(this.data.files, (fileName, content) => {
      this.editorRef()?.updateFileContent(fileName, content);
      // Replace All can mutate non-active files which never reach Monaco's
      // valueChange path — sync unsaved state explicitly so the close-confirm
      // dialog still fires.
      const savedContent = this.dbBaselineSnapshot().get(fileName) ?? '';
      this.unsavedFiles.update((set) => {
        const next = new Set(set);
        if (content !== savedContent) next.add(fileName);
        else next.delete(fileName);
        return next;
      });
    });

    // Expose this dialog's Monaco-mirrored buffer to the chat-side / PiP
    // agent. While we're open it becomes the single read+write target for
    // any agent run — they see live unsaved edits and writes land here so
    // user's existing Save Changes flow handles persistence.
    this.unregisterEditChannel = this.panelState.registerEditChannel({
      isNewWorld: !!this.data.createWorldMode,
      read: () => this.data.files,
      write: (fileName, content) => {
        this.editorRef()?.updateFileContent(fileName, content);
        this.data.files.set(fileName, content);
        // Auto-flip to diff view on any agent write — same affordance the
        // file-viewer's own internal agent gets via its FileAgentService
        // effect. Cross-instance signals don't propagate, so chat-side / PiP
        // agent edits would otherwise land silently; doing it inside the
        // channel writer covers every caller route uniformly.
        this.isDiffView.set(true);
        const savedContent = this.dbBaselineSnapshot().get(fileName) ?? '';
        this.unsavedFiles.update((set) => {
          const next = new Set(set);
          if (content !== savedContent) next.add(fileName);
          else next.delete(fileName);
          return next;
        });
      },
    });

    // Initialize active file
    if (this.data.initialFile) {
      this.activeFile.set(this.data.initialFile);
    } else if (this.data.files.size > 0) {
      // Default to first file
      const firstFile = this.data.files.keys().next().value;
      if (firstFile) {
        this.activeFile.set(firstFile);
      }
    }

    // Create World mode now hands its `initialAgentPrompt` off to the chat-
    // side agent panel via panelState.pushFillRequest (which auto-opens the
    // panel + ticks the payload so AgentConsoleComponent's externalFillRequest
    // effect fires runAgent). The previous inline agent block under this
    // dialog was removed — same singleton FileAgentService now backs all
    // surfaces, so there's no reason to mount a parallel console.
    if (this.data.createWorldMode && this.data.initialAgentPrompt) {
      this.panelState.pushFillRequest(this.data.initialAgentPrompt, true);
    } else if (this.data.openAgentPanelOnInit) {
      this.panelState.isOpen.set(true);
    }

    if (this.data.completionValidator) {
      this.fileAgentService.setCompletionValidator(this.data.completionValidator);
    }

    if (this.data.initialProfileId) {
      this.fileAgentService.selectProfile(this.data.initialProfileId);
    }

    // React to agent file replacements via service signal.
    // editorRef() is read BEFORE the early return so it is always tracked as
    // a dependency — required by Angular's dynamic dependency tracking.
    effect(() => {
      const editor = this.editorRef();
      const replacements = this.fileAgentService.lastFilesReplaced();
      if (!replacements.length) return;
      for (const replaced of replacements) {
        if (editor) editor.updateFileContent(replaced.filename, replaced.content);
        this.unsavedFiles.update(s => new Set(s).add(replaced.filename));
      }
      this.isDiffView.set(true);
    });

    // Effect to sync content when active file changes
    effect(() => {
      const fileName = this.activeFile();
      const initialContent = this.data.files.get(fileName) || '';
      this.activeFileContent.set(initialContent);
    });

    // Effect to highlight matches when search results or active file changes
    effect(() => {
      const results: SearchResult[] = this.searchEngine.searchResource.value() ?? [];
      const activeFileName = this.activeFile();
      void this.editorRef();

      if (this.highlightTimeoutId !== null) clearTimeout(this.highlightTimeoutId);
      this.highlightTimeoutId = setTimeout(() => {
        this.highlightTimeoutId = null;
        this.highlightMatches(results, activeFileName);
      }, 150);
    });

  }

  /** Apply highlight decorations to the current file's matches */
  private highlightMatches(results: SearchResult[], activeFileName: string): void {
    const editorComponent = this.editorRef();
    if (!editorComponent) return;

    const editor = editorComponent.getEditor();
    if (!editor || !('createDecorationsCollection' in editor)) return;

    const codeEditor = editor as import('monaco-editor').editor.IStandaloneCodeEditor;

    // Clear existing decorations
    if (this.decorationsCollection) {
      this.decorationsCollection.clear();
    }

    // Get matches for current file only
    const currentFileMatches = results.filter(r => r.fileName === activeFileName);

    // Build decorations
    const decorations: import('monaco-editor').editor.IModelDeltaDecoration[] = currentFileMatches.map(match => ({
      range: {
        startLineNumber: match.lineNumber,
        startColumn: match.matchIndex + 1,
        endLineNumber: match.lineNumber,
        endColumn: match.matchIndex + 1 + (match.matchLength)
      },
      options: {
        className: 'search-match-highlight',
        overviewRuler: {
          color: '#ffd33d',
          position: 4 // Right
        }
      }
    }));

    // Create new decorations collection
    this.decorationsCollection = codeEditor.createDecorationsCollection(decorations);
  }

  /** Toggle global diff view mode */
  toggleDiffView(): void {
    this.isDiffView.update(v => !v);
  }

  /** Replace All — engine does the work; show snackbar on completion. */
  async runReplaceAllMatches(): Promise<void> {
    const { replaced, files } = await this.searchEngine.replaceAllMatches();
    if (replaced > 0) {
      this.snackBar.open(this.t('replaceSuccess', { replaced, files }), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
    }
  }

  /** Navigate to a search result */
  goToResult(result: SearchResult): void {
    // Switch to the file
    this.activeFile.set(result.fileName);

    // After a short delay to allow model switch, scroll to line and position cursor at match
    setTimeout(() => {
      const editorComponent = this.editorRef();
      if (editorComponent) {
        // Use revealLine with column for precise cursor positioning (matchIndex is 0-based, column is 1-based)
        editorComponent.revealLine(result.lineNumber, result.matchIndex + 1);
      }
    }, 100);
  }

  /** Navigate to a markdown header */
  goToHeader(header: MarkdownHeader): void {
    const editorComponent = this.editorRef();
    if (editorComponent) {
      editorComponent.revealLine(header.lineNumber, 1);
    }
  }

  /** Select a file from the sidebar */
  selectFile(fileName: string): void {
    if (this.activeFile() === fileName) return;

    // Get current content from editor for the file we are leaving
    const editor = this.editorRef();
    if (editor) {
      const currentContent = editor.getFileContent(this.activeFile());
      if (currentContent !== undefined) {
        this.activeFileContent.set(currentContent);
      }
    }

    this.activeFile.set(fileName);

    const newInitialContent = this.data.files.get(fileName) || '';
    if (editor) {
      const existingModelContent = editor.getFileContent(fileName);
      if (existingModelContent !== undefined) {
        this.activeFileContent.set(existingModelContent);
      } else {
        this.activeFileContent.set(newInitialContent);
      }
    }

    // Collapse sidebar on mobile after selection
    if (this.win.innerWidth < 768) {
      this.isSidebarCollapsed.set(true);
    }
  }

  /** Handle value changes from Monaco */
  onValueChange(newValue: string): void {
    this.activeFileContent.set(newValue);
    const fileName = this.activeFile();

    // Keep data.files in sync with live edits so the editor can be recreated
    // (e.g. on diff toggle) without losing in-progress changes.
    this.data.files.set(fileName, newValue);

    // Compare against dbBaselineSnapshot (last-saved state) — not data.files —
    // so that updating data.files above does not clear the unsaved indicator.
    const savedContent = this.dbBaselineSnapshot().get(fileName) ?? '';
    this.unsavedFiles.update((set: Set<string>) => {
      const next = new Set(set);
      if (newValue !== savedContent) {
        next.add(fileName);
      } else {
        next.delete(fileName);
      }
      return next;
    });
  }

  /** Toggle sidebar visibility */
  toggleSidebar(): void {
    this.isSidebarCollapsed.update(v => !v);
  }

  /** Save current file */
  async save(): Promise<void> {
    const fileName = this.activeFile();
    if (!fileName) return;

    const editor = this.editorRef();
    if (!editor) return;

    // Get content from Monaco model
    const content = editor.getFileContent(fileName);
    if (content === undefined) {
      this.snackBar.open(this.t('saveFailed'), this.i18n.translate('ui.CLOSE'), { duration: 5000 });
      return;
    }

    // Stats-ledger save guard: a YAML syntax error means the file won't load as
    // stats, so confirm before saving (the runtime degrades gracefully, so an
    // override is allowed mid-edit). Recoverable issues — dropped keys, malformed
    // event conditions caught by dry-compile — surface as a post-save notice.
    let statsWarnings: string[] = [];
    if (isStatsYamlFilename(fileName)) {
      const { syntaxError, warnings } = validateStatsYaml(content);
      if (syntaxError) {
        const proceed = await this.dialogService.confirm(
          this.t('statsYamlSyntaxMessage', { error: syntaxError }),
          this.t('statsYamlSyntaxTitle'),
          this.t('statsYamlSaveAnyway')
        );
        if (!proceed) return;
      }
      statsWarnings = warnings;
    }

    this.isSaving.set(true);
    try {
      // Use engine.updateSingleFile — this writes to file_store, updates state.loadedFiles,
      // refreshes token counts, and invalidates the KB cache hash.
      await this.engine.updateSingleFile(fileName, content);

      // Server-side orphan-cache cleanup is cost-only — correctness is already
      // handled by updateSingleFile (nulls kbCacheName, refreshes kbCacheHash;
      // checkCacheAndRefresh rebuilds on the next chat turn). Skip it while the
      // file agent is running: on llama.cpp's single-slot model, deleteAllCaches
      // POSTs /slots/0?action=erase and aborts the in-flight inference (also
      // raises a loading mask that won't lift until the agent unblocks).
      if (!this.fileAgentService.isAgentRunning()) {
        await this.cacheManager.clearAllServerCaches();
      }

      // Persist the in-memory session state into the current Book entity.
      // Without this, loadBook() on next reload would wipe the change from file_store.
      await this.engine.saveCurrentSessionToBook();

      this.snackBar.open(
        statsWarnings.length > 0
          ? this.t('statsYamlSavedWithIssues', { count: statsWarnings.length, issues: statsWarnings.join('; ') })
          : this.t('saveSuccess'),
        this.i18n.translate('ui.CLOSE'),
        { duration: statsWarnings.length > 0 ? 6000 : 3000 }
      );
      // Update the local data map
      this.data.files.set(fileName, content);
      
      // Update the baseline snapshot for the saved file so the diff resets
      this.dbBaselineSnapshot.update(map => {
        const next = new Map(map);
        next.set(fileName, content);
        return next;
      });

      // Reset the original model in Monaco so the diff shows no changes after saving.
      // dbBaselineSnapshot signal alone does not update the live originalModelMap.
      editor.updateOriginalFileContent(fileName, content);

      // Remove from unsaved files
      this.unsavedFiles.update((set: Set<string>) => {
        const next = new Set(set);
        next.delete(fileName);
        return next;
      });
    } catch (err) {
      console.error('Save failed:', err);
      this.snackBar.open(this.t('saveFailed'), this.i18n.translate('ui.CLOSE'), { duration: 5000 });
    } finally {
      this.isSaving.set(false);
    }
  }

  /** Create a new (empty) KB file, then select it. */
  async createFile(): Promise<void> {
    const name = await this.dialogService.prompt(this.t('newFileMessage'), {
      title: this.t('newFileTitle'),
      placeholder: this.t('newFilePlaceholder'),
    });
    if (!name) return;

    if (name.startsWith('system_files/')) {
      await this.dialogService.alert(this.t('newFileSystemError'), this.t('newFileTitle'));
      return;
    }

    // '/' is an intentional subdirectory separator across the sync layer, so it
    // is allowed — but each segment must be a real dir/file name: no '..'/'.'
    // traversal, no empty segments (leading/trailing/'//' yield empty FSA dir
    // names), and no characters that crash Windows disk sync.
    const segments = name.split('/');
    const hasInvalidSegment = segments.some(seg => seg.trim() === '' || seg === '.' || seg === '..');
    if (hasInvalidSegment || /[\\:*?"<>|]/.test(name)) {
      await this.dialogService.alert(this.t('newFileInvalidError'), this.t('newFileTitle'));
      return;
    }

    if (this.fileExists(name)) {
      await this.dialogService.alert(this.t('newFileDuplicateError', { name }), this.t('newFileTitle'));
      return;
    }

    try {
      await this.addNewFile(name, '');
    } catch (err) {
      console.error('Create file failed:', err);
      await this.dialogService.alert(this.t('newFileFailed'), this.t('newFileTitle'));
    }
  }

  /**
   * Scaffold the numeric-stats ledger for the active locale from its starter
   * template, so an author opts a Book in without hand-writing the YAML. Hidden
   * once a ledger exists (only one per Book); the locale picks both the filename
   * (`optionalFilenames.STATS_YAML`) and the template content.
   */
  async createStatsLedger(): Promise<void> {
    if (this.hasStatsLedger()) {
      await this.dialogService.alert(this.t('statsLedgerExists'), this.t('statsLedgerTitle'));
      return;
    }
    const locale = getLocale(this.appConfig.outputLanguage());
    const fileName = locale.optionalFilenames.STATS_YAML;
    // A case-only collision (e.g. a hand-made "0.stats.yaml") isn't seen by
    // hasStatsLedger (exact match) yet maps to the same OPFS file — guard it as
    // createFile does, so the file list never desyncs from disk.
    if (this.fileExists(fileName)) {
      await this.dialogService.alert(this.t('newFileDuplicateError', { name: fileName }), this.t('statsLedgerTitle'));
      return;
    }
    try {
      await this.addNewFile(fileName, locale.statsLedgerTemplate);
      this.snackBar.open(this.t('statsLedgerCreated'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
    } catch (err) {
      console.error('Create stats ledger failed:', err);
      await this.dialogService.alert(this.t('statsLedgerFailed'), this.t('statsLedgerTitle'));
    }
  }

  /**
   * Case-insensitive existence check. OPFS is case-insensitive on Windows/macOS,
   * so a differently-cased name resolves to the same file on disk; both create
   * paths guard with this before adding to avoid a file-list/disk desync.
   */
  private fileExists(name: string): boolean {
    return [...this.data.files.keys()].some(f => f.toLowerCase() === name.toLowerCase());
  }

  /**
   * Persist a brand-new KB file, register it in the local maps, and open it.
   * Shared by the empty-file and stats-template create paths; the caller is
   * responsible for validating the name and surfacing failures.
   *
   * `updateSingleFile` already persists to the active Book — no separate
   * `saveCurrentSessionToBook` is needed here (unlike `save()`, which interleaves
   * cache cleanup between the two calls). The Monaco model is registered before
   * `selectFile` because models are created upfront at init only, so a freshly
   * created file has none and `switchToFile` would no-op with a warning.
   */
  private async addNewFile(name: string, content: string): Promise<void> {
    await this.engine.updateSingleFile(name, content);
    this.data.files.set(name, content);
    this.fileNames.update(names => [...names, name]);
    this.dbBaselineSnapshot.update(map => {
      const next = new Map(map);
      next.set(name, content);
      return next;
    });
    this.editorRef()?.updateFileContent(name, content);
    this.selectFile(name);
  }

  /** Delete the active file after a type-to-confirm prompt. */
  async deleteFile(): Promise<void> {
    const fileName = this.activeFile();
    if (!fileName || !this.canEdit()) return;

    const typed = await this.dialogService.prompt(this.t('deleteFileMessage', { name: fileName }), {
      title: this.t('deleteFileTitle'),
      placeholder: fileName,
    });
    if (typed !== fileName) return;

    try {
      await this.engine.deleteSingleFile(fileName);
      this.data.files.delete(fileName);
      this.fileNames.update(names => names.filter(n => n !== fileName));
      this.dbBaselineSnapshot.update(map => {
        const next = new Map(map);
        next.delete(fileName);
        return next;
      });
      this.unsavedFiles.update(set => {
        const next = new Set(set);
        next.delete(fileName);
        return next;
      });

      this.editorRef()?.removeFile(fileName);

      const remaining = this.fileList();
      this.selectFile(remaining[0] ?? '');
    } catch (err) {
      console.error('Delete file failed:', err);
      await this.dialogService.alert(this.t('deleteFileFailed'), this.t('deleteFileTitle'));
    }
  }

  /** Start the game from Create World mode: persist files as a new Book and close */
  async startGame(): Promise<void> {
    const worldName = this.data.worldName || 'New World';
    this.isStartingGame.set(true);
    try {
      await this.session.createSceneBook(worldName, this.data.files);
      await this.engine.startSession();
      this.unsavedFiles.set(new Set());
      this.fileAgentService.newWorldOpenedAsBook();
      this.dialogRef.close(true);
    } catch (err) {
      console.error('Start game failed:', err);
      this.snackBar.open(this.t('startGameFailed'), this.i18n.translate('ui.CLOSE'), { duration: 5000 });
    } finally {
      this.isStartingGame.set(false);
    }
  }

  /** Close the dialog */
  async close(): Promise<void> {
    // In Create World mode the files are in-memory only — no save confirmation needed
    if (!this.data.createWorldMode && this.unsavedFiles().size > 0) {
      const ref = this.matDialog.open(ConfirmDialogComponent, {
        data: {
          title: this.t('unsavedTitle'),
          message: this.t('unsavedMessage', { count: this.unsavedFiles().size }),
          okText: this.t('leaveBtn'),
          cancelText: this.t('stayBtn')
        }
      });

      const confirmed = await firstValueFrom(ref.afterClosed());
      if (!confirmed) return;
    }
    // Clear unsaved files set when closing
    this.unsavedFiles.set(new Set());
    this.dialogRef.close();
  }

  ngOnDestroy(): void {
    // Also clear here just in case it was closed via backdrop or escape key
    this.unsavedFiles.set(new Set());
    // Drain the file-agent's one-shot delivery channel — leaving it set
    // would re-light the unsaved indicator on the next dialog mount for
    // files the user has already saved.
    this.fileAgentService.clearLastFilesReplaced();
    if (this.highlightTimeoutId !== null) clearTimeout(this.highlightTimeoutId);
    this.unregisterEditChannel?.();
    this.unregisterEditChannel = null;
  }

}
