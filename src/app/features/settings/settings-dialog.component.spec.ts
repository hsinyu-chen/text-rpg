import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog, MatDialogRef } from '@angular/material/dialog';
import { describe, expect, it, vi } from 'vitest';
import { AppConfigStore, type AppConfigShape } from '@app/core/services/app-config-store';
import { BridgeService } from '@app/core/services/dev/bridge.service';
import { GameEngineService } from '@app/core/services/game-engine.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { KVStore } from '@app/core/services/kv/kv-store';
import { LLMConfigService } from '@app/core/services/llm-config.service';
import { LLMProviderRegistryService } from '@app/core/services/llm-provider-registry.service';
import { LoadingService } from '@app/core/services/loading.service';
import { AdvancedSaveAgentRegistry } from '@app/core/services/multi-agent-save/advanced-save/advanced-save-agent-registry';
import { SaveSettingsStore } from '@app/core/services/multi-agent-save/save-settings.store';
import { SettingsSyncService } from '@app/core/services/settings-sync.service';
import { InMemoryKVStore } from '@app/core/testing/in-memory-kv-store';
import { SettingsDialogComponent } from './settings-dialog.component';

function open(kvSeed: Record<string, string>) {
  const value = <T>(v: T) => signal(v).asReadonly();
  const kv = new InMemoryKVStore({ app_interface_language: 'en', ...kvSeed });
  const saveConfig = vi.fn(async (patch: Partial<AppConfigShape>) => { TestBed.inject(AppConfigStore).patch(patch); });
  TestBed.configureTestingModule({
    imports: [SettingsDialogComponent],
    providers: [
      { provide: KVStore, useValue: kv },
      { provide: MatDialogRef, useValue: { close: vi.fn() } },
      { provide: GameEngineService, useValue: { saveConfig } },
      { provide: LLMConfigService, useValue: { profiles: value([]), activeProfileId: value(null) } },
      { provide: BridgeService, useValue: {
        url: value(''), enabled: value(false), clientId: value(''), evalEnabled: value(false),
        setUrl: vi.fn(), setEnabled: vi.fn(), setClientId: vi.fn(), setEvalEnabled: vi.fn(),
      } },
      { provide: SaveSettingsStore, useValue: {
        pauseBeforeAutoUpdate: value(false), hunkFixupProfileId: value(''), enabledSaveAgents: value([]), saveAgentProfileIds: value({}),
        setPauseBeforeAutoUpdate: vi.fn(), setHunkFixupProfileId: vi.fn(), setEnabledSaveAgents: vi.fn(), setSaveAgentProfileIds: vi.fn(),
      } },
      { provide: AdvancedSaveAgentRegistry, useValue: { all: () => [] } },
      ...[GameStateService, LLMProviderRegistryService, LoadingService, SettingsSyncService, MatDialog].map(token => ({ provide: token, useValue: {} })),
    ],
  });
  TestBed.overrideComponent(SettingsDialogComponent, { set: { template: '', imports: [] } });
  const { componentInstance: dialog } = TestBed.createComponent(SettingsDialogComponent);
  return { dialog, store: TestBed.inject(AppConfigStore), kv, saveConfig };
}

const stored = (kv: InMemoryKVStore) => kv.get('app_output_language');

describe('SettingsDialogComponent — the story language', () => {
  it('stays open to follow the interface when it was never chosen and is left as it is', async () => {
    const { dialog, store, kv } = open({});
    expect(dialog.outputLanguage()).toBe('English');

    dialog.interfaceLanguage.set('zh-TW');
    await dialog.save();

    expect(stored(kv)).toBeNull();
    expect(store.outputLanguage()).toBe('Traditional Chinese');
  });

  it('is not put back by saving when the first Book settled it while the dialog was open', async () => {
    const { dialog, store, kv } = open({});
    expect(dialog.outputLanguage()).toBe('English');
    store.patch({ outputLanguage: 'Traditional Chinese' });

    await dialog.save();

    expect(stored(kv)).toBe('Traditional Chinese');
  });

  it('is stored when another one is picked', async () => {
    const { dialog, kv } = open({});

    dialog.outputLanguage.set('custom');
    dialog.customOutputLanguage.set('Japanese');
    await dialog.save();

    expect(stored(kv)).toBe('Japanese');
  });

  it('is saved as it is once chosen, for what is made again with every save', async () => {
    const { dialog, saveConfig } = open({ app_output_language: 'Japanese' });
    expect([dialog.outputLanguage(), dialog.customOutputLanguage()]).toEqual(['custom', 'Japanese']);

    await dialog.save();

    expect(saveConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outputLanguage: 'Japanese' }));
  });
});
