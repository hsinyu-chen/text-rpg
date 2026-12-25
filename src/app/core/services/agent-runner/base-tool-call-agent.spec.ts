import { describe, it, expect } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { BaseToolCallAgent, TurnSetup, TurnContext } from './base-tool-call-agent';
import { Awaitable, BaseAction, ToolExecutionResult } from './agent-runner.types';
import type { LLMContent, LLMFunctionDeclaration, LLMProvider, LLMStreamChunk } from '@hcs/llm-core';
import type { I18nMessage } from '../../i18n/ParamsBag';
import { inEnglish } from '../../testing/in-english';

/**
 * Focused spec for the `executeBatchActions(hasTerminalAfter)` contract that
 * `processAgentTurn` relies on when a parallel batch mixes non-terminal +
 * terminal actions (e.g. native+allowParallel model emitting
 * `[writeFile, submitResponse]`):
 *
 *   - `hasTerminalAfter=true` MUST skip the recursive next-turn call —
 *     `handleTerminalAction` is responsible for stopping the loop.
 *   - `hasTerminalAfter=true` MUST NOT consume the streaming log entry —
 *     `handleTerminalAction` writes the final message into it.
 *   - `hasTerminalAfter=false` keeps original behavior (recurses + may
 *     consume the streaming entry when there is no useful commentary).
 *
 * The full end-to-end loop is covered indirectly via file-agent runtime
 * usage; provider-stream mocking here would be much heavier than the slice
 * of behavior under test.
 */

interface TestContext { calls: BaseAction[] }

class TestAgent extends BaseToolCallAgent<BaseAction, TestContext> {
    recurseCount = 0;

    protected override get tools(): LLMFunctionDeclaration[] { return []; }
    protected override isTerminal(): boolean { return false; }
    protected override resolveTurnSetup(): TurnSetup | null { return null; }
    protected override say(message: I18nMessage): string { return inEnglish(message); }

    protected override async dispatchTool(action: BaseAction, ctx: TestContext): Promise<ToolExecutionResult> {
        ctx.calls.push(action);
        return { response: { ok: true } };
    }

    // Spy on processAgentTurn — invoked by executeBatchActions when recursing
    // for the next turn. We want to confirm it is NOT called when
    // hasTerminalAfter=true.
    protected override async processAgentTurn(): Promise<void> {
        this.recurseCount++;
    }

    // Expose protected internals.
    publicOpenTurn(): TurnContext { return this.openTurnLogEntry(); }
    publicExecuteBatch(actions: BaseAction[], ctx: TestContext, turnCtx: TurnContext, hasTerminal: boolean): Awaitable<boolean> {
        return this.executeBatchActions(actions, ctx, 'native', turnCtx, 0, hasTerminal);
    }
    publicHandleTerminal(action: BaseAction, turnCtx: TurnContext): Promise<void> {
        return this.handleTerminalAction({ calls: [] }, action, 'native', turnCtx, 0);
    }
}

function setupAgent(): TestAgent {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    return TestBed.runInInjectionContext(() => new TestAgent());
}

