import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@app/core/models/types';
import type { BaseAction } from '../agent-runner.types';
import { dispatchChatReadTool } from './chat-read-tools-executor';

describe('dispatchChatReadTool', () => {
    const chatMessages: ChatMessage[] = [{
        id: 'm1',
        role: 'model',
        content: '[1000年 / 旅店 / 程楊宗]\n\n<CREATIVE FICTION CONTEXT>\n他推開門。',
        summary: '進了旅店。',
        parts: []
    }];
    const run = (action: string, args: object) => dispatchChatReadTool({ action, args } as BaseAction, { chatMessages })!.response;

    it('reads a stored story without its fiction-disclaimer line', () => {
        expect(run('readChatMessage', { messageIds: ['m1'], include: ['content', 'summary', 'thought'] })).toEqual({
            messages: [{ id: 'm1', url: 'app://message/m1', role: 'model', content: '[1000年 / 旅店 / 程楊宗]\n\n他推開門。', summary: '進了旅店。' }]
        });
    });

    it('searches the story as it is read', () => {
        expect(JSON.stringify(run('searchChatMessages', { pattern: '推開', scope: 'all' }))).toContain('程楊宗]\\n\\n他推開門。');
        expect(JSON.stringify(run('searchChatMessages', { pattern: 'CREATIVE', scope: 'all' }))).not.toContain('m1');
    });
});
