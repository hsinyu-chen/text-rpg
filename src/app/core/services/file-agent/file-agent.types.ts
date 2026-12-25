import type { ChatMessage } from '@app/core/models/types';
import type { GameIntent } from '@app/core/constants/game-intents';

/** The individual chat-message fields a find/replace can target. `story`
 *  maps to the narrative `content`; every other key maps to the same-named
 *  `ChatMessage` field. */
export const CHAT_REPLACE_FIELDS = [
  'story', 'summary', 'analysis',
  'character_log', 'inventory_log', 'quest_log', 'world_log',
] as const;
export type ChatReplaceField = typeof CHAT_REPLACE_FIELDS[number];

/** A proposed chat-wide find/replace, identical in shape to the values the
 *  user could fill into the chat-replace dialog by hand. */
export interface ChatReplaceProposal {
  search: string;
  replace: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  intentFilter?: 'all' | GameIntent;
  roleFilter?: 'all' | 'user' | 'model';
  /** Which fields to scan. Omit or pass an empty array to scan every field. */
  fields?: ChatReplaceField[];
}

/** Outcome surfaced by the chat-replace dialog after the user resolves an
 *  agent-proposed run. `cancelled` covers both the explicit Cancel button
 *  and closing the dialog without applying. */
export interface ChatReplaceOutcome {
  applied: {
    search: string;
    replace: string;
    filters: {
      intent: 'all' | GameIntent;
      role: 'all' | 'user' | 'model';
      fields: ChatReplaceField[];
    };
    replaceCount: number;
  } | null;
  cancelled: boolean;
  /** True when the user changed any prefilled field before applying. Lets
   *  the agent acknowledge a divergence in its next-turn narration. */
  divergedFromProposal: boolean;
}

// Generic agent-runner types are re-exported here for back-compat with
// existing imports across the codebase. Source of truth lives in
// `agent-runner/agent-runner.types.ts` so the agent-runner module has zero
// imports back into file-agent (one-way dependency: file-agent → agent-runner).
export type {
  Awaitable,
  AgentLogEntry,
  ToolExecutionResult,
  BaseAction,
  BaseToolArgs,
  // Read-only args + supporting types — declared in agent-runner because
  // the corresponding tool catalogs (KB_READ_TOOLS / CHAT_READ_TOOLS) and
  // dispatchers live there.
  ReadFileArgs,
  GrepArgs,
  GetFileOutlineArgs,
  ReadSectionArgs,
  ListChatMessagesArgs,
  SearchChatMessagesArgs,
  ReadChatMessageArgs,
  ReadTurnLogsArgs,
  ChatReadField,
  TurnLogKind,
  ChatSearchScope,
  ReadOnlyAction,
  TodoItem,
  UpdateTodosArgs,
} from '../agent-runner/agent-runner.types';

// ReadOnlyAction + UpdateTodosArgs are the moved types actually referenced in
// code below (the rest are pure re-exports). Import explicitly so the
// WriteOnlyAction union resolves.
import type { ReadOnlyAction, UpdateTodosArgs } from '../agent-runner/agent-runner.types';

