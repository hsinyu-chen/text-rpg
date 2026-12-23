import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nService } from '../../i18n/i18n.service';
import { OAuthTokenStore } from '../oauth-token-store';
import { WebGisFlow } from './web-gis-flow';

interface Client {
    config: { client_id: string; callback: (r: object) => void; error_callback: (e: { type: string; message?: string }) => void };
    requested: { prompt?: string; hint?: string }[];
}

describe('WebGisFlow', () => {
    let clients: Client[];
    let email: string | null;
    let flow: WebGisFlow;

    beforeEach(() => {
        clients = [];
        email = null;
        vi.stubGlobal('google', {
            accounts: {
                oauth2: {
                    initTokenClient: (config: Client['config']) => {
                        const client: Client = { config, requested: [] };
                        clients.push(client);
                        return { requestAccessToken: (c: { prompt?: string }) => client.requested.push(c) };
                    },
                },
            },
        });
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        TestBed.configureTestingModule({
            providers: [
                { provide: OAuthTokenStore, useValue: { getUserEmail: () => email } },
                { provide: I18nService, useValue: { translate: (key: string) => `«${key}»` } },
            ],
        });
        flow = TestBed.inject(WebGisFlow);
        flow.init('client-1');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    const failureOf = (p: Promise<unknown>) => p.then(() => { throw new Error('signed in'); }, (e: unknown) => e as Error);

    it('resolves with the token Google gives', async () => {
        const signIn = flow.login();
        clients[0].config.callback({ access_token: 't', expires_in: 3599 });
        expect(await signIn).toEqual({ accessToken: 't', expiresInSeconds: 3599 });
        expect(clients[0].requested).toEqual([{ prompt: 'consent' }]);
    });

    it.each([
        [{ type: 'popup_closed', message: 'raw' }, '«sync.gdrive.errWindowClosed»', 'declined'],
        [{ type: 'popup_failed_to_open', message: 'raw' }, '«sync.gdrive.errWindowBlocked»', 'transient'],
        [{ type: 'unknown', message: 'Something else' }, 'Something else', 'transient'],
        [{ type: 'unknown' }, 'unknown', 'transient'],
    ])('ends the wait when Google reports %j for its window', async (report, message, outcome) => {
        for (const start of [() => flow.login(), () => flow.refresh()]) {
            const signIn = failureOf(start());
            clients.at(-1)!.config.error_callback(report);
            const error = await signIn;
            expect(error.message).toBe(message);
            expect(flow.classifyError(error)).toBe(outcome);
        }
    });

    it.each([
        [{ error: 'access_denied', error_description: 'raw' }, '«sync.gdrive.errAccessDenied»', 'declined'],
        [{ error: 'server_error', error_description: 'Google is down' }, 'Google is down', 'transient'],
        [{ error: 'server_error' }, 'server_error', 'transient'],
    ])('rejects with an error that can be shown when Google answers %j', async (response, message, outcome) => {
        const signIn = failureOf(flow.login());
        clients[0].config.callback(response);
        const error = await signIn;
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toBe(message);
        expect(flow.classifyError(error)).toBe(outcome);
    });

    it('asks with a window when the silent attempt needs one, and ends the wait when that one closes', async () => {
        email = 'someone@example.com';
        const refresh = failureOf(flow.refresh());
        expect(clients[0].requested).toEqual([{ prompt: '', hint: 'someone@example.com' }]);
        clients[0].config.callback({ error: 'interaction_required' });
        expect(clients[1].requested).toEqual([{ prompt: 'consent' }]);
        clients[1].config.error_callback({ type: 'popup_closed' });
        expect(flow.classifyError(await refresh)).toBe('declined');
    });

    it('signs in with the client id set last, and not at all after teardown', async () => {
        flow.init('client-2');
        void flow.login();
        expect(clients.map(c => c.config.client_id)).toEqual(['client-2']);
        flow.teardown();
        expect((await failureOf(flow.login())).message).toBe('Google Sign-In not initialized');
        expect(clients).toHaveLength(1);
    });

    it('treats an error that is not Google\'s as one to retry', () => {
        for (const error of [new Error('popup_closed'), { error: 'access_denied' }, null]) expect(flow.classifyError(error)).toBe('transient');
    });
});
