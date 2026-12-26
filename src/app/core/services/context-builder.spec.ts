import { describe, expect, it, beforeEach } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { ContextBuilderService, BuildContext } from './context-builder.service';
import { KnowledgeService } from './knowledge.service';
import { LanguageService } from './language.service';
import { GameStateService } from './game-state.service';
import { KVStore } from './kv/kv-store';
import { InMemoryKVStore } from '../testing/in-memory-kv-store';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { StatLedgerService } from './stats/stat-ledger.service';
import type { ChatMessage } from '../models/types';
import type { ParsedStats, StatValues } from '../models/stats.types';

function modelMsg(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return {
        id: 'm-' + Math.random().toString(36).slice(2, 8),
        role: 'model',
        content,
        parts: [{ text: content }],
        ...extra
    };
}

function userMsg(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return {
        id: 'u-' + Math.random().toString(36).slice(2, 8),
        role: 'user',
        content,
        parts: [{ text: content }],
        ...extra
    };
}

function emptyCtx(overrides: Partial<BuildContext> = {}): BuildContext {
    return {
        messages: [],
        contextMode: 'full',
        saveContextMode: 'full',
        smartContextTurns: 10,
        systemInstructionCache: 'SYS',
        loadedFiles: new Map(),
        kbCacheName: null,
        providerCapabilities: { cacheBakesContent: true } as BuildContext['providerCapabilities'],
        dynamicAction: '',
        dynamicContinue: '',
        dynamicFastforward: '',
        dynamicSystem: '',
        dynamicProtocolResolver: '',
        dynamicProtocolNarrator: '',
        dynamicProtocolSingle: '',
        dynamicCorrection: '',
        engineMode: 'single',
        enableStatsSystem: false,
        statsParsed: null,
        statsBaseline: null,
        ...overrides
    };
}