export interface FileAgentContext {
  files: Map<string, string>;
  onFileReplaced: (filename: string, content: string) => void;
  /**
   * In-game chat snapshot for the chat-aware tools (listChatMessages,
   * searchChatMessages, readChatMessage, readTurnLogs). Snapshot, not signal —
   * the agent turn is short and the executor is synchronous. Empty means there
   * is no conversation (a world being made has none); omitted means there may be
   * one that this agent conversation does not get to read.
   */
  chatMessages?: ChatMessage[];
  /** Resolved UI locale id (e.g. "zh-TW", "en") — the language the agent should respond IN. Surfaced in the system prompt so the agent doesn't have to guess from the user message. */
  uiLanguage?: string;
  /** Engine output-language setting (e.g. "zh-TW", "en", "default") — the language the in-game narrative is being written in. Surfaced so chat-aware searches don't waste turns on the wrong language. */
  narrativeLanguage?: string;
  /**
   * Read-only mode: write tools (replaceFile, searchReplace, replaceSection,
   * insertSection, insertIntoSection) are rejected at dispatch with an error
   * directing the user to the KB editor. Used on the main-screen agent surface
   * where there is no editor view — silently mutating files would mean edits
   * happen invisibly and the user can't review them before they hit the engine.
   */
  readOnly?: boolean;
  /**
   * Which physical AgentConsole instance is invoking the executor. Two mount
   * points exist: the chat-panel console (`main`, also used for the PiP
   * popout) and the file-viewer dialog's embedded console (`file-edit`).
   * Surfaced on the user-message tag so the LLM perceives which console
   * the user is interacting through, and used to gate interactive tools
   * (e.g. proposeChatReplace) that only make sense on `main`. Defaults to
   * `main` when omitted.
   */
  surface?: 'main' | 'file-edit';
  /**
   * Interactive proposers — closures that pop user-facing approval UI and
   * resolve to a structured outcome. Kept off the executor module proper
   * so the executor stays Angular-free; the AgentConsole builds each
   * closure (matDialog.open(...).afterClosed() wrapped as a Promise) and
   * injects them per run. Omit for surfaces / call-sites that don't host
   * propose-tools — the handler then rejects the call with a clear error.
   */
  proposers?: {
    chatReplace?: (params: ChatReplaceProposal) => Promise<ChatReplaceOutcome>;
  };
  /**
   * Optional. When provided, the `uiMap` tool delegates here for the full
   * UI tree dump. FileAgentService injects this from `AgentHintRegistry`;
   * the callback keeps the executor DI-free.
   */
  uiMap?: () => string;
  /**
   * Snapshot of all books in the user's library (slim form). FileAgentService
   * populates this from BookRepository at turn start; the executor's listBooks
   * tool reads from here so it stays DI-free and sync. Omit (or empty) when
   * no library access — listBooks then degrades to a "no books available" error.
   */
  books?: BookSummary[];
  /**
   * Snapshot of all collections (folders) in the library. Paired with `books`
   * for the listCollections tool. Same injection contract.
   */
  collections?: CollectionSummary[];
  /**
   * Id of the currently-loaded book, or null when no book is loaded
   * (world-creation mode, freshly cleared session). Surfaced on listBooks
   * results so the agent can flag the active row.
   */
  activeBookId?: string | null;
}

/**
 * Public input shape for `FileAgentService.runAgent`. Looser than the
 * executor-internal `FileAgentContext` — `onFileReplaced` is optional (the
 * service supplies a default that routes writes through
 * `AgentPanelStateService.editChannel` and throws `EditChannelLostError` when
 * the channel is null, e.g. file-viewer closed mid-turn). UI surfaces omit it;
 * bridge / tests pass their own to keep writes isolated from live state.
 *
 * `proposers` is similarly optional — the service wires a `MatDialog`-backed
 * chatReplace proposer when omitted; bridge / tests can omit to fall back to
 * the executor's "not wired" tool-error response.
 */
export interface FileAgentRunInput extends Omit<FileAgentContext, 'onFileReplaced'> {
  onFileReplaced?: (filename: string, content: string) => void;
}

/**
 * Slim projection of `Book` used by the `listBooks` tool. The full Book
 * carries `messages: ChatMessage[]` and `files: [...]` (tens of MB on long
 * playthroughs); the agent only needs identity + routing fields, so callers
 * pre-shape into this minimal form before injecting into FileAgentContext.
 */
export interface BookSummary {
  id: string;
  name: string;
  collectionId: string;
  lastActiveAt: number;
  /** Total chat turns in the book (= messages.length). */
  turnCount: number;
}

/**
 * Slim projection of `Collection` used by the `listCollections` tool.
 * `bookCount` and `isRoot` are derived by the executor at response time —
 * not stored here — so the same snapshot stays valid across turns.
 */
export interface CollectionSummary {
  id: string;
  name: string;
}

export type ToolCallMode = 'auto' | 'native' | 'json';

// AgentLogEntry / FileToolArgsBase / ReadFileArgs / GrepArgs /
// GetFileOutlineArgs / ReadSectionArgs / ListChatMessagesArgs /
// SearchChatMessagesArgs / ReadChatMessageArgs / ReadTurnLogsArgs /
// ChatReadField / ChatSearchScope / TurnLogKind moved to
// `agent-runner/agent-runner.types.ts`. Re-exported at the top of this file
// (under their original names — `FileToolArgsBase` is now an alias for
// `BaseToolArgs`).

import type { BaseToolArgs } from '../agent-runner/agent-runner.types';

