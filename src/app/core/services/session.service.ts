import { Injectable, inject, signal, effect } from '@angular/core';
import { GameStateService } from './game-state.service';
import { BookRepository, type BookUpdate } from './storage/book.repository';
import { FileRepository } from './storage/file.repository';
import { ChatHistoryRepository } from './storage/chat-history.repository';
import { FileSystemService, FolderRefusedError, type FolderRefusal } from './file-system.service';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { CacheManagerService } from './cache-manager.service';
import { MatSnackBar } from '@angular/material/snack-bar';
import { SessionSave, Scenario, Book, ROOT_COLLECTION_ID, ChatMessage } from '../models/types';
import { CollectionService } from './collection.service';
import { LastActiveBookStore } from './last-active-book-store';
import { AppConfigStore } from './app-config-store';
import { SessionFileService } from './session-file.service';
import { getCoreFilenames, getSectionHeaders } from '../constants/engine-protocol';
import { I18nService } from '../i18n';
import { LOCALES } from '../constants/locales';
import { convertLatexToSymbols, messagesWithSymbols, repairCorruptedLatex } from '../utils/latex.util';
import { extractActNumberFromKb, formatActName } from '../utils/act-name.util';
import { withoutLegacyForms } from '../utils/legacy-message.util';
import { applyFoldToStatsYaml, buildStatBaseline, parseStats } from './stats/stats-yaml.util';
import { isStatsYamlFilename, priorStatDeltaLists } from './stats/stats-opt-in.util';
import { computeCurrent } from './stats/stat-ledger.service';
import { SessionBookWriter, type StalePolicy } from './session-book-writer.service';
import { BookCopyService, withoutServerCache } from './book-copy.service';

/**
 * Build a stats block for a brand-new Book — zero usage, no cache, no
 * accumulated storage. Shared by every path that creates a Book so they
 * stay in lockstep on what "fresh" means.
 */
function buildFreshBookStats(): Book['stats'] {
    return {
        tokenUsage: { freshInput: 0, cached: 0, output: 0, total: 0 },
        estimatedCost: 0,
        historyStorageUsage: 0,
        sunkUsageHistory: [],
        kbStorageUsageAcc: 0,
        kbCacheName: null,
        kbCacheExpireTime: null,
        kbCacheTokens: 0,
        estimatedKbTokens: 0,
        kbCacheHash: null,
    };
}

/** A save that stamps the Book is a content change and always keeps the session; one that does not keeps only what is the session's own. */
function stalePolicyFor(bumpTimestamp: boolean): StalePolicy {
    return bumpTimestamp ? 'copy' : 'copyIfOwn';
}

function holdsCacheMetadata(stats: Book['stats']): boolean {
    return !!(stats.kbCacheName || stats.kbCacheExpireTime || stats.kbCacheTokens || stats.kbCacheHash);
}

/** Where {@link SessionService.loadFiles} reads the Book's files from: `file_store` as stored, the folder already picked, or a folder the picker opens for. */
export type FileSource = 'stored' | 'folder' | 'pickFolder';

/**
 * What {@link SessionService.loadFiles} did: loaded the files, left them because the player closed the picker, because
 * the session it was asked for is no longer current or because the folder was refused, or failed to read or save them.
 */
export type FileLoadOutcome = 'loaded' | 'cancelled' | 'sessionChanged' | 'folderRefused' | 'failed';

/** The message telling the user why a folder was refused. */
const FOLDER_REFUSAL_MESSAGES: Readonly<Record<FolderRefusal, string>> = {
    unreadable: 'ui.FOLDER_UNREADABLE',
    noStoryFiles: 'ui.FOLDER_HAS_NO_STORY_FILES',
};

/** The session as {@link SessionService.mark} took it; a kept copy leaves it current. */
export interface SessionMark {
    readonly generation: number;
}

/** What the player entered for a new game; each value fills its `<!uc_…>` tag in the scenario's files. */
interface NewGameProfile {
    name: string;
    faction: string;
    background: string;
    interests: string;
    appearance: string;
}

/**
 * Seed the next act's inherited KB with the closing act's FINAL numeric stats.
 *
 * The new Book starts with an empty chat, so its fold would otherwise reset every
 * stat to the template baseline. Fold the source Book's history (the same
 * active-timeline basis the engine uses) onto the source's own stats YAML and
 * write that folded state back into the COPY the next act inherits, so the new
 * act's baseline = where the previous act left off. Returns the patched files
 * array plus `malformed` — true iff a stats YAML failed to parse, so a genuine
 * YAML syntax error degrades to carrying that file verbatim (mirroring the
 * engine's per-turn no-stats degrade) instead of aborting the act advance.
 * Non-stats Books pass through unchanged.
 */
export function carryForwardStats(
    files: Book['files'],
    messages: ChatMessage[],
): { files: Book['files']; malformed: boolean } {
    let malformed = false;
    const patched = files.map((f) => {
        if (!isStatsYamlFilename(f.name)) return f;
        try {
            const { parsed } = parseStats(f.content);
            const state = computeCurrent(parsed, buildStatBaseline(parsed), priorStatDeltaLists(messages));
            return { ...f, content: applyFoldToStatsYaml(f.content, state) };
        } catch (err) {
            console.warn(
                `[SessionService] stats YAML "${f.name}" failed to parse during carry-forward; carrying it verbatim into the next act: ${err instanceof Error ? err.message : String(err)}`
            );
            malformed = true;
            return { ...f };
        }
    });
    return { files: patched, malformed };
}

@Injectable({
    providedIn: 'root'
})
export class SessionService {
    private state = inject(GameStateService);
    private books = inject(BookRepository);
    private files = inject(FileRepository);
    private chatRepo = inject(ChatHistoryRepository);
    private fileSystem = inject(FileSystemService);
    private providerRegistry = inject(LLMProviderRegistryService);
    private cacheManager = inject(CacheManagerService);
    private snackBar = inject(MatSnackBar);
    private collections = inject(CollectionService);
    private lastActiveBook = inject(LastActiveBookStore);
    private appConfig = inject(AppConfigStore);
    private sessionFile = inject(SessionFileService);
    private i18n = inject(I18nService);
    private writer = inject(SessionBookWriter);
    private bookCopy = inject(BookCopyService);

