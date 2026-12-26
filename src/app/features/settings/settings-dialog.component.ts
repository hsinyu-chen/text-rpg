import { Component, inject, linkedSignal, signal, computed } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatDialog, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatTabsModule } from '@angular/material/tabs';
import { MatIconModule } from '@angular/material/icon';
import { MatExpansionModule } from '@angular/material/expansion';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatSliderModule } from '@angular/material/slider';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { FORM_MAT } from '@app/shared/material/material-groups';
import { GameEngineService } from '@app/core/services/game-engine.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { AppConfigStore } from '@app/core/services/app-config-store';
import { LLMProviderRegistryService } from '@app/core/services/llm-provider-registry.service';
import { LLMConfigService } from '@app/core/services/llm-config.service';
import { LoadingService } from '@app/core/services/loading.service';
import { SettingsSyncService } from '@app/core/services/settings-sync.service';
import { COPYRIGHT, SOURCE_CODE_URL } from '@app/core/constants/about';
import { getLanguagesList } from '@app/core/constants/locales';
import { UI_LOCALES, type InterfaceLanguageSetting, TranslatePipe } from '@app/core/i18n';
import { LLMProfilesDialogComponent } from './llm-profiles-dialog.component';
import { ProviderDebugDialogComponent } from '@app/features/multi-agent-save/provider-debug-dialog.component';
import { SaveSettingsStore } from '@app/core/services/multi-agent-save/save-settings.store';
import { AdvancedSaveAgentRegistry } from '@app/core/services/multi-agent-save/advanced-save/advanced-save-agent-registry';
import { BridgeService } from '@app/core/services/dev/bridge.service';
import { AppAgentHintDirective } from '@app/core/services/agent-hints/agent-hints.directive';

@Component({
  selector: 'app-settings-dialog',
  standalone: true,
  imports: [
    ...FORM_MAT,
    MatButtonModule,
    MatIconModule,
    MatDialogModule,
    MatSlideToggleModule,
    MatTabsModule,
    MatExpansionModule,
    MatSliderModule,
    MatProgressSpinnerModule,
    FormsModule,
    TranslatePipe,
    AppAgentHintDirective,
  ],
  templateUrl: './settings-dialog.component.html',
  styleUrl: './settings-dialog.component.scss'
})
export class SettingsDialogComponent {
  protected readonly copyright = COPYRIGHT;
  protected readonly sourceCodeUrl = SOURCE_CODE_URL;
  private dialogRef = inject(MatDialogRef<SettingsDialogComponent>);
  private engine = inject(GameEngineService);
  state = inject(GameStateService);
  private appConfig = inject(AppConfigStore);
  private providerRegistry = inject(LLMProviderRegistryService);
  llmConfig = inject(LLMConfigService);
  private matDialog = inject(MatDialog);
  loading = inject(LoadingService);
  private settingsSync = inject(SettingsSyncService);
  bridge = inject(BridgeService);
  private saveSettings = inject(SaveSettingsStore);

  /** List of profiles, reactive to the storage layer. */
  profiles = this.llmConfig.profiles;

  /** Currently selected profile id (editable by user; persisted on Save). */
  selectedProfileId = signal<string | null>(this.llmConfig.activeProfileId());

  /** Label for the currently-selected profile (for tooltips / display). */
  selectedProfileLabel = computed(() => {
    const id = this.selectedProfileId();
    const profile = this.profiles().find(p => p.id === id);
    return profile ? `${profile.name} (${profile.provider})` : 'None';
  });

  fontSize = signal(16);
  fontFamily = signal('sans-serif');
  exchangeRate = signal(30);
  currency = signal('TWD');
  enableConversion = signal(false);
  screensaverType = signal<'invaders' | 'code'>('invaders');
  idleOnBlur = signal(false);
  enableAdultDeclaration = signal(true);
  engineMode = signal<'single' | 'two-call'>('single');
  cotDefaultExpanded = signal(false);
  analysisDefaultExpanded = signal(false);
  savePauseBeforeAutoUpdate = signal(false);
  hunkFixupProfileId = signal<string>('');

