import { GAME_INTENTS } from '../constants/game-intents';
import { LOCALES } from '../constants/locales';
import type { ChatMessage } from '../models/types';

/** What the chat's retired save intent is stored as; nothing renders its rows. */
const RETIRED_SAVE_INTENT = 'save';

/** Old Books store an intent as its localized tag, such as "<Action>", instead of its id. */
const LEGACY_INTENT_TAG_MAP: Map<string, string> = (() => {
    const m = new Map<string, string>();
    for (const locale of Object.values(LOCALES)) {
        const t = locale.intentTags;
        m.set(t.ACTION, GAME_INTENTS.ACTION);
        m.set(t.FAST_FORWARD, GAME_INTENTS.FAST_FORWARD);
        m.set(t.SYSTEM, GAME_INTENTS.SYSTEM);
        m.set(t.SAVE, RETIRED_SAVE_INTENT);
        m.set(t.CONTINUE, GAME_INTENTS.CONTINUE);
    }
    return m;
})();

function migrateIntent(m: ChatMessage): ChatMessage {
    if (!m.intent) return m;
    const canonical = LEGACY_INTENT_TAG_MAP.get(m.intent);
    return canonical ? { ...m, intent: canonical } : m;
}

function migrateLegacyCorrection(raw: ChatMessage & { isCorrection?: boolean }): ChatMessage {
    if (!('isCorrection' in raw)) return raw;
    const m: ChatMessage & { isCorrection?: boolean } = { ...raw };
    if (m.isCorrection && !m.correction) {
        m.correction = '(legacy correction — original note unavailable)';
    }
    delete m.isCorrection;
    return m;
}

/** `messages` as loading takes them: intents and corrections of old Books in their current form, the rows of the retired save intent left out. */
export function withoutLegacyForms(messages: readonly ChatMessage[]): ChatMessage[] {
    return messages.map(m => migrateLegacyCorrection(migrateIntent(m))).filter(m => m.intent !== RETIRED_SAVE_INTENT);
}