    /** The stored version (`lastActiveAt`) of the current Book this tab's memory came from; `null` without a current Book. */
    private basis: number | null = null;
    /** Changes whenever the session is unloaded, a Book is made current or a load fails; a kept copy keeps it. */
    private generation = 0;
    /** Session switches, saves and single-file writes, one at a time in call order. */
    private queue: Promise<unknown> = Promise.resolve();

    constructor() {
        // Only write — removal is handled explicitly in resetSession()
        effect(() => {
            const id = this.currentBookId();
            if (id) this.lastActiveBook.set(id);
        });
    }

    // Signals
    currentBookId = signal<string | null>(null);

    /**
     * Bumped each time the session is written into its Book or kept as a copy.
     * External services (SyncService) listen to this to schedule debounced
     * auto-sync without forming a circular DI dependency back into SessionService.
     */
    lastSavedAt = signal<number>(0);

    /**
     * Initializes the SessionService.
     * Restores the last active book ID to ensure session continuity.
     */
    async init() {
        const lastBookId = this.lastActiveBook.id();
        if (lastBookId) {
            try {
                const book = await this.books.get(lastBookId);
                if (book) {
                    console.log(`[SessionService] Auto-loading last book: ${book.name} (${lastBookId})`);
                    // autoSave=false on boot: there is no prior active book
                    // to write back, and we want the log to reflect that.
                    await this.loadBook(lastBookId, false);
                    return; // loadBook already restored messages
                } else {
                    console.warn(`[SessionService] Last active book ${lastBookId} not found. Clearing.`);
                    this.lastActiveBook.set(null);
                }
            } catch (error) {
                console.error('[SessionService] Failed to auto-load last book', error);
                this.state.status.set('idle');
                this.lastActiveBook.set(null);
            }
        }

        // Fallback: no book to load — restore raw chat history from IDB
        await this.loadHistoryFromStorage();
    }

    private set isContextInjected(v: boolean) { this.state.isContextInjected = v; }

    /**
     * Initializes a new game session using scenario templates. The new Book becomes
     * the current one once it is stored; when storing it fails, no Book is current
     * and the error is rethrown.
     */
    async startNewGame(profile: NewGameProfile, scenario: Scenario) {
        this.state.status.set('generating');
        const scenarioId = scenario.id;

        try {
            console.log(`[SessionService] Starting New Game (${scenarioId}) with profile:`, profile);

            // Fetched before the session work is queued: a slow scenario read holds up no save or switch.
            const scenarioFiles = await this.readScenarioFiles(scenario, profile);

            await this.serial(async () => {
                // CRITICAL: Clear existing session and files to prevent cross-session pollution
                // Auto-save current if exists, then unload
                await this.unload('copyIfOwn');

                // Create a Collection for this new game using the rule
                const collection = await this.collections.createForNewGame({ name: profile.name }, scenario);
                await this.enterNewBook(profile.name || 'New Adventure', collection.id, 'Beginning...');

                console.log(`[SessionService] Storage cleared for new game (${scenarioId})`);

                for (const [filename, content] of scenarioFiles) await this.files.save(filename, content);

                // Update local state and clear history
                this.state.loadedFiles.set(scenarioFiles);
                this.state.messages.set([]);
                this.state.sunkUsageHistory.set([]); // Reset sunk usage history
                await this.chatRepo.saveMessages([]);
                await this.chatRepo.saveSunkUsage([]); // Clear from IDB
                this.isContextInjected = false;

                // Sync state
                await this.reloadFiles(false, false);
            });

            // Notify success
            this.snackBar.open(
                this.i18n.translate('ui.GAME_INIT_SUCCESS'),
                this.i18n.translate('ui.CLOSE'),
                { duration: 3000 },
            );

            return true;

        } catch (e) {
            console.error('[SessionService] Failed to initialize new game', e);
            this.snackBar.open(
                this.i18n.translate('ui.GAME_INIT_FAILED'),
                this.i18n.translate('ui.CLOSE'),
                { duration: 5000 },
            );
            throw e;
        } finally {
            this.state.status.set('idle');
        }
    }