describe('ContextBuilderService', () => {
    let builder: ContextBuilderService;

    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [
                ContextBuilderService,
                LanguageService,
                KnowledgeService,
                { provide: KVStore, useValue: new InMemoryKVStore() },
                StatLedgerService,
                { provide: GameStateService, useValue: {} as unknown as GameStateService },
                { provide: LLMProviderRegistryService, useValue: { getActive: () => null } }
            ]
        });

        builder = TestBed.inject(ContextBuilderService);
    });

    describe('getLLMHistory', () => {
        it('returns empty when ctx.messages is empty', () => {
            expect(builder.getLLMHistory(emptyCtx())).toEqual([]);
        });

        it.each([['recent', 'full'], ['summarized', 'summarized']] as const)('sends a %s stored story without its fiction-disclaimer line', (_, contextMode) => {
            const header = '[聖曆 1000年 18:40 / 旅店一樓 / 程楊宗[阿宗](清醒)]';
            const stored = modelMsg(`${header}\n\n<CREATIVE FICTION CONTEXT>\n他推開門。`);
            const messages = [stored, ...Array.from({ length: 12 }, (_, i) => modelMsg(`第${i}回`, { summary: '走路' }))];
            const sent = JSON.stringify(builder.getLLMHistory(emptyCtx({ messages, contextMode })));
            expect(sent).not.toContain('CREATIVE FICTION CONTEXT');
            if (contextMode === 'full') expect(sent).toContain(`${header}\\n\\n他推開門。`);
        });

        it('passes through messages in full mode without summary blocks', () => {
            const ctx = emptyCtx({
                messages: [
                    userMsg('hello'),
                    modelMsg('hi there')
                ]
            });
            const history = builder.getLLMHistory(ctx);
            expect(history.length).toBe(2);
            expect(history[0].role).toBe('user');
            expect(history[1].role).toBe('model');
            expect(history[0].parts[0].text).toContain('hello');
        });

        it('drops ref-only messages by default', () => {
            const ctx = emptyCtx({
                messages: [
                    userMsg('kept'),
                    modelMsg('dropped', { isRefOnly: true }),
                    userMsg('also kept')
                ]
            });
            const history = builder.getLLMHistory(ctx);
            expect(history.length).toBe(2);
            expect(history[0].parts[0].text).toContain('kept');
            expect(history[1].parts[0].text).toContain('also kept');
        });

        it('rolls past messages into a stable summary block once size threshold is reached', () => {
            // Need >= SUMMARY_BLOCK_SIZE (10) model messages with summary content
            // PAST the recent window (smartContextTurns * 2 = 4 in this test).
            const msgs: ChatMessage[] = [];
            for (let i = 0; i < 12; i++) {
                msgs.push(userMsg(`u${i}`));
                msgs.push(modelMsg(`m${i}`, {
                    intent: 'action',
                    summary: `summary-${i}`
                }));
            }

            const ctx = emptyCtx({
                messages: msgs,
                contextMode: 'smart',
                smartContextTurns: 2  // recent window = 4 → 20 messages past, leaves room for a 10-block
            });

            const history = builder.getLLMHistory(ctx);
            // First content should be a summary block (role=user) containing
            // multiple `summary-X` lines.
            expect(history[0].role).toBe('user');
            expect(history[0].parts[0].text).toContain('summary-0');
            expect(history[0].parts[0].text).toContain('summary-9');
            // Recent messages still present at the tail.
            const tailText = history[history.length - 1].parts[0].text;
            expect(tailText).toBeTruthy();
        });

        it('uses saveContextMode when forceFullContext is true', () => {
            const msgs: ChatMessage[] = [];
            for (let i = 0; i < 8; i++) {
                msgs.push(userMsg(`u${i}`));
                msgs.push(modelMsg(`m${i}`, { intent: 'action', summary: `s-${i}` }));
            }

            const summarized = builder.getLLMHistory(emptyCtx({
                messages: msgs,
                contextMode: 'summarized',  // would compact past
                saveContextMode: 'full'     // forceFullContext switch
            }), true);

            // forceFullContext=true → use saveContextMode='full' → no summary roll-up
            expect(summarized[0].role).toBe('user');
            expect(summarized[0].parts[0].text).toContain('u0');
        });

        it('injects `[id: ...]` tags into compressed-summary entries too', () => {
            // Build enough model messages past the recent window to fill one
            // SUMMARY_BLOCK_SIZE (10) — those condensed entries should each
            // carry their own `[id: ...]` so SaveAgent can still cite them.
            const msgs: ChatMessage[] = [];
            for (let i = 0; i < 12; i++) {
                msgs.push(userMsg(`u${i}`));
                msgs.push(modelMsg(`m${i}`, {
                    id: `msg_${i}`,
                    intent: 'action',
                    summary: `summary-${i}`,
                }));
            }
            const ctx = emptyCtx({
                messages: msgs,
                contextMode: 'smart',
                smartContextTurns: 2,
            });
            const history = builder.getLLMHistory(ctx);
            const blockText = history[0].parts[0].text ?? '';
            expect(blockText).toContain('[id: msg_0]');
            expect(blockText).toContain('[id: msg_9]');
        });

        it('injects `[id: ...]` tags into each recent message', () => {
            // The first message also carries the ACT header (engine concern),
            // so assert containment rather than position — what matters is
            // that the agent (and the live payload preview) sees the tag.
            const ctx = emptyCtx({
                messages: [
                    userMsg('要把長劍給張三', { id: 'msg_user_1' }),
                    modelMsg('好的，已交付。', { id: 'msg_model_1' }),
                ],
            });
            const history = builder.getLLMHistory(ctx);
            expect(history[0].parts[0].text).toContain('[id: msg_user_1]\n要把長劍給張三');
            expect(history[1].parts[0].text).toContain('[id: msg_model_1]\n好的，已交付。');
        });

        it('honours custom filter predicate', () => {
            const ctx = emptyCtx({
                messages: [
                    userMsg('A'),
                    modelMsg('B'),
                    userMsg('C')
                ]
            });
            // Drop user messages.
            const history = builder.getLLMHistory(ctx, false, m => m.role !== 'user');
            expect(history.length).toBe(1);
            expect(history[0].role).toBe('model');
        });

        it('never re-feeds stat_delta into LLM history (excluded from getDetailFields)', () => {
            // The model message DOES carry a state-update field (character_log), so
            // the detail block is produced — but stat_delta's sentinel value must
            // not leak into it: numeric stats are re-derived each turn, never replayed.
            const ctx = emptyCtx({
                messages: [
                    userMsg('go'),
                    modelMsg('done', {
                        intent: 'action',
                        character_log: ['程楊宗 受傷'],
                        stat_delta: [{ key: 'hp', delta: -777 }],
                    }),
                ],
            });
            const text = builder.getLLMHistory(ctx).map(c => c.parts[0].text ?? '').join('\n');
            expect(text).toContain('character_log');
            expect(text).not.toContain('777');
            expect(text).not.toContain('stat_delta');
        });
    });

    describe('shouldOmitKbFromSystemInstruction', () => {
        it('returns false when no cache is active', () => {
            const ctx = emptyCtx({ kbCacheName: null });
            expect(builder.shouldOmitKbFromSystemInstruction(ctx)).toBe(false);
        });

        it('returns false when cache is active but provider does not bake KB into the cache (e.g. llama.cpp prefix-match)', () => {
            const ctx = emptyCtx({
                kbCacheName: 'cache-1',
                providerCapabilities: { cacheBakesContent: false } as BuildContext['providerCapabilities']
            });
            expect(builder.shouldOmitKbFromSystemInstruction(ctx)).toBe(false);
        });

        it('returns true when cache is active and provider bakes KB content server-side (e.g. Gemini)', () => {
            const ctx = emptyCtx({
                kbCacheName: 'cache-1',
                providerCapabilities: { cacheBakesContent: true } as BuildContext['providerCapabilities']
            });
            expect(builder.shouldOmitKbFromSystemInstruction(ctx)).toBe(true);
        });
    });

    describe('getEffectiveSystemInstruction', () => {
        it('strips the system-main version marker from the cached prompt', () => {
            const ctx = emptyCtx({
                systemInstructionCache: '<!-- @system-main-version: 2 -->\n\n# Body'
            });
            const out = builder.getEffectiveSystemInstruction(ctx, false);
            expect(out).not.toContain('@system-main-version');
            expect(out).toContain('# Body');
        });

        it('appends KB content when includeKB is true and loadedFiles has entries', () => {
            const ctx = emptyCtx({
                systemInstructionCache: 'SYS',
                loadedFiles: new Map([['a.md', 'KB-CONTENT']])
            });
            const out = builder.getEffectiveSystemInstruction(ctx, true);
            expect(out).toContain('SYS');
            expect(out).toContain('KB-CONTENT');
        });

        it('omits KB content when includeKB is false', () => {
            const ctx = emptyCtx({
                systemInstructionCache: 'SYS',
                loadedFiles: new Map([['a.md', 'KB-CONTENT']])
            });
            const out = builder.getEffectiveSystemInstruction(ctx, false);
            expect(out).toBe('SYS');
        });
    });

    describe('intentInjection', () => {
        it('returns the matching dynamic injection for each known intent', () => {
            const ctx = emptyCtx({
                dynamicAction: 'A',
                dynamicContinue: 'C',
                dynamicFastforward: 'F',
                dynamicSystem: 'SYS',
            });
            expect(builder.intentInjection(ctx, 'action')).toBe('A');
            expect(builder.intentInjection(ctx, 'continue')).toBe('C');
            expect(builder.intentInjection(ctx, 'fast_forward')).toBe('F');
            expect(builder.intentInjection(ctx, 'system')).toBe('SYS');
        });

        it('returns empty string for unknown intent', () => {
            expect(builder.intentInjection(emptyCtx(), 'unknown-intent')).toBe('');
        });
    });

    describe('augmentSingleCallHistory', () => {
        it('substitutes {{IDEAL_OUTCOME_CONSTRAINT}} into protocol_single when the latest user msg supplied userIdealOutcome', () => {
            const user = userMsg('walk forward', { userIdealOutcome: 'reach the plaza unseen' });
            const ctx = emptyCtx({
                messages: [user],
                dynamicAction: 'ACTION: {{USER_INPUT}}',
                dynamicProtocolSingle: 'PROTOCOL\n\n{{IDEAL_OUTCOME_CONSTRAINT}}\n\n{{USER_INPUT}}'
            });

            const history = builder.augmentSingleCallHistory(
                ctx,
                [{ role: 'user', parts: [{ text: 'walk forward' }] }],
                'action',
                'zh-tw'
            );

            const tail = history[history.length - 1].parts[0].text!;
            expect(tail).toContain('reach the plaza unseen');
            expect(tail).not.toContain('{{IDEAL_OUTCOME_CONSTRAINT}}');
        });

        it('drops {{IDEAL_OUTCOME_CONSTRAINT}} to empty when no userIdealOutcome was supplied', () => {
            const user = userMsg('walk forward');
            const ctx = emptyCtx({
                messages: [user],
                dynamicAction: 'ACTION: {{USER_INPUT}}',
                dynamicProtocolSingle: 'PROTOCOL\n\n{{IDEAL_OUTCOME_CONSTRAINT}}\n\n{{USER_INPUT}}'
            });

            const history = builder.augmentSingleCallHistory(
                ctx,
                [{ role: 'user', parts: [{ text: 'walk forward' }] }],
                'action',
                'zh-tw'
            );

            const tail = history[history.length - 1].parts[0].text!;
            expect(tail).not.toContain('{{IDEAL_OUTCOME_CONSTRAINT}}');
            expect(tail).not.toContain('使用者聲明的 ideal_outcome');
            expect(tail).not.toContain('User-declared ideal_outcome');
        });
    });

    describe('buildResolverContext — stats section', () => {
        // Sentinel-wrapped section mirrors the prompt-source shape; the static
        // mechanics line stands in for the real prose so we can assert it is
        // present (enabled) / gone (disabled) alongside the two slots.
        const RESOLVER_PROTOCOL =
            'PROTOCOL\n\n<!--STATS_SECTION-->\nSTATS MECHANICS TEXT\n\n{{STATS_DEFS}}\n\n{{STATS_RULES}}\n\n{{PC_STATS_CURRENT}}\n<!--/STATS_SECTION-->\n\n{{USER_INPUT}}';

        const statsParsed: ParsedStats = {
            stats: {
                hp: { type: 'scalar', value: 100, min: 0, max: 100, desc: 'Vitality; 0 means down. {{USER_INPUT}} stays literal.' },
                affinity: { type: 'map', value: { 王如花: 50 }, allow_new_item: true, desc: 'Per-NPC affinity' }
            },
            rules: 'Lose 5 hp per failed step. Echo {{USER_INPUT}} literally — must NOT be substituted.',
            events: []
        };
        const statsBaseline: StatValues = { hp: 100, affinity: { 王如花: 50 } };

        function resolverTail(ctx: BuildContext): string {
            const history = builder.buildResolverContext(ctx, {
                baseHistory: [{ role: 'user', parts: [{ text: 'attack' }] }],
                intent: 'action',
                lang: 'zh-tw'
            });
            return history[history.length - 1].parts[0].text!;
        }

        it('fills rules + pre-turn current values and keeps the mechanics text when enabled', () => {
            const ctx = emptyCtx({
                messages: [userMsg('attack')],
                enableStatsSystem: true,
                statsParsed,
                statsBaseline,
                dynamicProtocolResolver: RESOLVER_PROTOCOL
            });
            const tail = resolverTail(ctx);
            expect(tail).toContain('STATS MECHANICS TEXT');
            expect(tail).toContain('Lose 5 hp per failed step');
            expect(tail).toContain('hp: 100');
            expect(tail).toContain('affinity: { 王如花: 50 }');
            // The rendered stat definitions (with desc) are surfaced.
            expect(tail).toContain('hp — Vitality; 0 means down.');
            expect(tail).toContain('(scalar, 0–100)');
            expect(tail).toContain('affinity — Per-NPC affinity (map, new items allowed)');
            expect(tail).not.toContain('{{STATS_DEFS}}');
            expect(tail).not.toContain('{{STATS_RULES}}');
            expect(tail).not.toContain('{{PC_STATS_CURRENT}}');
            expect(tail).not.toContain('<!--STATS_SECTION-->');
        });

        it('escapes {{ }} inside a stat desc so the later USER_INPUT pass cannot fire in it', () => {
            const ctx = emptyCtx({
                messages: [userMsg('attack')],
                enableStatsSystem: true,
                statsParsed,
                statsBaseline,
                dynamicProtocolResolver: RESOLVER_PROTOCOL
            });
            const tail = resolverTail(ctx);
            const descLine = tail.split('\n').find(l => l.startsWith('hp — Vitality'))!;
            // The literal {{USER_INPUT}} authored in `desc` survives verbatim
            // (zero-width-spaced) and is NOT replaced by the player's "attack".
            expect(descLine).not.toContain('Vitality; 0 means down. attack stays literal.');
            expect(descLine.replace(new RegExp(String.fromCharCode(0x200b), 'g'), ''))
                .toBe('hp — Vitality; 0 means down. {{USER_INPUT}} stays literal. (scalar, 0–100)');
        });

        it('folds prior model messages stat_delta into the PRE-turn current values', () => {
            const ctx = emptyCtx({
                messages: [
                    userMsg('u1'),
                    modelMsg('m1', { stat_delta: [{ key: 'hp', delta: -30 }] }),
                    modelMsg('ref', { isRefOnly: true, stat_delta: [{ key: 'hp', delta: -999 }] }),
                    userMsg('attack')
                ],
                enableStatsSystem: true,
                statsParsed,
                statsBaseline,
                dynamicProtocolResolver: RESOLVER_PROTOCOL
            });
            const tail = resolverTail(ctx);
            // 100 - 30 = 70; the ref-only message's -999 must NOT count.
            expect(tail).toContain('hp: 70');
            expect(tail).not.toContain('hp: 100');
        });

        it('escapes {{ }} inside author rules so the later USER_INPUT pass cannot fire in it', () => {
            const ctx = emptyCtx({
                messages: [userMsg('attack')],
                enableStatsSystem: true,
                statsParsed,
                statsBaseline,
                dynamicProtocolResolver: RESOLVER_PROTOCOL
            });
            const tail = resolverTail(ctx);
            // The literal {{USER_INPUT}} authored in `rules` must survive verbatim
            // (zero-width-spaced) and NOT be replaced by the player's "attack".
            expect(tail).toContain('Echo');
            const rulesLine = tail.split('\n').find(l => l.startsWith('Lose 5 hp'))!;
            expect(rulesLine).not.toContain('Echo attack literally');
            // The trailing {{USER_INPUT}} slot (outside the rules) still resolves.
            expect(tail.trimEnd().endsWith('attack')).toBe(true);
        });

        it('strips the whole stats section (mechanics + slots) when disabled', () => {
            const ctx = emptyCtx({
                messages: [userMsg('attack')],
                enableStatsSystem: false,
                statsParsed: null,
                statsBaseline: null,
                dynamicProtocolResolver: RESOLVER_PROTOCOL
            });
            const tail = resolverTail(ctx);
            expect(tail).not.toContain('STATS MECHANICS TEXT');
            expect(tail).not.toContain('{{STATS_DEFS}}');
            expect(tail).not.toContain('{{STATS_RULES}}');
            expect(tail).not.toContain('{{PC_STATS_CURRENT}}');
            expect(tail).not.toContain('<!--STATS_SECTION-->');
            expect(tail).toContain('PROTOCOL');
            expect(tail.trimEnd().endsWith('attack')).toBe(true);
        });
    });
});