  /**
   * Advanced-save agents available for per-agent opt-in. Empty in Stage 2
   * (no agent registered) → the "Advanced save processing" section is hidden.
   */
  readonly advancedSaveAgents = inject(AdvancedSaveAgentRegistry).all();
  /** Local edit copy of the opted-in agent ids; persisted on Save. */
  enabledSaveAgents = signal<ReadonlySet<string>>(new Set());
  /** Local edit copy of per-agent profile overrides; persisted on Save. */
  saveAgentProfileIds = signal<Record<string, string>>({});
  languages: { value: string; label: string }[] = getLanguagesList();
  // A story language stored while the dialog is open, such as that of the first Book a sync brings, replaces the draft.
  outputLanguage = linkedSignal(() => (this.isListedLanguage(this.appConfig.outputLanguage()) ? this.appConfig.outputLanguage() : 'custom'));
  customOutputLanguage = linkedSignal(() => (this.isListedLanguage(this.appConfig.outputLanguage()) ? '' : this.appConfig.outputLanguage()));

  /**
   * UI-language picker — closed set: 'system' ∪ registered locale ids. The
   * 'system' entry's display label is rendered via the `settings.systemDefault`
   * translate key in the template (so it follows the resolved language), so
   * the option list itself only carries `value` + native-label pairs.
   */
  interfaceLanguage = signal<InterfaceLanguageSetting>('system');
  interfaceLanguages: { value: InterfaceLanguageSetting; label: string }[] = [
    { value: 'system', label: '' },
    ...UI_LOCALES.map(l => ({ value: l.id, label: l.label })),
  ];

  currencies = [
    { code: 'TWD', name: 'New Taiwan Dollar (NT$)', symbol: 'NT$' },
    { code: 'USD', name: 'US Dollar ($)', symbol: '$' },
    { code: 'JPY', name: 'Japanese Yen (¥)', symbol: '¥' },
    { code: 'KRW', name: 'South Korean Won (₩)', symbol: '₩' },
    { code: 'EUR', name: 'Euro (€)', symbol: '€' },
    { code: 'CNY', name: 'Chinese Yuan (¥)', symbol: 'CN¥' }
  ];

  fontFamilies = [
    { name: 'Iansui', value: "'Iansui', serif" },
    { name: 'Serif', value: "'Georgia', 'Cambria', 'Times New Roman', serif" },
    { name: 'Sans-Serif', value: 'Roboto, "Helvetica Neue", sans-serif' },
    { name: 'Monospace', value: "'Fira Code', 'Courier New', monospace" },
    { name: 'Custom...', value: 'custom' }
  ];

  customFontName = signal('');

  // Debug bridge — local edit copies; applied on Save.
  debugBridgeUrl = signal(this.bridge.url());
  debugBridgeEnabled = signal(this.bridge.enabled());
  debugBridgeClientId = signal(this.bridge.clientId());
  debugBridgeEvalEnabled = signal(this.bridge.evalEnabled());
  bridgeTestInProgress = signal(false);
  bridgeTestResult = signal<{ ok: boolean; error?: string } | null>(null);

  isValid = computed(() => {
    if (this.outputLanguage() === 'custom' && !this.customOutputLanguage().trim()) return false;
    if (this.fontFamily() === 'custom' && !this.customFontName().trim()) return false;
    return true;
  });

  constructor() {
    this.loadSettings();
  }

  private loadSettings(): void {
    this.selectedProfileId.set(this.llmConfig.activeProfileId());

    this.fontSize.set(this.appConfig.fontSize() || 16);

    const standardFonts = this.fontFamilies.map(f => f.value);
    const currentFontFamily = this.appConfig.fontFamily();
    if (currentFontFamily && !standardFonts.includes(currentFontFamily)) {
      this.fontFamily.set('custom');
      this.customFontName.set(currentFontFamily);
    } else {
      this.fontFamily.set(currentFontFamily || 'sans-serif');
    }

    this.exchangeRate.set(this.appConfig.exchangeRate());
    this.currency.set(this.appConfig.currency());
    this.enableConversion.set(this.appConfig.enableConversion());
    this.screensaverType.set(this.appConfig.screensaverType());
    this.idleOnBlur.set(this.appConfig.idleOnBlur());
    this.enableAdultDeclaration.set(this.appConfig.enableAdultDeclaration());
    this.engineMode.set(this.appConfig.engineMode());
    this.cotDefaultExpanded.set(this.appConfig.cotDefaultExpanded());
    this.analysisDefaultExpanded.set(this.appConfig.analysisDefaultExpanded());
    this.savePauseBeforeAutoUpdate.set(this.saveSettings.pauseBeforeAutoUpdate());
    this.hunkFixupProfileId.set(this.saveSettings.hunkFixupProfileId());
    this.enabledSaveAgents.set(new Set(this.saveSettings.enabledSaveAgents()));
    this.saveAgentProfileIds.set({ ...this.saveSettings.saveAgentProfileIds() });

    this.interfaceLanguage.set(this.appConfig.interfaceLanguage());
  }

