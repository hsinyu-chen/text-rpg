import { describe, expect, it, beforeEach } from 'vitest';
import { HttpClient } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialogRef, MAT_DIALOG_DATA, MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { AutoUpdateDialogComponent } from './auto-update-dialog.component';
import { FileUpdateService, type FileUpdate } from '@app/core/services/file-update.service';
import { FileSystemService } from '@app/core/services/file-system.service';
import { FileRepository } from '@app/core/services/storage/file.repository';
import { GameStateService } from '@app/core/services/game-state.service';
import { AppConfigStore } from '@app/core/services/app-config-store';
import { I18nService } from '@app/core/i18n';

describe('AutoUpdateDialogComponent stats gating', () => {
  const hasStatsYaml = signal(false);

  function makeComponent(): AutoUpdateDialogComponent {
    TestBed.configureTestingModule({
      providers: [
        { provide: MatDialogRef, useValue: { close: () => undefined } },
        { provide: MAT_DIALOG_DATA, useValue: { updates: [] } },
        { provide: MatDialog, useValue: {} },
        { provide: MatSnackBar, useValue: { open: () => undefined } },
        { provide: AppConfigStore, useValue: { outputLanguage: signal('en') } },
        { provide: GameStateService, useValue: { hasStatsYaml, messages: signal([]), loadedFiles: signal(new Map()) } },
        { provide: I18nService, useValue: { translate: (k: string) => k } },
        {
          provide: FileUpdateService,
          useValue: {
            preprocessUpdates: (u: unknown) => u,
            generateLastSceneHunk: () => null,
            validateAgainstContent: () => ({ exists: true, matched: true }),
          },
        },
      ],
    });
    // Construct the component directly rather than via createComponent: the gating
    // computed needs no view, and skipping view creation avoids resolving the
    // external templateUrl/styleUrl — which the bare-vitest runner can't do (only
    // `ng test` inlines component resources).
    return TestBed.runInInjectionContext(() => new AutoUpdateDialogComponent());
  }

  beforeEach(() => {
    hasStatsYaml.set(false);
    TestBed.resetTestingModule();
  });

  it('does not block Apply-to-Act when the Book has no stats ledger', () => {
    const c = makeComponent();
    hasStatsYaml.set(false);
    expect(c.blockApplyCurrentForStats()).toBe(false);
  });

  it('blocks Apply-to-Act when the Book ships a stats ledger', () => {
    const c = makeComponent();
    hasStatsYaml.set(true);
    expect(c.blockApplyCurrentForStats()).toBe(true);
  });
});

describe('AutoUpdateDialogComponent updates', () => {
  it('are applied to the files of the open Book, not to what another tab put into file_store', () => {
    const ofOther = new Map(['kb.md', 'empty.md', 'new.md'].map(name => [name, { name, content: 'other: old' }]));
    const update = (filePath: string): FileUpdate => ({ filePath, targetContent: 'old', replacementContent: 'new' });
    TestBed.configureTestingModule({
      providers: [
        FileUpdateService,
        FileSystemService,
        { provide: HttpClient, useValue: {} },
        { provide: FileRepository, useValue: { get: async (name: string) => ofOther.get(name) } },
        { provide: MAT_DIALOG_DATA, useValue: { updates: ['kb.md', 'empty.md', 'new.md', 'only-here.md', 'crlf.md'].map(update) } },
        { provide: AppConfigStore, useValue: { outputLanguage: signal('en') } },
        { provide: GameStateService, useValue: {
          hasStatsYaml: signal(false),
          messages: signal([]),
          loadedFiles: signal(new Map([['kb.md', 'played: old'], ['empty.md', ''], ['only-here.md', 'played: old'], ['crlf.md', 'a\r\nold\r\nb']])),
        } },
        { provide: I18nService, useValue: { translate: (k: string) => k } },
        ...[MatDialogRef, MatDialog, MatSnackBar].map(token => ({ provide: token, useValue: {} })),
      ],
    });

    const c = TestBed.runInInjectionContext(() => new AutoUpdateDialogComponent());

    expect(c.groups().map(g => [g.fileName, g.originalContent, g.exists, g.combined()])).toEqual([
      ['kb.md', 'played: old', true, 'played: new'],
      ['empty.md', '', true, ''],
      ['new.md', '', false, ''],
      ['only-here.md', 'played: old', true, 'played: new'],
      // LF line ends, as the editor gives the text back.
      ['crlf.md', 'a\nold\nb', true, 'a\nnew\nb'],
    ]);
  });
});
