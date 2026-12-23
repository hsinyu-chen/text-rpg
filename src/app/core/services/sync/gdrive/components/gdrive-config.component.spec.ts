import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';
import { I18nService } from '@app/core/i18n';
import { GoogleOAuthService } from '@app/core/services/google-oauth.service';
import { GDriveConfigComponent } from './gdrive-config.component';

describe('GDriveConfigComponent sign-in', () => {
    const login = vi.fn<() => Promise<string>>();
    const open = vi.fn();

    beforeEach(() => {
        login.mockReset();
        open.mockReset();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        TestBed.configureTestingModule({
            providers: [
                { provide: GoogleOAuthService, useValue: { login, getOAuthClientIdSnapshot: () => '' } },
                { provide: MatSnackBar, useValue: { open } },
                { provide: I18nService, useValue: { translate: (k: string, p?: Record<string, unknown>) => (p ? [k, ...Object.values(p)].join('|') : k) } },
            ],
        });
    });

    // Constructed directly: signing in needs no view, and skipping it avoids resolving the external template.
    const signIn = () => TestBed.runInInjectionContext(() => new GDriveConfigComponent()).signIn();

    it('says why signing in failed', async () => {
        login.mockRejectedValue(new Error('window blocked'));
        await signIn();
        expect(open).toHaveBeenCalledExactlyOnceWith('sync.gdrive.signInFailed|window blocked', 'ui.CLOSE', { duration: 5000 });
    });

    it('says nothing when signed in', async () => {
        login.mockResolvedValue('t');
        await signIn();
        expect(open).not.toHaveBeenCalled();
    });
});
