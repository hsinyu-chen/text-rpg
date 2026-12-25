import { Component, DestroyRef, ViewContainerRef, afterNextRender, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatIconModule } from '@angular/material/icon';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { MatSnackBar, MatSnackBarRef, TextOnlySnackBar } from '@angular/material/snack-bar';
import { BreakpointObserver, LayoutModule } from '@angular/cdk/layout';
import { toSignal } from '@angular/core/rxjs-interop';
import { SidebarComponent } from './features/sidebar/sidebar.component';
import { ChatComponent } from './features/chat/chat.component';
import { GameEngineService } from './core/services/game-engine.service';
import { GameStateService } from './core/services/game-state.service';
import { AppConfigStore } from './core/services/app-config-store';
import { SettingsDialogComponent } from './features/settings/settings-dialog.component';
import { firstValueFrom, map } from 'rxjs';
import { filter } from 'rxjs/operators';
import { SwUpdate, VersionReadyEvent } from '@angular/service-worker';
import { WINDOW } from './core/tokens/window.token';
import { LoadingService } from './core/services/loading.service';
import { LLMProviderInitService } from './core/services/llm-provider-init.service';
import { SyncProviderInitService } from './core/services/sync/sync-provider-init.service';
import { StoryLanguageService } from './core/services/story-language.service';
import { SyncService } from './core/services/sync/sync.service';
import { AutoSyncNoticeService, type AutoSyncNotice } from './core/services/sync/auto-sync-notice.service';
import { syncConflictText } from './core/services/sync/sync-conflict-text';
import { syncErrorText } from './core/services/sync/sync-error-text';
import { IdleService } from './core/services/idle.service';
import { SpaceInvadersComponent } from './features/screensaver/space-invaders.component';
import { CodeScreensaverComponent } from './features/screensaver/code-screensaver.component';
import { MigrationService } from './core/services/migration.service';
import { BookListComponent } from './features/sidebar/components/book-list/book-list.component';
import { SessionService } from './core/services/session.service';
import { WakeLockService } from './core/services/wake-lock.service';
import { BackgroundFetchService } from './core/services/background-fetch.service';
import { BridgeService } from './core/services/dev/bridge.service';
import { I18nService, TranslatePipe } from './core/i18n';
import type { ParamsBag } from './core/i18n/ParamsBag';
import { AgentPanelStateService } from './core/services/file-agent/agent-panel-state.service';
import { DOCUMENT } from '@angular/common';
import { EmbeddedAgentSlotService } from './shared/components/agent-console/embedded-agent-slot.service';

/** The longest a Book without messages waits for the boot sync before its opening scene: the sync layer sets no timeout of its own. */
const BOOT_SYNC_OPENING_WAIT_MS = 15000;

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    MatSidenavModule,
    MatIconModule,
    MatButtonModule,
    MatDialogModule,
    LayoutModule,
    SidebarComponent,
    ChatComponent,
    SpaceInvadersComponent,
    CodeScreensaverComponent,
    BookListComponent,
    TranslatePipe
  ],
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss'
})
export class AppComponent {
  engine = inject(GameEngineService);
  state = inject(GameStateService);
  protected agentPanelState = inject(AgentPanelStateService);
  private embeddedSlotRegistry = inject(EmbeddedAgentSlotService);
  private embeddedAgentSlot = viewChild('embeddedAgentSlot', { read: ViewContainerRef });
  private appDestroyRef = inject(DestroyRef);
  private doc = inject(DOCUMENT);
  protected appConfig = inject(AppConfigStore);
  session = inject(SessionService); // Public for template access if needed, or private
  loading = inject(LoadingService);
  dialog = inject(MatDialog);
  private snackBar = inject(MatSnackBar);
  private i18n = inject(I18nService);
  private isSyncingKB = false;
  private remoteUpdateSnackRef: MatSnackBarRef<TextOnlySnackBar> | null = null;
  private breakpointObserver = inject(BreakpointObserver);
  private providerInit = inject(LLMProviderInitService);
  private syncProviderInit = inject(SyncProviderInitService);
  private sync = inject(SyncService);
  private storyLanguage = inject(StoryLanguageService);
  private autoSyncNotices = inject(AutoSyncNoticeService);
  idleService = inject(IdleService);
  // Eagerly construct so its effect() registers and holds a screen wake lock
  // during generation — prevents mobile screen-off from killing the API stream.
  private wakeLock = inject(WakeLockService);
  private bgFetch = inject(BackgroundFetchService);
  // Eagerly construct so its connect-effect registers. Off by default;
  // user opts in via Settings → Debug Bridge.
  private bridge = inject(BridgeService);
  private swUpdate = inject(SwUpdate);
  private win = inject(WINDOW);
  private appUpdateSnackRef: MatSnackBarRef<TextOnlySnackBar> | null = null;
  private pendingAppUpdateRetry = signal(false);