describe('BaseToolCallAgent.executeBatchActions — hasTerminalAfter sequencing', () => {
    it('hasTerminalAfter=true does NOT recurse (terminal handler is responsible for next step)', async () => {
        const agent = setupAgent();
        const turnCtx = agent.publicOpenTurn();
        const testCtx: TestContext = { calls: [] };

        await agent.publicExecuteBatch(
            [{ action: 'readFile', args: { filename: 'a.md' } }],
            testCtx, turnCtx, true,
        );

        expect(agent.recurseCount).toBe(0);
        expect(testCtx.calls.map(c => c.action)).toEqual(['readFile']);
    });

    it('hasTerminalAfter=true reserves the streaming log entry (does not overwrite it with a tool-call entry)', async () => {
        const agent = setupAgent();
        const turnCtx = agent.publicOpenTurn();
        const testCtx: TestContext = { calls: [] };

        const initialEntryRoleType = agent.agentLogs()[turnCtx.currentLogIndex].type;
        expect(initialEntryRoleType).toBe('model');

        await agent.publicExecuteBatch(
            [{ action: 'readFile', args: { filename: 'a.md' } }],
            testCtx, turnCtx, true,
        );

        // Streaming entry must still be the original 'model' entry — terminal
        // handler will overwrite it next with the user-facing final message.
        const reservedEntry = agent.agentLogs()[turnCtx.currentLogIndex];
        expect(reservedEntry.type).toBe('model');
        expect(reservedEntry.isToolCall).toBeFalsy();

        // Tool call entry exists as a separate appended entry.
        const toolCallEntries = agent.agentLogs().filter(e => e.isToolCall);
        expect(toolCallEntries.length).toBe(1);
    });

    it('hasTerminalAfter=false keeps original behavior — recurses for next turn', async () => {
        const agent = setupAgent();
        const turnCtx = agent.publicOpenTurn();
        const testCtx: TestContext = { calls: [] };

        await agent.publicExecuteBatch(
            [
                { action: 'readFile', args: { filename: 'a.md' } },
                { action: 'readFile', args: { filename: 'b.md' } },
            ],
            testCtx, turnCtx, false,
        );

        expect(agent.recurseCount).toBe(1);
        expect(testCtx.calls.length).toBe(2);
    });

    it('hasTerminalAfter=false consumes the streaming entry when there is no useful commentary', async () => {
        const agent = setupAgent();
        const turnCtx = agent.publicOpenTurn();
        const testCtx: TestContext = { calls: [] };

        // No accumulatedText → first tool call should land on the streaming entry.
        await agent.publicExecuteBatch(
            [{ action: 'readFile', args: { filename: 'a.md' } }],
            testCtx, turnCtx, false,
        );

        const reusedEntry = agent.agentLogs()[turnCtx.currentLogIndex];
        expect(reusedEntry.isToolCall).toBe(true);
    });

    it('hasTerminalAfter=true with multiple non-terminals appends a fresh log entry for each tool call', async () => {
        const agent = setupAgent();
        const turnCtx = agent.publicOpenTurn();
        const testCtx: TestContext = { calls: [] };

        await agent.publicExecuteBatch(
            [
                { action: 'readFile', args: { filename: 'a.md' } },
                { action: 'readFile', args: { filename: 'b.md' } },
            ],
            testCtx, turnCtx, true,
        );

        const toolCallEntries = agent.agentLogs().filter(e => e.isToolCall);
        expect(toolCallEntries.length).toBe(2);
        // The streaming entry is still untouched.
        expect(agent.agentLogs()[turnCtx.currentLogIndex].type).toBe('model');
        expect(agent.agentLogs()[turnCtx.currentLogIndex].isToolCall).toBeFalsy();
        // No recursion — terminal handler will run next.
        expect(agent.recurseCount).toBe(0);
    });
});

describe('BaseToolCallAgent.updateTodos interception', () => {
    function runTodos(agent: TestAgent, todos: unknown): Promise<boolean> {
        const turnCtx = agent.publicOpenTurn();
        return Promise.resolve(agent.publicExecuteBatch(
            [{ action: 'updateTodos', args: { todos } }],
            { calls: [] }, turnCtx, false,
        ));
    }

    it('replaces todoList with validated items, coercing done', async () => {
        const agent = setupAgent();
        await runTodos(agent, [{ content: 'plan' }, { content: 'do', done: true }]);
        expect(agent.todoList()).toEqual([
            { content: 'plan', done: false },
            { content: 'do', done: true },
        ]);
    });

    it('does NOT route updateTodos through dispatchTool', async () => {
        const agent = setupAgent();
        const turnCtx = agent.publicOpenTurn();
        const ctx: TestContext = { calls: [] };
        await agent.publicExecuteBatch(
            [{ action: 'updateTodos', args: { todos: [{ content: 'x' }] } }],
            ctx, turnCtx, false,
        );
        expect(ctx.calls).toEqual([]);
    });

    it('empty array clears the list', async () => {
        const agent = setupAgent();
        agent.todoList.set([{ content: 'x', done: false }]);
        await runTodos(agent, []);
        expect(agent.todoList()).toEqual([]);
    });

    it('leaves the list unchanged when todos is not an array', async () => {
        const agent = setupAgent();
        agent.todoList.set([{ content: 'keep', done: false }]);
        await runTodos(agent, 'nope');
        expect(agent.todoList()).toEqual([{ content: 'keep', done: false }]);
    });

    it('rejects a wholly-malformed non-empty list without wiping the existing one', async () => {
        const agent = setupAgent();
        agent.todoList.set([{ content: 'keep', done: false }]);
        await runTodos(agent, [{ done: true }, { content: '   ' }]);
        expect(agent.todoList()).toEqual([{ content: 'keep', done: false }]);
    });

    it('clearHistory resets the todoList', () => {
        const agent = setupAgent();
        agent.todoList.set([{ content: 'x', done: false }]);
        agent.clearHistory();
        expect(agent.todoList()).toEqual([]);
    });
});

