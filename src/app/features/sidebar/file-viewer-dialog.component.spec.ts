import { describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { I18nService } from '@app/core/i18n';
import { AppConfigStore } from '@app/core/services/app-config-store';
import { CacheManagerService } from '@app/core/services/cache-manager.service';
import { DialogService } from '@app/core/services/dialog.service';
import { AgentPanelStateService } from '@app/core/services/file-agent/agent-panel-state.service';
import { FileAgentService } from '@app/core/services/file-agent/file-agent.service';
import { GameEngineService } from '@app/core/services/game-engine.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { SessionService } from '@app/core/services/session.service';
import { FileSearchEngine } from './file-search/file-search-engine';
import { FileViewerDialogComponent } from './file-viewer-dialog.component';

describe('FileViewerDialogComponent', () => {
  it('counts a CRLF file as unsaved while its text differs, and not once the edit is undone', () => {
    TestBed.configureTestingModule({
      providers: [
        { provide: MAT_DIALOG_DATA, useValue: { files: new Map([['kb.md', 'a\r\nb']]), initialFile: 'kb.md' } },
        { provide: GameStateService, useValue: { unsavedFiles: signal(new Set<string>()) } },
        { provide: FileAgentService, useValue: { lastFilesReplaced: signal([]), isAgentRunningHidden: signal(false), isAgentRunning: signal(false) } },
        { provide: AgentPanelStateService, useValue: { registerEditChannel: () => () => undefined, isOpen: signal(false) } },
        { provide: FileSearchEngine, useValue: { bind: vi.fn(), searchResource: { value: () => [] } } },
        { provide: I18nService, useValue: { translate: (k: string) => k } },
        ...[MatDialogRef, MatDialog, MatSnackBar, GameEngineService, SessionService, DialogService, AppConfigStore, CacheManagerService]
          .map(token => ({ provide: token, useValue: {} })),
      ],
    });
    const c = TestBed.runInInjectionContext(() => new FileViewerDialogComponent());

    c.onValueChange('a\nb\nc');
    expect(c.unsavedFiles()).toEqual(new Set(['kb.md']));
    c.onValueChange('a\nb');
    expect(c.unsavedFiles()).toEqual(new Set());
  });
});
