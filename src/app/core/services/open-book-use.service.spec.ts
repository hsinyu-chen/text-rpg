import { beforeEach, describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { FileAgentService } from './file-agent/file-agent.service';
import { GameStateService } from './game-state.service';
import { SaveProgressTracker } from './multi-agent-save/progress/save-progress-tracker.service';
import { OpenBookUse } from './open-book-use.service';

describe('OpenBookUse', () => {
    const status = signal('idle');
    const agentRuns = signal(false);
    const saveRuns = signal(false);
    const openDialogs: unknown[] = [];
    let use: OpenBookUse;

    beforeEach(() => {
        status.set('idle');
        agentRuns.set(false);
        saveRuns.set(false);
        openDialogs.length = 0;
        TestBed.configureTestingModule({ providers: [
            { provide: GameStateService, useValue: { status } },
            { provide: FileAgentService, useValue: { isAgentRunning: agentRuns } },
            { provide: SaveProgressTracker, useValue: { isRunning: saveRuns } },
            { provide: MatDialog, useValue: { openDialogs } },
        ] });
        use = TestBed.inject(OpenBookUse);
    });

    it.each<[string, () => void, boolean, boolean]>([
        ['nothing', () => undefined, false, false],
        // The sync at the start of the app runs while the status is loading.
        ['loading', () => status.set('loading'), false, false],
        ['a turn', () => status.set('generating'), true, true],
        ['the file agent', () => agentRuns.set(true), true, true],
        ['a save', () => saveRuns.set(true), true, true],
        ['an open dialog', () => openDialogs.push({}), false, true],
    ])('with %s', (_what, arrange, running, inUse) => {
        arrange();

        expect([use.isRunning(), use.isInUse()]).toEqual([running, inUse]);
    });
});