    /**
     * The scenario's core files by filename, the profile's tags filled, every
     * other tag replaced by its default and the story outline carrying its
     * `last_scene` marker. A file that fails to load is left out.
     */
    private async readScenarioFiles(scenario: Scenario, profile: NewGameProfile): Promise<Map<string, string>> {
        const scenarioId = scenario.id;
        const out = new Map<string, string>();
        const coreKeys: (keyof ReturnType<typeof getCoreFilenames>)[] = [
            'BASIC_SETTINGS', 'STORY_OUTLINE', 'CHARACTER_STATUS',
            'ASSETS', 'TECH_EQUIPMENT', 'WORLD_FACTIONS',
            'MAGIC', 'PLANS', 'INVENTORY'
        ];

        const replacements = [
            { pattern: /<!uc_name(?:\|[^>]+)?>/g, replacement: profile.name },
            { pattern: /<!uc_faction(?:\|[^>]+)?>/g, replacement: profile.faction },
            { pattern: /<!uc_background(?:\|[^>]+)?>/g, replacement: profile.background },
            { pattern: /<!uc_interests(?:\|[^>]+)?>/g, replacement: profile.interests },
            { pattern: /<!uc_appearance(?:\|[^>]+)?>/g, replacement: profile.appearance },
        ];

        for (const key of coreKeys) {
            const filename = scenario.files[key];
            if (!filename) {
                console.warn(`[SessionService] Key ${key} not defined for scenario ${scenarioId}`);
                continue;
            }

            let content = '';
            try {
                content = await this.fileSystem.getFallbackContent(`${scenario.baseDir}/${filename}`);
            } catch (e) {
                console.error(`[SessionService] Failed to load ${key} (${filename}) for scenario ${scenarioId}`, e);
                continue;
            }

            if (!content) {
                console.warn(`[SessionService] Content empty for ${key} (${filename})`);
                content = '';
            }

            // Apply specific profile replacements
            for (const r of replacements) {
                content = content.replace(r.pattern, r.replacement);
            }

            // Robust Cleanup: Replace any remaining <!tag|default|label> or <!tag|default> with their default text
            // then replace any remaining <!tag> with empty string to avoid showing variables
            content = content.replace(/<![^|>]*(?:\|([^|>]*))?(?:\|[^>]+)?>/g, (match, def) => def ? def.trim() : '');

            // Story Outline: Inject last_scene marker for startup
            // Check if this IS the Story Outline file (in any language)
            // We search for a locale that uses this filename as its story outline
            const matchedLocale = Object.values(LOCALES).find(l => l.coreFilenames.STORY_OUTLINE === filename);
            if (matchedLocale) {
                const sceneHeaders = getSectionHeaders(matchedLocale.id);
                const startSceneHeader = sceneHeaders.START_SCENE;

                if (content.includes(startSceneHeader)) {
                    const sceneContent = content.split(startSceneHeader)[1].split(/\n---|\n##/)[0].trim();
                    content += `\n\n# last_scene\n${sceneContent}`;
                    console.log(`[SessionService] Injected last_scene marker into ${filename} using header ${startSceneHeader}`);
                } else {
                    console.warn(`[SessionService] FAILED to inject last_scene: Header "${startSceneHeader}" not found in ${filename}`);
                }
            }

            out.set(filename, content);
        }
        return out;
    }

    /**
     * Unloads the current session from active memory/storage.
     * Optionally serializes current state to a Book before clearing.
     * @param save Whether to save the session first. A stored Book that is no longer
     * the session's basis is left as stored; the session is kept as a separate copy
     * when it holds a message that Book lacks.
     */
    async unloadCurrentSession(save: boolean): Promise<void> {
        await this.serial(() => this.unload(save ? 'copyIfOwn' : null));
    }

    /**
     * Saves the session under `save` (`null`: no save), clears the session stores
     * and memory, and returns the Book the session was last saved to: the current
     * Book after the save, `null` without one.
     */
    private async unload(save: StalePolicy | null): Promise<string | null> {
        console.log('[SessionService] Unloading current session...', { save });
        this.state.status.set('loading');
        try {
            if (save) {
                // Opening another Book is not a content change: a newer timestamp would make sync upload an unchanged Book.
                await this.saveSession(false, save);
            }
            const savedTo = this.currentBookId();

            // prompt_store is intentionally NOT cleared — prompts are app-global across book switches.
            await this.clearSessionStores();
            this.resetSession();

            console.log('[SessionService] Session unloaded successfully.');
            return savedTo;
        } catch (e) {
            console.error('Failed to unload session', e);
            throw e;
        } finally {
            this.state.status.set('idle');
        }
    }

    /** Clears `chat_store`'s session rows and `file_store`. */
    private async clearSessionStores(): Promise<void> {
        await this.chatRepo.deleteMessages();
        await this.chatRepo.deleteSunkUsage();
        await this.files.clear();
    }

    /** Resets the session memory to no current Book; a new session generation. */
    private resetSession(): void {
        this.state.messages.set([]);
        this.state.loadedFiles.set(new Map());

        // Clears local cache keys and signals only; the server cache stays, its metadata saved in the Book.
        this.cacheManager.resetCacheState();

        this.state.tokenUsage.set({ freshInput: 0, cached: 0, output: 0, total: 0 });
        this.state.estimatedKbTokens.set(0);
        this.state.kbCacheTokens.set(0);
        this.state.lastTurnUsage.set(null);
        this.state.lastTurnCost.set(0);
        this.state.historyStorageUsageAccumulated.set(0);
        this.state.sunkUsageHistory.set([]);
        this.state.storageUsageAccumulated.set(0);

        this.lastActiveBook.set(null);
        this.currentBookId.set(null);
        this.basis = null;
        this.generation++;
    }

    /** Makes `id` the current Book of a new session generation, based on its stored version `basis`. */
    private enterBook(id: string, basis: number | null): void {
        this.currentBookId.set(id);
        this.basis = basis;
        this.generation++;
    }

    /**
     * Stores a skeletal Book, so it is listed and every later save has a stored version to
     * write over, and makes it the current one; when storing it fails, no Book becomes current.
     */
    private async enterNewBook(name: string, collectionId: string, preview: string): Promise<Book> {
        const now = Date.now();
        const book: Book = {
            id: crypto.randomUUID(),
            name,
            collectionId,
            createdAt: now,
            lastActiveAt: now,
            preview,
            messages: [],
            files: [],
            stats: buildFreshBookStats(),
        };
        await this.books.save(book);
        this.enterBook(book.id, book.lastActiveAt);
        return book;
    }

    /** Resolves once no session switch, save or single-file write is queued or running, including those queued while it waits. */
    async idle(): Promise<void> {
        let settled: Promise<unknown>;
        do {
            settled = this.queue;
            await settled;
        } while (settled !== this.queue);
    }

    /** Runs `work` after every earlier session switch, save and single-file write has settled. */
    private serial<T>(work: () => Promise<T>): Promise<T> {
        const run = this.queue.then(work);
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** {@link serial}, running `stale` instead of `work` once `session`, by default that at the call, is no longer the current one. */
    private serialInSession<T>(work: () => Promise<T>, stale: () => T, session = this.mark()): Promise<T> {
        return this.serial(async () => (this.isCurrent(session) ? work() : stale()));
    }

    /**
     * Unloads the current session, saving it when a Book was current, and makes a new empty Book in
     * `collectionId` the current one once it is stored; when storing it fails, no Book is current and
     * the error is rethrown.
     */
    async startEmptySession(collectionId: string = ROOT_COLLECTION_ID) {
        await this.serial(async () => {
            // 1. Unload the current session (saving it when a Book was active)
            await this.unload(this.currentBookId() !== null ? 'copyIfOwn' : null);

            // 2. Store a new empty Book and make it current
            const book = await this.enterNewBook('New Session', collectionId, 'Empty Session');

            // 3. Initialize fresh stats
            this.state.tokenUsage.set({ freshInput: 0, cached: 0, output: 0, total: 0 });
            this.cacheManager.resetCacheState();

            console.log('[SessionService] Started empty session:', book.id);
        });
    }

    /**
     * Saves the session into the current Book once every earlier switch and save
     * has settled; skipped when the session changed since the call. A save that
     * stamps the Book (the default) keeps the session as a copy when the stored
     * Book is not its basis; one that does not, only when the session holds a
     * message the stored Book lacks.
     */
    saveCurrentSessionToBook(opts?: { bumpTimestamp?: boolean }): Promise<void> {
        const bumpTimestamp = opts?.bumpTimestamp ?? true;
        return this.serialInSession(
            () => this.saveSession(bumpTimestamp),
            () => console.log('[SessionService] Save skipped: the session changed since it was asked for.'),
        );
    }

    private async saveSession(bumpTimestamp: boolean, onStale: StalePolicy = stalePolicyFor(bumpTimestamp)): Promise<void> {
        const bookId = this.currentBookId();
        if (!bookId) {
            console.warn('[SessionService] No current book ID to save to.');
            return;
        }

        console.log(`[SessionService] Saving current session to Book ${bookId}...`);
        const result = await this.writer.write(bookId, this.basis, { bumpTimestamp, onStale });
        switch (result.kind) {
            case 'written':
                this.basis = result.lastActiveAt;
                this.lastSavedAt.set(Date.now());
                console.log(`[SessionService] Book ${bookId} saved.`);
                return;
            case 'left':
                console.log(`[SessionService] Book ${bookId} left as stored: it is newer than this session, which holds no message it lacks.`);
                return;
            case 'conflict':
                await this.keepAsCopy(result.book, result.stored);
        }
    }

    /** Saves `session` as a new Book next to the stored one, makes it the current Book and tells the user. */
    private async keepAsCopy(session: Book, stored: Book | undefined): Promise<void> {
        const copy = this.bookCopy.asCopy(session, await this.conflictCopyName(session));
        console.warn(`[SessionService] Book ${session.id} is newer than this session; keeping the session as Book ${copy.id}.`);
        await this.books.save(copy);
        this.currentBookId.set(copy.id);
        this.basis = copy.lastActiveAt;
        this.lastSavedAt.set(Date.now());
        this.snackBar.open(
            this.i18n.translate(stored ? 'ui.CONFLICT_COPY_SAVED' : 'ui.CONFLICT_COPY_SAVED_DELETED', { name: copy.name }),
            this.i18n.translate('ui.CLOSE'),
            { duration: 0 },
        );
    }

    /**
     * Keeps the version of a Book on this device next to what the cloud has, once every earlier switch and save
     * has settled: in one transaction, while the stored Book is still at `expectedLocal`, stores it as a new Book
     * named as a conflict copy and `incoming`, or nothing for a Book deleted elsewhere (`null`), under `bookId`.
     * A session on that stored version goes on in the copy, nothing reloaded, and keeps its server cache; any
     * other copy names no server cache. Resolves the copy, or `null`, writing nothing, when the stored Book is
     * gone or at another version.
     */
    keepBothVersions(bookId: string, expectedLocal: number, incoming: Book | null): Promise<Book | null> {
        return this.serial(async () => {
            const stored = await this.books.get(bookId);
            if (!stored) return null;
            const name = await this.conflictCopyName(stored);
            // Only the queue moves the session, so this holds from the transaction to the move.
            const sessionMovesOnto = this.currentBookId() === bookId && this.basis === expectedLocal;
            const copy = await this.books.replaceKeepingCopy(
                bookId, expectedLocal, incoming, read => this.bookCopy.asCopy(sessionMovesOnto ? read : withoutServerCache(read), name),
            );
            if (!copy) return null;
            console.warn(`[SessionService] Book ${bookId} changed here and in the cloud; this device's version is kept as Book ${copy.id}.`);
            if (sessionMovesOnto) {
                this.currentBookId.set(copy.id);
                this.basis = copy.lastActiveAt;
            }
            return copy;
        });
    }

    /** A name for a conflict copy of `book` that no other Book in its folder has. */
    private conflictCopyName(book: Book): Promise<string> {
        return this.bookCopy.uniqueName(this.i18n.translate('ui.CONFLICT_COPY_NAME', { name: book.name }), book.collectionId || ROOT_COLLECTION_ID);
    }

    /**
     * Loads a Book into the active session once every earlier switch and save has
     * settled. A failed load leaves no current Book, clears the session stores,
     * shows an error and rethrows.
     * @param id The ID of the book to load.
     * @param autoSave Whether to save the current session before unloading, as {@link unloadCurrentSession} does:
     * true for opening a Book, the newer-cloud-version prompt's load and the boot sync's reload; false at the start,
     * with no session before it.
     */
    loadBook(id: string, autoSave = true): Promise<void> {
        return this.serial(() => this.load(id, autoSave ? 'copyIfOwn' : null));
    }

    /**
     * Has the session show what is stored after a sync wrote or deleted its Book `bookId`, without saving it: that Book,
     * or the most recently active one, or none, when it is gone. Runs once every earlier switch and save has settled,
     * and only while `bookId` is still the current Book and `allowed()` holds then. Resolves whether only `allowed()`
     * held it back.
     */
    followStored(bookId: string, allowed: () => boolean): Promise<boolean> {
        return this.serial(async () => {
            const target = await this.books.get(bookId) ?? await this.latestBook();
            if (this.currentBookId() !== bookId) return false;
            if (!allowed()) {
                console.log(`[SessionService] Book ${bookId} is in use; the session stays as it is.`);
                return true;
            }
            if (target) await this.load(target.id, null);
            else await this.unload(null);
            return false;
        });
    }

    private async latestBook(): Promise<Book | undefined> {
        return (await this.books.list()).sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
    }

    private async load(id: string, save: StalePolicy | null): Promise<void> {
        console.log(`[SessionService] Loading Book ${id}... (save on unload: ${save})`);

        // 1. Unload current
        if (this.currentBookId()) {
            await this.unload(save);
        }

        // 2. Fetch target Book and make it current
        let book: Book;
        try {
            const target = await this.books.get(id);
            if (!target) {
                throw new Error(`Book ${id} not found!`);
            }
            this.enterBook(target.id, target.lastActiveAt);
            book = target;
        } catch (e) {
            await this.abandonLoad(id, e);
            throw e;
        }

        this.state.status.set('loading');
        try {
            // 3. Rehydrate State
            // Restore Files
            await this.files.clear();
            const filesMap = new Map<string, string>();
            const tokensMap = new Map<string, number>();

            for (const f of book.files) {
                await this.files.save(f.name, f.content, f.tokens);
                filesMap.set(f.name, f.content);
                if (f.tokens) tokensMap.set(f.name, f.tokens);
            }
            this.state.loadedFiles.set(filesMap);
            this.state.fileTokenCounts.set(tokensMap);

            // hasStatsYaml derives from loadedFiles (a computed), so setting the
            // files above is enough — no manual opt-in flag to maintain here.

            // Prompts are app-global — they live in prompt_store across all
            // book switches and are no longer carried in the Book payload.

            // Restore Messages
            await this.chatRepo.deleteMessages();
            await this.chatRepo.deleteSunkUsage();
            // Repair corrupted LaTeX in existing messages from older sessions
            const repairedMessages = withoutLegacyForms(book.messages)
                .map(m => ({
                    ...m,
                    content: repairCorruptedLatex(m.content),
                    thought: m.thought ? repairCorruptedLatex(m.thought) : m.thought,
                    analysis: m.analysis ? repairCorruptedLatex(m.analysis) : m.analysis,
                    summary: m.summary ? convertLatexToSymbols(m.summary) : m.summary,
                    character_log: m.character_log?.map(c => convertLatexToSymbols(c)),
                    inventory_log: m.inventory_log?.map(i => convertLatexToSymbols(i)),
                    quest_log: m.quest_log?.map(q => convertLatexToSymbols(q)),
                    world_log: m.world_log?.map(w => convertLatexToSymbols(w)),
                    parts: m.parts?.map(p => ({
                        ...p,
                        text: p.text ? (m.role === 'model' && (p.thought || p.thoughtSignature) ? repairCorruptedLatex(p.text) : convertLatexToSymbols(p.text)) : p.text
                    })) || []
                }));
            await this.chatRepo.saveMessages(repairedMessages);
            this.state.messages.set(repairedMessages);
            if (repairedMessages.length > 0) this.isContextInjected = true;

            // Restore Stats
            this.state.tokenUsage.set(book.stats.tokenUsage);
            this.state.historyStorageUsageAccumulated.set(book.stats.historyStorageUsage);
            this.state.sunkUsageHistory.set(book.stats.sunkUsageHistory);

            // Restore Cost Active Accumulation
            this.state.storageUsageAccumulated.set(book.stats.kbStorageUsageAcc);

            // Restore Cache Metadata
            const stats = book.stats;
            if (stats.kbCacheName) {
                this.state.kbCacheName.set(stats.kbCacheName);
                if (stats.kbCacheExpireTime) this.state.kbCacheExpireTime.set(stats.kbCacheExpireTime);
                this.state.kbCacheTokens.set(stats.kbCacheTokens);
                if (stats.kbCacheHash) this.state.kbCacheHash.set(stats.kbCacheHash);
                const restoredTotal = stats.estimatedKbTokens || Array.from(tokensMap.values()).reduce((a, b) => a + b, 0);
                this.state.estimatedKbTokens.set(restoredTotal);
                this.cacheManager.startStorageTimer({
                    tokens: stats.kbCacheTokens,
                    expireTime: stats.kbCacheExpireTime ?? null,
                    modelId: this.providerRegistry.getActiveModelId(),
                    cacheName: stats.kbCacheName
                });
            } else {
                this.cacheManager.resetCacheState();
            }

            console.log(`[SessionService] Book ${id} loaded.`);
        } catch (e) {
            this.state.status.set('error');
            await this.abandonLoad(id, e);
            throw e;
        } finally {
            this.state.status.set('idle');
        }
    }

    /** A failed load: clears the session stores (a failure there is only logged) and memory, and shows the error. */
    private async abandonLoad(id: string, error: unknown): Promise<void> {
        console.error(`[SessionService] Failed to load book ${id} `, error);
        try {
            await this.clearSessionStores();
        } catch (e) {
            console.error('[SessionService] Clearing the session stores after a failed load failed', e);
        }
        this.resetSession();
        // A turn sent before does not end the status it set, as its session is gone.
        this.state.status.set('idle');
        this.snackBar.open(
            this.i18n.translate('ui.BOOK_LOAD_FAILED'),
            this.i18n.translate('ui.CLOSE'),
            { duration: 0, panelClass: ['snackbar-error'] },
        );
    }

    /**
     * Renames a stored Book. Its `lastActiveAt` moves on so cloud sync uploads the
     * rename; the session's basis follows only when it was the stored version.
     */
    async renameBook(id: string, newName: string) {
        if (!newName || !newName.trim()) return;
        const name = newName.trim();
        await this.serial(() => this.updateBookFields(id, stored => ({ ...stored, name, lastActiveAt: Date.now() })));
    }

    /** Moves a stored Book to another collection, which must exist; a Book already there is left alone. */
    async moveBook(bookId: string, targetCollectionId: string): Promise<void> {
        await this.serial(async () => {
            if (!await this.collections.exists(targetCollectionId)) throw new Error('Target collection does not exist.');
            const result = await this.updateBookFields(bookId, stored => (
                stored.collectionId === targetCollectionId ? null : { ...stored, collectionId: targetCollectionId, lastActiveAt: Date.now() }
            ));
            if (!result.written && !result.stored) throw new Error(`Book ${bookId} not found.`);
        });
    }

    /**
     * Writes `change` of a stored Book's own fields; nothing for a Book that is not
     * stored. The session's basis follows a write of the current Book only when
     * the stored Book was the basis: a stale session stays stale.
     */
    private async updateBookFields(id: string, change: (stored: Book) => Book | null): Promise<BookUpdate> {
        const basis = id === this.currentBookId() ? this.basis : null;
        let basisHeld = false;
        const result = await this.books.update(id, stored => {
            if (!stored) return null;
            basisHeld = stored.lastActiveAt === basis;
            return change(stored);
        });
        if (result.written && basisHeld) this.basis = result.written.lastActiveAt;
        return result;
    }

    async createNextBook(appliedFiles?: Map<string, string>) {
        await this.serial(() => this.nextBook(appliedFiles));
    }

    private async nextBook(appliedFiles: Map<string, string> | undefined): Promise<void> {
        if (!this.currentBookId()) return;

        // 1. Name the new book one act past the highest act it will actually
        // contain. The story outline accumulates `## Act.N` headers on save.
        // Standalone "create next" names off the current (up-to-date) KB. The
        // save's "apply & new act" path passes the applied delta: there the
        // current KB is deliberately left un-applied (stays replayable) and so
        // lags a full act behind, but the new book = current KB overlaid with
        // the delta — naming off `loadedFiles` alone would come up one act
        // short, and off the delta alone would miss the highest act when the
        // outline hunk isn't in the delta. Merge mirrors the new book's content.
        const kbForNaming = appliedFiles
            ? new Map([...this.state.loadedFiles(), ...appliedFiles])
            : this.state.loadedFiles();
        const baseActNum = extractActNumberFromKb(kbForNaming) ?? 1;
        const newNameForNewBook = formatActName(baseActNum + 1);

        console.log(`[SessionService] Create Next: creating "${newNameForNewBook}"`);

        // 2. Unload and save the current book (under its existing name, or as a copy when the stored one is newer).
        const savedTo = await this.unload('copy');

        // 3. Re-read the saved book for its KB files + collection to seed the next one.
        const oldBook = savedTo === null ? undefined : await this.books.get(savedTo);
        if (!oldBook) return;

        if (!oldBook.files || oldBook.files.length === 0) {
            console.warn('[SessionService] Old book files are empty after unload — the next book will start with no KB.');
        }

        // 4. Create NEW Book
        const newBookId = crypto.randomUUID();

        // We do NOT set this.currentBookId directly here. We let load() handle
        // the switch. Setting it here would make load() unload again, saving the
        // *current empty state* (loadedFiles is cleared) onto the NEW book and
        // wiping the files we are about to copy.

        // Copy the KB files from the old book — `loadedFiles` is already cleared by
        // the unload above, so re-read them from the persisted old book.
        const { files, malformed } = carryForwardStats(oldBook.files || [], oldBook.messages || []);
        if (malformed) {
            this.snackBar.open(
                this.i18n.translate('ui.STATS_YAML_MALFORMED_CARRY_FORWARD'),
                this.i18n.translate('ui.CLOSE'),
                { duration: 5000 },
            );
        }
        // Prompts are app-global (stored in prompt_store) — not copied per-book.

        const newBook: Book = {
            id: newBookId,
            name: await this.bookCopy.uniqueName(newNameForNewBook, oldBook.collectionId || ROOT_COLLECTION_ID),
            collectionId: oldBook.collectionId || ROOT_COLLECTION_ID, // Inherit collection from previous Act
            createdAt: Date.now(),
            lastActiveAt: Date.now(),
            preview: 'New Chapter',
            messages: [],
            files: files, // COPIED KB
            stats: buildFreshBookStats(),
        };

        await this.books.save(newBook);

        // Load the new book (rehydrate files). Its messages start empty, so the
        // derived pendingActAdvance lock is naturally clear for the new act.
        await this.load(newBookId, 'copyIfOwn');

        // Initialize Story (Start Session)
        // Note: The UI component will handle triggering the actual engine initialization
        // to avoid circular dependencies between SessionService and GameEngineService.
    }

    /**
     * Creates a new Book from an arbitrary set of files (e.g. a freshly extracted Scene KB),
     * persists it, and loads it as the active session. Preserves the current KB slot metadata
     * and copies the active 'system_main' prompt so the new book is immediately playable.
     * @returns The new book's id.
     */
    createSceneBook(name: string, files: Map<string, string>): Promise<string> {
        return this.serial(async () => {
            // Capture the active book's collection BEFORE unloading clears state.
            const sourceId = this.currentBookId();
            const sourceBook = sourceId ? await this.books.get(sourceId) : null;
            const collectionId = sourceBook?.collectionId || ROOT_COLLECTION_ID;

            if (this.currentBookId()) {
                await this.unload('copyIfOwn');
            }

            const newBookId = crypto.randomUUID();
            const filesArr: { name: string; content: string }[] = [];
            for (const [fileName, content] of files.entries()) {
                filesArr.push({ name: fileName, content });
            }

            // Prompts are app-global; nothing to copy into the new book.

            const newBook: Book = {
                id: newBookId,
                name,
                collectionId,
                createdAt: Date.now(),
                lastActiveAt: Date.now(),
                preview: 'New Scene',
                messages: [],
                files: filesArr,
                stats: buildFreshBookStats(),
            };

            await this.books.save(newBook);
            await this.load(newBookId, 'copyIfOwn');

            // Files were saved without token counts; recount now so `Est. Cache Size`
            // and per-file token displays are correct for the new book.
            await this.reloadFiles(false, false);
            await this.saveSession(true);

            return newBookId;
        });
    }

    /**
     * Forks an existing Book into a new Book whose history is truncated to
     * include the target message (inclusive). KB files are deep-copied; stats
     * reset to zero — the new Book starts a clean usage / cache slate so the
     * two playthroughs never share server-side cache state. Switches to the
     * new Book on success.
     *
     * If `sourceBookId` is the active Book, the current session is flushed
     * first so the fork operates on the persisted snapshot, not stale memory;
     * when the stored Book is newer, the session is kept as a copy and the
     * fork is cut from the copy.
     *
     * @throws if the source Book or messageId is not found.
     */
    async forkBookFromMessage(sourceBookId: string, messageId: string, newName: string): Promise<string> {
        if (!newName || !newName.trim()) {
            throw new Error('Fork name is required');
        }

        return this.serial(async () => {
            // Pre-validate WITHOUT side effects. If we let findIndex fail after
            // the unload the user is dumped into a blank UI with
            // no active book and no easy path back. When source is the active
            // Book the in-memory list may be ahead of disk, so probe live state;
            // otherwise probe the persisted snapshot.
            const isActive = this.currentBookId() === sourceBookId;
            const probeSource = isActive ? null : await this.books.get(sourceBookId);
            if (!isActive && !probeSource) {
                throw new Error(`Source book ${sourceBookId} not found`);
            }
            const probeMessages = isActive ? this.state.messages() : probeSource!.messages;
            if (!probeMessages.some(m => m.id === messageId)) {
                throw new Error(`Message ${messageId} not found in book ${sourceBookId}`);
            }

            // Validation passed — safe to flush the active session if needed; the fork is cut from the Book it was saved to.
            const flushedTo = isActive ? await this.unload('copy') : sourceBookId;

            const source = flushedTo === null ? undefined : await this.books.get(flushedTo);
            if (!source) {
                throw new Error(`Source book ${sourceBookId} not found after flush`);
            }
            const cutoff = source.messages.findIndex(m => m.id === messageId);
            if (cutoff === -1) {
                // Should not happen — pre-check was on the same source data — but
                // surface a recognizable error if a concurrent IDB write removed
                // the message between probe and flush.
                throw new Error(`Message ${messageId} disappeared between probe and flush`);
            }

            // Deep clone so future edits to either Book's messages don't mutate
            // the other through shared references (parts arrays, log arrays).
            const truncatedMessages: ChatMessage[] = source.messages
                .slice(0, cutoff + 1)
                .map(m => structuredClone(m));
            const clonedFiles = source.files.map(f => ({ ...f }));

            // Preview reflects the *new* tail, not the original's tail — otherwise
            // the Book list would show a "future" preview until the user takes a
            // turn. Mirrors the rule used in exportSession().
            const lastModelMsg = [...truncatedMessages].reverse()
                .find(m => m.role === 'model' && m.content && !m.isRefOnly);
            const preview = lastModelMsg?.content?.substring(0, 200) || source.preview;

            const newBookId = crypto.randomUUID();
            const newBook: Book = {
                id: newBookId,
                name: newName.trim(),
                collectionId: source.collectionId,
                createdAt: Date.now(),
                lastActiveAt: Date.now(),
                preview,
                messages: truncatedMessages,
                files: clonedFiles,
                stats: buildFreshBookStats(),
            };

            await this.books.save(newBook);
            await this.load(newBookId, 'copyIfOwn');
            return newBookId;
        });
    }

    /**
     * Deletes the Book once every earlier switch and save has settled. The current
     * Book first sends the request to delete the server cache its session holds,
     * then is unloaded without saving; another Book's server cache is left alone.
     */
    async deleteBook(id: string) {
        await this.serial(async () => {
            console.log(`[SessionService] Deleting book ${id} `);
            // If it's the current book, unload strictly without saving
            if (this.currentBookId() === id) {
                // Not awaited: it clears the local cache state before its request goes out, and an endpoint that never answers must not hold up the delete.
                void this.cacheManager.cleanupCache();
                await this.unload(null);
            }
            await this.books.delete(id);
        });
    }

    async nukeAllCaches() {
        const count = await this.cacheManager.clearAllServerCaches();
        // Wipe stale cache metadata from every stored book so the active-cache
        // UI badge stops lying about books whose remote cache is now gone.
        for (const book of await this.books.list()) {
            if (!holdsCacheMetadata(book.stats)) continue;
            await this.books.update(book.id, stored => {
                if (!stored || !holdsCacheMetadata(stored.stats)) return null;
                return withoutServerCache(stored);
            });
        }
        return count;
    }

    /**
     * Exports the current session state for saving.
     */
    exportSession(): SessionSave {
        const msgs = this.state.messages();
        const lastModelMsg = [...msgs].reverse().find(m => m.role === 'model' && m.content && !m.isRefOnly);
        const preview = lastModelMsg?.content?.substring(0, 200) || '';

        return {
            id: '',
            name: '',
            timestamp: Date.now(),
            messages: messagesWithSymbols(msgs),
            tokenUsage: this.state.tokenUsage(),
            historyStorageUsage: this.state.historyStorageUsageAccumulated(),
            sunkUsageHistory: this.state.sunkUsageHistory(),
            storyPreview: preview,
            kbHash: this.state.currentKbHash()
        };
    }

    /**
     * Imports a saved session state.
     */
    async importSession(save: SessionSave) {
        // Restore messages (apply same legacy migrations as the other load paths)
        const migrated = withoutLegacyForms(save.messages);
        this.state.messages.set(migrated);
        await this.chatRepo.saveMessages(migrated);

        // Restore usage stats
        this.state.tokenUsage.set(save.tokenUsage);
        this.state.sunkUsageHistory.set(save.sunkUsageHistory || []);

        // Restore history usage (Token-Seconds)
        const historyUsage = save.historyStorageUsage || 0;
        this.state.historyStorageUsageAccumulated.set(historyUsage);

        if (save.messages.length > 0) {
            this.isContextInjected = true;
        }

        console.log('[SessionService] Session imported:', save.name);
    }

    /**
     * Bulk imports files into the persistent store (IndexedDB) and reloads the engine state.
     */
    async importFiles(files: Map<string, string>) {
        this.state.status.set('loading');
        try {
            await this.sessionFile.writeFilesToStorage(files);
            await this.loadFiles('stored', true);
        } catch (err) {
            console.error('[SessionService] Import failed', err);
            throw err;
        } finally {
            this.state.status.set('idle');
        }
    }

    /**
     * Updates a single file in storage and refreshes the loadedFiles signal.
     * Persists KB change into the active Book LAST so the saved book carries
     * fresh kbCacheHash + nulled kbCacheName + recomputed estimatedKbTokens —
     * otherwise the cloud copy would advertise a cache keyed to the previous
     * content. Runs once every earlier switch and save has settled, and
     * rejects, changing nothing, when the session changed since the call.
     */
    updateSingleFile(filePath: string, content: string): Promise<void> {
        return this.serialInSession(() => this.writeFile(filePath, content), () => this.refuseFileWrite());
    }

    /**
     * Writes what `change` makes of a file, as {@link updateSingleFile} does: it gets the content the file has once
     * every earlier switch, save and single-file write has settled, undefined when it is not loaded, and gives the new
     * one, or null to write nothing. Resolves with whether it wrote. Rejects, changing nothing, with what `change`
     * throws, and once `session` is no longer the current one; when only saving the Book fails, the file is in the
     * session already.
     */
    editSingleFile(filePath: string, change: (content: string | undefined) => string | null, session: SessionMark): Promise<boolean> {
        return this.serialInSession(async () => {
            const content = change(this.state.loadedFiles().get(filePath));
            if (content === null) return false;
            await this.writeFile(filePath, content);
            return true;
        }, () => this.refuseFileWrite(), session);
    }

    private async writeFile(filePath: string, content: string): Promise<void> {
        await this.sessionFile.writeSingleFile(filePath, content);
        console.log('[SessionService] Updated file:', filePath);
        await this.saveSession(true);
    }

    /**
     * Removes a single file from storage and refreshes the loadedFiles signal,
     * then rebuilds the active Book so book.files no longer carries the file —
     * otherwise loadBook() on next reload would resurrect it into file_store.
     * Queued and refused like {@link updateSingleFile}.
     */
    deleteSingleFile(filePath: string): Promise<void> {
        return this.serialInSession(async () => {
            await this.sessionFile.deleteSingleFile(filePath);
            console.log('[SessionService] Deleted file:', filePath);
            await this.saveSession(true);
        }, () => this.refuseFileWrite());
    }

    private refuseFileWrite(): never {
        throw new Error(this.i18n.translate('ui.FILE_WRITE_SESSION_CHANGED'));
    }

    /** The current session, for work that must not go on in a session opened after it. */
    mark(): SessionMark {
        return { generation: this.generation };
    }

    /** Whether `session` is still the current one. */
    isCurrent(session: SessionMark): boolean {
        return this.generation === session.generation;
    }

    /**
     * Loads the Book's files from `from` and initializes the Knowledge Base, then
     * persists into the active Book, when there is one, so cloud sync sees
     * the load. Callers that re-read files without a real content change (the startup)
     * pass bumpTimestamp=false so sync isn't woken up for nothing.
     * `'pickFolder'` opens the folder picker at once, and closing it without a
     * folder changes nothing; reading the files and saving run once every earlier
     * switch and save has settled.
     *
     * Given `session`, or for `'pickFolder'` the session at the call, the load runs
     * only while that session is still the current one; otherwise it reads and
     * writes nothing and tells the user. `'stored'` without a mark loads into
     * whichever session is current by then. A folder that cannot be listed or
     * holds no story file changes nothing either, and the user is told why.
     *
     * The try/catch blocks are load-bearing: they preserve the
     * swallow-and-set-error-status contract callers depend on (app.component
     * doesn't try/catch this call), AND
     * they gate the Book persistence on a successful load so a half-loaded
     * state never ships to cloud sync.
     */
    async loadFiles(from: FileSource, bumpTimestamp: boolean, session?: SessionMark): Promise<FileLoadOutcome> {
        let mark = session;
        if (from === 'pickFolder') {
            mark ??= this.mark();
            try {
                // Before the loading state, so the OS picker isn't competing with a loading indicator.
                if (!await this.fileSystem.selectDirectory()) return 'cancelled';
            } catch (e) {
                console.error(e);
                this.state.status.set('error');
                return 'failed';
            }
        }
        return this.serial(async () => {
            if (mark && !this.isCurrent(mark)) {
                this.snackBar.open(
                    this.i18n.translate('ui.FOLDER_LOAD_SESSION_CHANGED'),
                    this.i18n.translate('ui.CLOSE'),
                    { duration: 5000 },
                );
                return 'sessionChanged';
            }
            return this.reloadFiles(from !== 'stored', bumpTimestamp);
        });
    }

    /**
     * Brings the KB's total token estimate, hash and server cache in line with the loaded files and the active model,
     * and saves the current Book without stamping it, once every earlier switch and save has settled; nothing without a
     * current Book. It works on the files in memory: every tab shares `file_store`, which may hold the files of a Book
     * open in another one. A failure is logged and sets the error status, which is left alone otherwise.
     */
    refreshKnowledgeBase(): Promise<void> {
        return this.serial(async () => {
            if (this.currentBookId() === null) return;
            try {
                await this.sessionFile.refreshKbState('settings');
                await this.saveSession(false);
            } catch (e) {
                console.error(e);
                this.state.status.set('error');
            }
        });
    }

    /**
     * `'loaded'` once the files are read and, with a current Book, the session's save has run; `'folderRefused'`,
     * telling the user why, when the folder was refused; `'failed'` when reading or saving threw.
     */
    private async reloadFiles(fromFolder: boolean, bumpTimestamp: boolean): Promise<'loaded' | 'folderRefused' | 'failed'> {
        try {
            await this.sessionFile.loadFilesIntoState(fromFolder);
            if (this.currentBookId()) {
                await this.saveSession(bumpTimestamp);
            }
            this.state.status.set('idle');
            return 'loaded';
        } catch (e) {
            if (e instanceof FolderRefusedError) {
                console.warn(`[SessionService] The folder was refused (${e.reason}); the Book's files are as they were.`);
                this.state.status.set('idle');
                this.snackBar.open(
                    this.i18n.translate(FOLDER_REFUSAL_MESSAGES[e.reason]),
                    this.i18n.translate('ui.CLOSE'),
                    { duration: 5000 },
                );
                return 'folderRefused';
            }
            console.error(e);
            this.state.status.set('error');
            return 'failed';
        }
    }

    /**
     * Loads chat history from local persistent storage.
     */
    async loadHistoryFromStorage() {
        const saved = await this.chatRepo.getMessages();
        if (saved && Array.isArray(saved)) {
            const migrated = withoutLegacyForms(saved);
            this.state.messages.set(migrated);
            if (saved.length > 0) {
                this.isContextInjected = true;
            }
        }

        // Restore sunk usage history
        const sunk = await this.chatRepo.getSunkUsage();
        if (Array.isArray(sunk)) {
            this.state.sunkUsageHistory.set(sunk);
        }
    }
}