describe('BaseToolCallAgent terminal markAllTodosDone', () => {
    it('ticks every remaining todo when the terminal action sets markAllTodosDone', async () => {
        const agent = setupAgent();
        agent.todoList.set([{ content: 'a', done: true }, { content: 'b', done: false }]);
        const turnCtx = agent.publicOpenTurn();
        await agent.publicHandleTerminal(
            { action: 'submitResponse', args: { message: 'done', markAllTodosDone: true } },
            turnCtx,
        );
        expect(agent.todoList()).toEqual([{ content: 'a', done: true }, { content: 'b', done: true }]);
    });

    it('leaves todos untouched when the flag is absent (e.g. submit is a question)', async () => {
        const agent = setupAgent();
        agent.todoList.set([{ content: 'a', done: false }]);
        const turnCtx = agent.publicOpenTurn();
        await agent.publicHandleTerminal(
            { action: 'submitResponse', args: { message: 'a question?' } },
            turnCtx,
        );
        expect(agent.todoList()).toEqual([{ content: 'a', done: false }]);
    });
});

/** Runs the whole loop on scripted replies of native calls: `end` ends the run, every other tool answers with `toolResponse`. */
class ScriptedAgent extends BaseToolCallAgent<BaseAction, null> {
    toolResponse: Record<string, unknown> = { ok: true };
    isRefused = false;
    readonly dispatched: string[] = [];

    constructor(private readonly replies: (LLMStreamChunk | (() => void))[][], private readonly mode: 'native' | 'json' = 'native') { super(); }

    protected override get tools(): LLMFunctionDeclaration[] { return []; }
    protected override isTerminal(action: BaseAction): boolean { return action.action === 'end'; }
    protected override say(message: I18nMessage): string { return inEnglish(message); }
    protected override validateBeforeTerminal() { return { valid: !this.isRefused, errorMessage: 'UNFINISHED' }; }

    protected override dispatchTool(action: BaseAction): ToolExecutionResult {
        this.dispatched.push(action.action);
        return { response: this.toolResponse };
    }

    protected override resolveTurnSetup(): TurnSetup {
        const reply = this.replies.shift();
        if (!reply) throw new Error('no reply left');
        async function* stream(): AsyncIterable<LLMStreamChunk> {
            for (const part of reply!) if (typeof part === 'function') part(); else yield part;
        }
        const provider = { generateContentStream: stream } as unknown as LLMProvider;
        return { provider, providerSettings: {}, mode: this.mode, allowParallel: true, systemInstruction: '', genConfig: {} };
    }

    async run(): Promise<void> {
        this.isAgentRunning.set(true);
        await this.processAgentTurn(null);
    }
}