  // Responsive signals


  // Responsive signals
  isMobile = toSignal(
    this.breakpointObserver.observe('(max-width: 800px)').pipe(map(result => result.matches)),
    { initialValue: false }
  );

  // Manual toggle
  sidebarOpen = signal(true);
  bookListOpen = signal(false);

  // Computed state for sidenav
  sidenavOpened = computed(() => this.sidebarOpen());
  sidenavMode = computed(() => (this.isMobile() ? 'over' : 'side'));

  constructor() {
    // Install the SW-routed fetch shim. On the very first visit the SW is not
    // yet a controller, so the first turn that fires before SW activation
    // falls through to direct fetch — every subsequent turn (and every turn
    // after a reload) goes through the SW.
    this.bgFetch.install();

    const migrationService = inject(MigrationService);
    this.syncProviderInit.initialize();
    void migrationService.runMigrations()
      .then(() => this.providerInit.initialize())
      .then(async () => {
        await this.storyLanguage.settleAtStart();
        await this.engine.init();
        await this.session.init();
        // Re-reads the file_store that init's load filled and saves the Book as loaded; bumpTimestamp=false, as nothing changed.
        await this.session.loadFiles('stored', false);
        // Boot sync starts after the boot load and its re-read, so its silent reload never runs into them; bootSync logs its own failures.
        const bootSync = this.sync.bootSync();
        // An opening scene stamps the Book newer, so a Book without messages waits for a played version the cloud may hold.
        if (this.session.currentBookId() !== null && this.state.messages().length === 0) {
          await this.holdOpeningFor(bootSync);
          // Offered, not loaded, as a dialog was open: an opening scene would make a conflict copy of the empty Book.
          if (this.sync.remoteUpdateAvailable()) return;
        }
        await this.engine.startSession();
      });

    // Initialize sidebar state based on mobile
    if (this.isMobile()) {
      this.sidebarOpen.set(false);
    }

    effect(() => {
      if (this.state.status() === 'loading') {
        this.isSyncingKB = true;
        this.loading.show(this.i18n.translate('app.syncingKBMessage'));
      } else if (this.isSyncingKB) {
        // Local flag avoids comparing loading.message() against a translation —
        // a language switch mid-load would never match and the overlay would stick.
        this.isSyncingKB = false;
        this.loading.hide();
      }
    });

    // Sync — newer remote version available for the active book.
    effect(() => {
      const update = this.sync.remoteUpdateAvailable();
      if (!update) return;
      this.handleRemoteUpdate(update.bookId);
    });

    effect(() => {
      const notice = this.autoSyncNotices.notice();
      if (notice) untracked(() => void this.tellAutoSync(notice));
    });

    // Embedded slot is always rendered (visibility is CSS-driven via
    // [class.is-active]), so its ViewContainerRef is stable for the
    // AppComponent's lifetime. Register once after first render.
    afterNextRender(() => {
      const slot = this.embeddedAgentSlot();
      if (slot) this.embeddedSlotRegistry.set(slot);
      this.appDestroyRef.onDestroy(() => {
        if (slot && this.embeddedSlotRegistry.get() === slot) this.embeddedSlotRegistry.set(null);
      });
    });

    // Reflect "embedded agent panel is visible" onto <body> as a class so
    // global stylesheets (e.g. the .cdk-overlay-popover width override that
    // reserves room for the panel) can react without DI. CDK 19+ hoists
    // overlays into the browser top-layer; CSS is the only way to constrain
    // them, and a body class is the simplest cross-cutting hook.
    effect(() => {
      const showEmbedded = this.agentPanelState.embedded() && this.agentPanelState.isOpen();
      this.doc.body.classList.toggle('agent-panel-embedded', showEmbedded);
    });

    // PWA — service worker fetched a new app version; ask user to reload to activate.
    // SwUpdate.isEnabled is false in dev and Tauri (we disabled SW there), so the
    // signal simply never updates in those contexts.
    effect(() => {
      if (this.versionReady()) this.handleAppUpdate();
    });

    // If the user clicked Reload during a turn we deferred — re-prompt the
    // moment the turn finishes (status leaves 'generating'), instead of using
    // an arbitrary timer.
    effect(() => {
      if (!this.pendingAppUpdateRetry()) return;
      if (this.state.status() === 'generating') return;
      this.pendingAppUpdateRetry.set(false);
      this.handleAppUpdate();
    });
  }

