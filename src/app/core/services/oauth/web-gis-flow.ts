import { Injectable, inject } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { I18nService } from '../../i18n/i18n.service';
import { OAuthTokenStore } from '../oauth-token-store';
import { OAuthFlow, OAuthFlowResult, RefreshErrorClass, OAUTH_SCOPE } from './oauth-flow';

interface TokenResponse {
    access_token: string;
    expires_in: number;
    token_type: string;
    scope: string;
    error?: string;
    error_description?: string;
}

interface TokenClientConfig {
    client_id: string;
    scope: string;
    callback: (response: TokenResponse) => void;
    /** Google's window closed or never opened: `callback` is not called then. */
    error_callback: (error: { type: string; message?: string }) => void;
}

interface TokenClient {
    requestAccessToken: (overrideConfig?: { prompt?: string; hint?: string }) => void;
}

interface GoogleAccountsOAuth2 {
    initTokenClient: (config: TokenClientConfig) => TokenClient;
}

interface GoogleAccounts {
    oauth2: GoogleAccountsOAuth2;
}

interface Google {
    accounts: GoogleAccounts;
}

declare const google: Google | undefined;

/** Google's window ended without a token. `message` is ready to show; `code` is Google's own name for the reason. */
class WebGisSignInError extends Error {
    override readonly name = 'WebGisSignInError';

    constructor(message: string, readonly code: string) {
        super(message);
    }
}

/** What Google calls the failures the user caused or can do something about, and what to tell them. */
const FAILURE_KEYS: Readonly<Record<string, string>> = {
    popup_closed: 'sync.gdrive.errWindowClosed',
    popup_failed_to_open: 'sync.gdrive.errWindowBlocked',
    access_denied: 'sync.gdrive.errAccessDenied',
};

/**
 * Google Identity Services (GIS) popup flow for browser builds. Owns
 * the GIS script <script> element.
 *
 * GIS popups never issue a refresh token, so {@link refresh} is
 * implemented as a silent re-login attempt with the saved email as
 * `hint` — falls back to the regular interactive popup if Google
 * declines silent.
 */
@Injectable({ providedIn: 'root' })
export class WebGisFlow implements OAuthFlow {
    readonly refreshIncludesInteractive = true;

    private readonly doc = inject(DOCUMENT);
    private readonly tokenStore = inject(OAuthTokenStore);
    private readonly i18n = inject(I18nService);

    private currentClientId = '';

    // Tracks whether the GIS script has been requested so we don't append a
    // second <script> when init() runs again (e.g. user pasted creds after
    // boot in a build whose environment was empty).
    private gisScriptLoading = false;
    private gisScript: HTMLScriptElement | null = null;

    /** Sets the client id to sign in with and loads the GIS script if it is not there yet; safe to call repeatedly. */
    init(clientId: string): void {
        this.currentClientId = clientId;
        if (typeof google === 'undefined') this.loadScript();
    }

    /** Drops the client id; subsequent {@link login}/{@link refresh}
     *  calls will fail until {@link init} is called again. */
    teardown(): void {
        this.currentClientId = '';
    }

    login(): Promise<OAuthFlowResult> {
        return this.requestToken(true);
    }

    refresh(): Promise<OAuthFlowResult> {
        return this.requestToken(false);
    }

    classifyError(error: unknown): RefreshErrorClass {
        // Web has no refresh-token grant, so there's no `invalid` category.
        const declined = error instanceof WebGisSignInError && (error.code === 'popup_closed' || error.code === 'access_denied');
        return declined ? 'declined' : 'transient';
    }

    private loadScript(): void {
        if (this.gisScriptLoading) return;
        this.gisScriptLoading = true;
        const script = this.doc.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.defer = true;
        // If the script fails to load (ad blocker, offline, corp network
        // blocking accounts.google.com), reset the flag and detach the
        // failed tag so a later init() can append a fresh one instead of
        // silently no-oping or stacking dead <script> nodes.
        script.onerror = () => {
            console.warn('[WebGisFlow] Failed to load GIS script (network blocked?)');
            this.gisScriptLoading = false;
            script.remove();
            if (this.gisScript === script) this.gisScript = null;
        };
        this.gisScript = script;
        this.doc.body.appendChild(script);
    }

    private requestToken(forceInteractive: boolean): Promise<OAuthFlowResult> {
        return new Promise((resolve, reject) => {
            if (typeof google === 'undefined' || !this.currentClientId) {
                reject(new Error('Google Sign-In not initialized'));
                return;
            }

            const client = google.accounts.oauth2.initTokenClient({
                client_id: this.currentClientId,
                scope: OAUTH_SCOPE,
                callback: resp => {
                    if (!resp.error) {
                        resolve({ accessToken: resp.access_token, expiresInSeconds: resp.expires_in });
                    } else if (!forceInteractive && (resp.error === 'interaction_required' || resp.error === 'login_required')) {
                        console.warn('[WebGisFlow] Silent login failed, triggering interactive mode...');
                        this.requestToken(true).then(resolve).catch(reject);
                    } else {
                        reject(this.failure(resp.error, resp.error_description));
                    }
                },
                error_callback: ({ type, message }) => reject(this.failure(type, message)),
            });

            const savedEmail = this.tokenStore.getUserEmail();
            const config: { prompt?: string; hint?: string } = {};

            if (!forceInteractive && savedEmail) {
                config.hint = savedEmail;
                config.prompt = '';
            } else {
                config.prompt = 'consent';
            }

            console.log('[WebGisFlow] Requesting Web Token. Config:', config);
            client.requestAccessToken(config);
        });
    }

    private failure(code: string, description?: string): WebGisSignInError {
        const key = FAILURE_KEYS[code];
        return new WebGisSignInError(key ? this.i18n.translate(key) : description || code, code);
    }
}
