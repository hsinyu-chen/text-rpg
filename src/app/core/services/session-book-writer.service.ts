import { Injectable, inject } from '@angular/core';
import { Book, ROOT_COLLECTION_ID } from '../models/types';
import { messagesWithSymbols } from '../utils/latex.util';
import { extractActNumberFromKb, formatActName } from '../utils/act-name.util';
import { CostService } from './cost.service';
import { GameStateService } from './game-state.service';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { BookRepository } from './storage/book.repository';

/**
 * What a stale stored Book does to a write: `'copy'` always keeps the session; `'copyIfOwn'` only when the
 * stored Book is there and lacks one of the session's messages, and writes nothing when it is not stored.
 */
export type StalePolicy = 'copy' | 'copyIfOwn';

export type SessionWrite =
    | { kind: 'written'; lastActiveAt: number }
    /** The stored Book is not the basis and the session holds nothing to keep. */
    | { kind: 'left' }
    /** The stored Book is not the basis; `book` is the session as it would have been written, for the caller to keep under another id. */
    | { kind: 'conflict'; book: Book; stored: Book | undefined };

/** The session's part of a Book: everything but the identity and time fields the stored Book owns. */
type SessionContent = Omit<Book, 'name' | 'collectionId' | 'createdAt' | 'lastActiveAt'>;

/**
 * Writes the session in memory into its Book, only over the stored version the session is based on.
 * Reads memory and the database; never changes the current Book.
 */
@Injectable({ providedIn: 'root' })
export class SessionBookWriter {
    private state = inject(GameStateService);
    private books = inject(BookRepository);
    private providerRegistry = inject(LLMProviderRegistryService);
    private costService = inject(CostService);

    /**
     * Writes the session into `bookId` when the stored Book's `lastActiveAt` is `basis`, stamping
     * it now with `bumpTimestamp` and keeping the stored one otherwise; `onStale` decides the rest.
     */
    async write(bookId: string, basis: number | null, opts: { bumpTimestamp: boolean; onStale: StalePolicy }): Promise<SessionWrite> {
        const content = this.sessionContent(bookId);
        const now = Date.now();
        const asWritten = (stored: Book): Book => ({
            ...content,
            name: stored.name,
            collectionId: stored.collectionId || ROOT_COLLECTION_ID,
            createdAt: stored.createdAt,
            lastActiveAt: opts.bumpTimestamp ? now : stored.lastActiveAt,
        });

        const result = await this.books.update(bookId, stored => (stored && stored.lastActiveAt === basis ? asWritten(stored) : null));
        if (result.written) return { kind: 'written', lastActiveAt: result.written.lastActiveAt };

        const { stored } = result;
        if (opts.onStale === 'copyIfOwn' && (!stored || !holdsOwnMessage(content, stored))) return { kind: 'left' };
        const book = stored
            ? asWritten(stored)
            : { ...content, name: this.unnamedBookName(), collectionId: ROOT_COLLECTION_ID, createdAt: now, lastActiveAt: now };
        return { kind: 'conflict', book, stored };
    }

    private sessionContent(bookId: string): SessionContent {
        const messages = this.state.messages();
        const filesMap = this.state.loadedFiles();
        const fileTokens = this.state.fileTokenCounts();

        const files: { name: string, content: string, tokens?: number }[] = [];
        for (const [name, content] of filesMap.entries()) {
            files.push({ name, content, tokens: fileTokens.get(name) });
        }

        const tokenUsage = this.state.tokenUsage();
        const historyStorageUsage = this.state.historyStorageUsageAccumulated();
        const sunkUsageHistory = this.state.sunkUsageHistory();
        const kbStorageUsageAcc = this.state.storageUsageAccumulated();

        // Calculate estimated cost dynamically (same as sidebar-cost-prediction)
        const activeModelId = this.providerRegistry.getActiveModelId();
        const model = this.providerRegistry.getActiveModels().find(m => m.id === activeModelId);
        let estimatedCost = 0;
        if (model) {
            const activeTxn = this.costService.calculateSessionTransactionCost(messages, model);
            let sunkTxn = 0;
            for (const usage of sunkUsageHistory) {
                sunkTxn += this.costService.calculateTurnCost({
                    prompt: usage.prompt,
                    cached: usage.cached,
                    candidates: usage.candidates
                }, model.id);
            }
            const storageCost = this.costService.calculateStorageCost(kbStorageUsageAcc + historyStorageUsage, model.id);
            estimatedCost = activeTxn + sunkTxn + storageCost;
        }

        const preview = [...messages].reverse().find(m => m.role === 'model')?.content?.substring(0, 100) || '...';

        return {
            id: bookId,
            preview,
            messages: messagesWithSymbols(messages),
            files,
            stats: {
                tokenUsage,
                estimatedCost,
                historyStorageUsage,
                sunkUsageHistory,
                kbCacheName: this.state.kbCacheName(),
                kbCacheExpireTime: this.state.kbCacheExpireTime(),
                kbCacheTokens: this.state.kbCacheTokens(),
                estimatedKbTokens: this.state.estimatedKbTokens(),
                kbCacheHash: this.state.kbCacheHash(),
                kbStorageUsageAcc
            }
        };
    }

    /** The name of a session whose stored Book is gone: its act, or what it holds. */
    private unnamedBookName(): string {
        if (this.state.messages().length === 0) return 'Empty Session';
        const actNum = extractActNumberFromKb(this.state.loadedFiles());
        return actNum !== null ? formatActName(actNum) : 'Untitled Session';
    }
}

function holdsOwnMessage(content: SessionContent, stored: Book): boolean {
    const storedIds = new Set(stored.messages.map(m => m.id));
    return content.messages.some(m => !storedIds.has(m.id));
}