describe('BaseToolCallAgent — an end whose reply holds a call that failed', () => {
    const call = (id: string, name: string, args: Record<string, unknown> = {}): LLMStreamChunk => ({ functionCall: { id, name, args } });
    const editAndEnd = (n: number) => [call(`e${n}`, 'edit'), call(`s${n}`, 'end', { message: `claim ${n}` })];
    const REFUSED = { error: 'nothing was written' };
    const HELD = expect.objectContaining({ status: 'not_carried_out' });

    const results = (content: LLMContent) => content.parts.map(p => [p.functionResponse?.id, p.functionResponse?.response]);
    /** What the user reads as the agent's own words. */
    const answers = (agent: ScriptedAgent) => agent.agentLogs().filter(l => l.role === 'model' && !l.isToolCall).map(l => l.text);

    it('is held back, and the model gets every result of the reply in one message', async () => {
        const agent = new ScriptedAgent([editAndEnd(1), [() => { agent.toolResponse = { ok: true }; }, call('e2', 'edit')], [call('s2', 'end', { message: 'truth' })]]);
        agent.toolResponse = REFUSED;

        await agent.run();

        expect(results(agent.agentHistory()[1])).toEqual([['e1', REFUSED], ['s1', HELD]]);
        expect(answers(agent)).toEqual(['truth']);
        expect(agent.agentLogs().map(l => l.text)).toContain(inEnglish({ key: 'agentLog.endHeldBack' }));
        expect(agent.isAgentRunning()).toBe(false);
    });

    it('is held back with every other end of the reply', async () => {
        const agent = new ScriptedAgent([[call('s0', 'end'), ...editAndEnd(1)], [call('s2', 'end', { message: 'truth' })]]);
        agent.toolResponse = { status: 'error', message: 'the viewer was closed' };

        await agent.run();

        expect(results(agent.agentHistory()[1])).toEqual([['e1', agent.toolResponse], ['s0', HELD], ['s1', HELD]]);
        expect(answers(agent)).toEqual(['truth']);
    });

    it('is carried out the third time in a row, and counted anew after a reply that does not end', async () => {
        const agent = new ScriptedAgent([editAndEnd(1), editAndEnd(2), [call('r', 'read')], editAndEnd(3), editAndEnd(4), editAndEnd(5)]);
        agent.toolResponse = REFUSED;

        await agent.run();

        expect(agent.dispatched).toHaveLength(6);
        expect(answers(agent)).toEqual(['claim 5']);
    });

    it('is carried out when the calls before it succeeded', async () => {
        const agent = new ScriptedAgent([[call('s0', 'end'), ...editAndEnd(1)]]);

        await agent.run();

        const DONE = { status: 'acknowledged' };
        expect(results(agent.agentHistory()[1])).toEqual([['e1', { ok: true }], ['s0', DONE], ['s1', DONE]]);
        expect(answers(agent)).toEqual(['claim 1']);
    });

    it('leaves a run of JSON replies at the reply that ended it', async () => {
        const agent = new ScriptedAgent([[{ text: JSON.stringify({ action: 'end', args: { message: 'done' } }) }]], 'json');

        await agent.run();

        expect(agent.agentHistory().map(c => c.role)).toEqual(['model']);
        expect(answers(agent)).toEqual(['done']);
    });

    it('sends nothing more once the run is stopped', async () => {
        const agent = new ScriptedAgent([[() => { (agent as unknown as { abortController: AbortController }).abortController = new AbortController(); agent.stopAgent(); }, ...editAndEnd(1)]]);
        agent.toolResponse = REFUSED;

        await agent.run();

        expect(agent.agentHistory()).toHaveLength(2);
        expect(agent.agentLogs().map(l => l.text)).not.toContain(inEnglish({ key: 'agentLog.endHeldBack' }));
    });

    it('is shown as a call, not as still being prepared, when the task is unfinished', async () => {
        const agent = new ScriptedAgent([[call('s1', 'end', { message: 'done' })], [() => { agent.isRefused = false; }, call('s2', 'end', { message: 'truth' })]]);
        agent.isRefused = true;

        await agent.run();

        expect(agent.agentLogs()[0]).toMatchObject({ isToolCall: true, toolName: 'end' });
        expect(agent.agentHistory().map(c => c.parts.map(p => p.text ?? p.functionCall?.id ?? p.functionResponse?.id))).toEqual([['s1'], ['s1'], ['UNFINISHED'], ['s2'], ['s2']]);
        expect(answers(agent)).toEqual(['truth']);
    });
});