  private isListedLanguage(language: string): boolean {
    return this.languages.some(l => l.value === language);
  }

  isSaveAgentEnabled(id: string): boolean {
    return this.enabledSaveAgents().has(id);
  }

  setSaveAgentEnabled(id: string, enabled: boolean): void {
    this.enabledSaveAgents.update(set => {
      const next = new Set(set);
      if (enabled) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  getSaveAgentProfile(id: string): string {
    return this.saveAgentProfileIds()[id] ?? '';
  }

  setSaveAgentProfile(id: string, profileId: string): void {
    this.saveAgentProfileIds.update(map => {
      const next = { ...map };
      // '' ≡ "same as main" — drop the key so local state stays pruned
      // like the backing store.
      if (profileId) next[id] = profileId;
      else delete next[id];
      return next;
    });
  }

  openProfilesManager(): void {
    this.matDialog.open(LLMProfilesDialogComponent, {
      width: '720px',
      maxWidth: '95vw',
      maxHeight: '90vh',
      panelClass: 'llm-profiles-dialog-panel'
    });
  }

  openProviderDebug(): void {
    this.matDialog.open(ProviderDebugDialogComponent, {
      maxWidth: '95vw',
      maxHeight: '90vh',
    });
  }

  async save(): Promise<void> {
    const pickedId = this.selectedProfileId();
    if (pickedId && pickedId !== this.llmConfig.activeProfileId()) {
      this.providerRegistry.setActiveProfile(pickedId);
    }

    const storyLanguage = this.outputLanguage() === 'custom' ? this.customOutputLanguage() : this.outputLanguage();
    const isStoryLanguageLeft = !this.appConfig.isOutputLanguageChosen() && storyLanguage === this.appConfig.outputLanguage();
    const commonConfig = {
      fontSize: this.fontSize(),
      fontFamily: this.fontFamily() === 'custom' ? this.customFontName() : this.fontFamily(),
      exchangeRate: this.exchangeRate(),
      currency: this.currency(),
      enableConversion: this.enableConversion(),
      screensaverType: this.screensaverType(),
      idleOnBlur: this.idleOnBlur(),
      enableAdultDeclaration: this.enableAdultDeclaration(),
      engineMode: this.engineMode(),
      cotDefaultExpanded: this.cotDefaultExpanded(),
      analysisDefaultExpanded: this.analysisDefaultExpanded(),
      outputLanguage: isStoryLanguageLeft ? undefined : storyLanguage,
      interfaceLanguage: this.interfaceLanguage()
    };

    await this.engine.saveConfig(commonConfig);

    this.saveSettings.setPauseBeforeAutoUpdate(this.savePauseBeforeAutoUpdate());
    this.saveSettings.setHunkFixupProfileId(this.hunkFixupProfileId());
    this.saveSettings.setEnabledSaveAgents(this.enabledSaveAgents());
    this.saveSettings.setSaveAgentProfileIds(this.saveAgentProfileIds());

    this.bridge.setUrl(this.debugBridgeUrl().trim());
    this.bridge.setEnabled(this.debugBridgeEnabled());
    this.bridge.setClientId(this.debugBridgeClientId());
    this.bridge.setEvalEnabled(this.debugBridgeEvalEnabled());

    this.dialogRef.close();
  }

  onDebugBridgeUrlChange(url: string): void {
    this.debugBridgeUrl.set(url);
    // Stale result is worse than no result — clear as soon as the URL changes.
    this.bridgeTestResult.set(null);
  }

  async testBridgeConnection(): Promise<void> {
    const url = this.debugBridgeUrl().trim();
    if (!url || this.bridgeTestInProgress()) return;
    this.bridgeTestInProgress.set(true);
    this.bridgeTestResult.set(null);
    try {
      const res = await this.bridge.testConnection(url);
      this.bridgeTestResult.set(res);
    } finally {
      this.bridgeTestInProgress.set(false);
    }
  }

  async uploadSettings(): Promise<void> {
    try {
      await this.settingsSync.upload();
    } catch {
      // Service surfaces error via snackbar.
    }
  }

  async downloadSettings(): Promise<void> {
    try {
      const applied = await this.settingsSync.download();
      if (applied) this.dialogRef.close();
    } catch {
      // Service surfaces error via snackbar.
    }
  }

}
