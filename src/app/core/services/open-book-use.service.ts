import { Injectable, inject } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { FileAgentService } from './file-agent/file-agent.service';
import { GameStateService } from './game-state.service';
import { SaveProgressTracker } from './multi-agent-save/progress/save-progress-tracker.service';

/** Whether the open Book is at work, for a sync that would replace it in the session. */
@Injectable({ providedIn: 'root' })
export class OpenBookUse {
    private readonly state = inject(GameStateService);
    private readonly fileAgent = inject(FileAgentService);
    private readonly saveProgress = inject(SaveProgressTracker);
    private readonly dialog = inject(MatDialog);

    /** A turn is generating, or the file agent or a save runs. */
    isRunning(): boolean {
        return this.state.status() === 'generating' || this.fileAgent.isAgentRunning() || this.saveProgress.isRunning();
    }

    /** {@link isRunning}, or a dialog is open, which may show or edit the Book. */
    isInUse(): boolean {
        return this.isRunning() || this.dialog.openDialogs.length > 0;
    }
}