  private versionReady = toSignal(
    this.swUpdate.versionUpdates.pipe(
      filter((e): e is VersionReadyEvent => e.type === 'VERSION_READY')
    ),
    { initialValue: null }
  );

  /**
   * Keeps the loading state until `bootSync` settles, at most {@link BOOT_SYNC_OPENING_WAIT_MS},
   * and then until the session queue is idle, so a reload the sync queued finishes first;
   * then gives back the status it found unless a reload set one meanwhile.
   */
  private async holdOpeningFor(bootSync: Promise<void>): Promise<void> {
    const before = this.state.status();
    this.state.status.set('loading');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([bootSync, new Promise<void>(resolve => { timer = setTimeout(resolve, BOOT_SYNC_OPENING_WAIT_MS); })]);
      await this.session.idle();
    } finally {
      clearTimeout(timer);
      if (this.state.status() === 'loading') this.state.status.set(before);
    }
  }

  private handleAppUpdate(): void {
    this.appUpdateSnackRef?.dismiss();
    const ref = this.snackBar.open(
      this.i18n.translate('app.newAppVersion'),
      this.i18n.translate('app.reloadAction'),
      { duration: 0 }
    );
    this.appUpdateSnackRef = ref;
    firstValueFrom(ref.onAction()).then(async () => {
      if (this.state.status() === 'generating') {
        // VERSION_READY only fires once. Set a flag and let the constructor's
        // effect re-call handleAppUpdate when status actually leaves
        // 'generating'. A timer-based retry would either re-pester the user
        // mid-turn or miss the moment entirely if the turn ran long.
        this.snackBar.open(
          this.i18n.translate('app.waitTurnFinish'),
          this.i18n.translate('app.okAction'),
          { duration: 3000 }
        );
        this.pendingAppUpdateRetry.set(true);
        return;
      }
      try {
        await this.swUpdate.activateUpdate();
      } finally {
        this.win.location.reload();
      }
    }).catch(() => { /* dismissed without action */ });
    void firstValueFrom(ref.afterDismissed()).then(() => {
      if (this.appUpdateSnackRef === ref) this.appUpdateSnackRef = null;
    });
  }

  /** Waits until no other message is open: a snack bar dismisses the one before it, which may be a prompt or the result of a sync by hand. */
  private async tellAutoSync(notice: AutoSyncNotice): Promise<void> {
    while (this.snackBar._openedSnackBarRef) await firstValueFrom(this.snackBar._openedSnackBarRef.afterDismissed());
    const translate = (key: string, params?: ParamsBag) => this.i18n.translate(key, params);
    const texts = [syncConflictText(notice.conflicts, this.session.currentBookId(), translate), syncErrorText(notice, translate)];
    this.snackBar.open(texts.filter(text => text !== '').join(' '), this.i18n.translate('ui.CLOSE'), { duration: 0 });
  }

  private handleRemoteUpdate(bookId: string): void {
    this.remoteUpdateSnackRef?.dismiss();
    const ref = this.snackBar.open(
      this.i18n.translate('app.cloudNewerVersion'),
      this.i18n.translate('app.loadAction'),
      { duration: 0 }
    );
    this.remoteUpdateSnackRef = ref;
    firstValueFrom(ref.onAction()).then(async () => {
      if (this.state.status() === 'generating') {
        this.snackBar.open(
          this.i18n.translate('app.waitTurnFinishRetry'),
          this.i18n.translate('app.okAction'),
          { duration: 3000 }
        );
        return;
      }
      try {
        await this.session.loadBook(bookId, true);
      } finally {
        this.sync.remoteUpdateAvailable.set(null);
      }
    }).catch(() => { /* dismissed without action */ });
    void firstValueFrom(ref.afterDismissed()).then(() => {
      if (this.remoteUpdateSnackRef === ref) this.remoteUpdateSnackRef = null;
      this.sync.remoteUpdateAvailable.set(null);
    });
  }


  openSettings() {
    this.dialog.open(SettingsDialogComponent, {
      width: '550px',
      disableClose: !this.state.isConfigured()
    });
  }

  toggleSidebar() {
    this.sidebarOpen.update(v => !v);
  }

  closeSidebar() {
    this.sidebarOpen.set(false);
  }

  toggleBookList() {
    this.bookListOpen.update(v => !v);
  }

  closeBookList() {
    this.bookListOpen.set(false);
  }
}
