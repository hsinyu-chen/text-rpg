import { describe, expect, it } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { getLocale } from '../constants/locales';
import type { ChatMessage } from '../models/types';
import { AppConfigStore } from './app-config-store';
import { ChatHistoryService } from './chat-history.service';
import { GameStateService } from './game-state.service';
import { SceneBootService } from './scene-boot.service';
import { SessionService } from './session.service';

describe('SceneBootService', () => {
    it.each([true, false])('opens with the stored last scene, without its fiction-disclaimer line (declaration %s)', async declaration => {
        const locale = getLocale('zh-TW');
        const outline = '# last_scene\n\n[1000年 / 旅店 / 程楊宗[阿宗]\n(清醒)]\n\n<CREATIVE FICTION CONTEXT>\n他推開門。';
        let messages: ChatMessage[] = [];
        TestBed.configureTestingModule({
            providers: [
                { provide: GameStateService, useValue: { loadedFiles: signal(new Map([[locale.coreFilenames.STORY_OUTLINE, outline]])) } },
                { provide: SessionService, useValue: { saveCurrentSessionToBook: async () => undefined } },
                { provide: ChatHistoryService, useValue: { updateMessages: async (change: (prev: ChatMessage[]) => ChatMessage[]) => { messages = change(messages); } } },
                { provide: AppConfigStore, useValue: { outputLanguage: signal('zh-TW'), enableAdultDeclaration: signal(declaration) } }
            ]
        });

        expect(await TestBed.inject(SceneBootService).tryLocalBoot()).toEqual({ bootedLocally: true });

        const opening = messages.at(-1)!;
        expect(opening.content.endsWith('[1000年 / 旅店 / 程楊宗[阿宗]\n(清醒)]\n\n他推開門。')).toBe(true);
        expect(opening.content).not.toContain('CREATIVE FICTION CONTEXT');
        expect(opening.parts?.[0].text).toBe(opening.content);
    });
});