/** Back-compat alias. New code should import `BaseToolArgs` from agent-runner. */
export type FileToolArgsBase = BaseToolArgs;

// ============================================================================
// File-agent-specific args + WriteOnlyAction
// ============================================================================

export interface SearchReplaceArgs extends BaseToolArgs {
  filename: string;
  replacements: {
    pattern: string;
    replacement: string;
    isRegex?: boolean;
    caseInsensitive?: boolean;
    multiline?: boolean;
    expectedCount?: number;
  }[];
  expectedTotalReplacements?: number;
  dryRun?: boolean;
}

export interface ReplaceFileArgs extends BaseToolArgs {
  filename: string;
  content: string;
}

export interface ReplaceSectionArgs extends BaseToolArgs {
  filename: string;
  updates: {
    sectionPath: string;
    content: string;
    newTitle?: string;
    force?: boolean;
  }[];
}

export interface InsertSectionArgs extends BaseToolArgs {
  filename: string;
  heading: string;
  content?: string;
  anchor?: 'prepend' | 'before' | 'after' | 'append-into';
  anchorSectionPath?: string;
}

export interface InsertIntoSectionArgs extends BaseToolArgs {
  filename: string;
  sectionPath: string;
  content: string;
  position: 'start' | 'end';
}

export interface ReportProgressArgs {
  message: string;
}

export interface SubmitResponseArgs {
  message: string;
  /** When true and the task is fully complete, the base loop ticks every
   *  remaining todo so the checklist shows done. Omitted/false when the
   *  submit is a question or a blocked state (task not actually finished). */
  markAllTodosDone?: boolean;
}

/* eslint-disable-next-line @typescript-eslint/no-empty-object-type */
export interface UiMapArgs extends BaseToolArgs {}

export interface ListBooksArgs extends BaseToolArgs {
  /** Optional. Filter to one collection only. */
  collectionId?: string;
  /** Default 50, capped at 200. */
  limit?: number;
}

/* eslint-disable-next-line @typescript-eslint/no-empty-object-type */
export interface ListCollectionsArgs extends BaseToolArgs {}

export interface FoldStatsArgs extends BaseToolArgs {
  /** Optional. Fold up to AND INCLUDING this chat message id (a past-turn
   *  value). Omit to fold the whole active history (= the current stats the UI
   *  dialog shows). */
  messageId?: string;
}

export interface ProposeChatReplaceArgs extends BaseToolArgs {
  search: string;
  replace: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  intentFilter?: 'all' | GameIntent;
  roleFilter?: 'all' | 'user' | 'model';
  fields?: ChatReplaceField[];
}

/**
 * File-agent-specific actions: KB writes + UI-help + propose-chat-replace +
 * flow-control. file-agent's `ParsedAction = ReadOnlyAction | WriteOnlyAction`
 * (defined below) is the full union FileAgentService extends ReadOnlyAgent with.
 */
export type WriteOnlyAction =
  | { action: 'searchReplace'; args: SearchReplaceArgs; callId?: string }
  | { action: 'replaceFile'; args: ReplaceFileArgs; callId?: string }
  | { action: 'replaceSection'; args: ReplaceSectionArgs; callId?: string }
  | { action: 'insertSection'; args: InsertSectionArgs; callId?: string }
  | { action: 'insertIntoSection'; args: InsertIntoSectionArgs; callId?: string }
  | { action: 'uiMap'; args: UiMapArgs; callId?: string }
  | { action: 'listBooks'; args: ListBooksArgs; callId?: string }
  | { action: 'listCollections'; args: ListCollectionsArgs; callId?: string }
  | { action: 'foldStats'; args: FoldStatsArgs; callId?: string }
  | { action: 'proposeChatReplace'; args: ProposeChatReplaceArgs; callId?: string }
  | { action: 'reportProgress'; args: ReportProgressArgs; callId?: string }
  | { action: 'submitResponse'; args: SubmitResponseArgs; callId?: string }
  | { action: 'updateTodos'; args: UpdateTodosArgs; callId?: string };

/**
 * Full file-agent action union — discriminated by `action` name.
 * Recomposed from the read subset (in agent-runner) + the write/UI/flow
 * subset (declared above). Save-sim's PerEntitySaveAgent will define its
 * own ParsedAction equivalent (ReadOnlyAction | SaveSimCommitAction).
 */
export type ParsedAction = ReadOnlyAction | WriteOnlyAction;
