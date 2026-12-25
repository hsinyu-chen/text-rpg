import { describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { I18nService } from '@app/core/i18n';
import { AppConfigStore } from '@app/core/services/app-config-store';
import { CacheManagerService } from '@app/core/services/cache-manager.service';
import { DialogService } from '@app/core/services/dialog.service';
import { AgentEditChannel, AgentPanelStateService } from '@app/core/services/file-agent/agent-panel-state.service';
import { FileAgentService } from '@app/core/services/file-agent/file-agent.service';
import { GameEngineService } from '@app/core/services/game-engine.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { SessionService } from '@app/core/services/session.service';
import { FileSearchEngine } from './file-search/file-search-engine';
import { FileViewerDialogComponent, FileViewerDialogData } from './file-viewer-dialog.component';

function setup(data: Partial<FileViewerDialogData> = {}) {
  const registerEditChannel = vi.fn((channel: AgentEditChannel) => () => void channel);
  const newWorldOpenedAsBook = vi.fn();
  const close = vi.fn();
  const createSceneBook = vi.fn(() => Promise.resolve());
  TestBed.configureTestingModule({
    providers: [
      { provide: MAT_DIALOG_DATA, useValue: { files: new Map([['kb.md', 'a\r\nb']]), initialFile: 'kb.md', ...data } },
      { provide: GameStateService, useValue: { unsavedFiles: signal(new Set<string>()) } },
      { provide: FileAgentService, useValue: { lastFilesReplaced: signal([]), isAgentRunningHidden: signal(false), isAgentRunning: signal(false), newWorldOpenedAsBook } },
      { provide: AgentPanelStateService, useValue: { registerEditChannel, isOpen: signal(false) } },
      { provide: FileSearchEngine, useValue: { bind: vi.fn(), searchResource: { value: () => [] } } },
      { provide: I18nService, useValue: { translate: (k: string) => k } },
      { provide: MatDialogRef, useValue: { close } },
      { provide: SessionService, useValue: { createSceneBook } },
      { provide: GameEngineService, useValue: { startSession: () => Promise.resolve() } },
      { provide: MatSnackBar, useValue: { open: vi.fn() } },
      ...[MatDialog, DialogService, AppConfigStore, CacheManagerService]
        .map(token => ({ provide: token, useValue: {} })),
    ],
  });
  const c = TestBed.runInInjectionContext(() => new FileViewerDialogComponent());
  return { c, registerEditChannel, newWorldOpenedAsBook, close, createSceneBook };
}

describe('FileViewerDialogComponent', () => {
  it('counts a CRLF file as unsaved while its text differs, and not once the edit is undone', () => {
    const { c } = setup();

    c.onValueChange('a\nb\nc');
    expect(c.unsavedFiles()).toEqual(new Set(['kb.md']));
    c.onValueChange('a\nb');
    expect(c.unsavedFiles()).toEqual(new Set());
  });

  it.each([[true, true], [undefined, false]])('with createWorldMode %s tells the assistant isNewWorld %s', (createWorldMode, isNewWorld) => {
    const { registerEditChannel } = setup({ createWorldMode });
    expect(registerEditChannel).toHaveBeenCalledWith(expect.objectContaining({ isNewWorld }));
  });

  it('tells the assistant the made world is the open Book before it closes', async () => {
    const { c, newWorldOpenedAsBook, close } = setup({ createWorldMode: true });
    await c.startGame();
    expect(newWorldOpenedAsBook).toHaveBeenCalledOnce();
    expect(newWorldOpenedAsBook).toHaveBeenCalledBefore(close);
  });

  it('does not tell the assistant so when the world could not be started', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { c, newWorldOpenedAsBook, createSceneBook } = setup({ createWorldMode: true });
    createSceneBook.mockRejectedValue(new Error('no room'));
    await c.startGame();
    expect(newWorldOpenedAsBook).not.toHaveBeenCalled();
  });
});
