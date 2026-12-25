import type { BaseAction } from '../agent-runner/agent-runner.types';
import { isFailure } from '../agent-runner/base-tool-call-agent';

/** The files whose last change in a run was refused: what the user has to know of when the model's closing message does not say so. */
export class UnwrittenChanges {
  private readonly refused = new Set<string>();
  private readonly carriedOut = new Set<string>();

  get files(): string[] {
    return [...this.refused];
  }

  /** Takes in how the call `action`, a change of `file`, ended; `known` are the files there are. */
  note(action: BaseAction, file: string, response: Record<string, unknown>, known: ReadonlyMap<string, unknown>): void {
    // The same call sent a second time finds its work done and fails.
    const call = JSON.stringify([action.action, action.args], (key, value) => (key === 'reason' ? undefined : value));
    if (response['fileChanged'] === true) {
      this.carriedOut.add(call);
      this.refused.delete(file);
      // A file that does not exist was a wrong name for one of those that do.
      for (const name of this.refused) if (!known.has(name)) this.refused.delete(name);
    } else if (isFailure(response) && !this.carriedOut.has(call)) {
      this.refused.add(file);
    }
  }
}
