import { DestroyRef, Injectable, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DOCUMENT } from '@angular/common';
import { MatSnackBar, MatSnackBarRef, TextOnlySnackBar } from '@angular/material/snack-bar';
import { EMPTY, Subject, from, fromEvent, of, timer } from 'rxjs';
import { catchError, concatMap, debounce, debounceTime, filter, tap } from 'rxjs/operators';
import { SessionService } from '../session.service';
import { SyncBackendResolver } from './sync-backend-resolver.service';
import { I18nService } from '@app/core/i18n';
import { WINDOW } from '@app/core/tokens/window.token';
import { SyncBackend, SyncDirection } from './sync.types';

const DEBOUNCE_MS = 60_000;
const VISIBILITY_COOLDOWN_MS = 30_000;
/** From the browser's `online` to the sync it brings: a connection that was just made often does not carry requests yet. */
const ONLINE_SETTLE_MS = 5_000;
const MAX_FAILURES = 3;

interface Trigger {
    /** True for visibility-cooldown / flush — bypass the debounce wait. */
    force: boolean;
}

/**
 * Auto-sync scheduling: rxjs-pipelined debounce + visibility-change and
 * back-online hooks + failure-count circuit breaker. `activeDirection()` answers from the
 * provider's settings and readiness; SyncService asks whether a turn is being generated.
 *
 * Lives separate from SyncService so the scheduling concern is testable
 * independent of the sync state machine, and so the visibility listener
 * isn't entangled with the public SyncService API.
 */
@Injectable({ providedIn: 'root' })
export class AutoSyncScheduler {
    private readonly doc = inject(DOCUMENT);
    private readonly win = inject(WINDOW);
    private readonly destroyRef = inject(DestroyRef);
    private readonly session = inject(SessionService);
    private readonly backends = inject(SyncBackendResolver);
    private readonly snackBar = inject(MatSnackBar);
    private readonly i18n = inject(I18nService);

    private readonly trigger$ = new Subject<Trigger>();
    private readonly syncedAt = signal(0);
    /** When the last sync that {@link notifySyncCompleted} told of ended, automatic or by hand; 0 before the first. */
    readonly lastSyncAt = this.syncedAt.asReadonly();
    private failureCount = 0;
    /**
     * True between the moment a debounce-eligible trigger fires and the
     * moment the pipeline actually emits (i.e. the silence window has
     * elapsed). Gates `flush()` so a visibility-hidden event doesn't
     * force a sync when nothing's actually queued.
     */
    private pendingDebounce = false;
    /** Set by `cancel()`, cleared by the next trigger: a run triggered before the cancel is dropped when its turn comes first. */
    private cancelled = false;
    /**
     * The currently-visible auth-lapse snackbar, if any. MatSnackBar
     * auto-dismisses an open snackbar when a new one opens — that
     * displacement fires the OLD ref's afterDismissed with
     * dismissedByAction=false, which would prematurely disable
     * auto-sync. We compare against this ref so only the latest
     * snackbar's natural dismissal counts.
     */
    private currentAuthSnackbar: MatSnackBarRef<TextOnlySnackBar> | null = null;

    /** Set by `register` so this service doesn't have to inject SyncService (circular). */
    private runner: (() => Promise<unknown>) | null = null;

    constructor() {
        this.installListeners();
        this.installEffects();
        this.installPipeline();
    }

    /** Hands over what a trigger runs; SyncService calls it once at construction, and a trigger before that is dropped. */
    register(runner: () => Promise<unknown>): void {
        if (this.runner) {
            // Idempotent — second call would be a wiring mistake. In
            // practice only SyncService calls this, exactly once.
            return;
        }
        this.runner = runner;
    }

    /**
     * The direction an automatic sync of the chosen source goes if it starts now, or `null` when none may run.
     * A source whose access lapsed gives `null` too, so a save does not count a failure against it.
     */
    activeDirection(): SyncDirection | null {
        if (this.cancelled) return null;
        const id = this.backends.activeBackendId();
        const mode = this.backends.autoSyncMode()[id];
        const b = this.backends.get(id);
        return mode !== 'off' && b?.supportsBackgroundSync && b.isReady() && b.isAuthenticated() ? mode : null;
    }

    schedule(immediate = false): void {
        if (this.failureCount >= MAX_FAILURES) return;
        this.trigger$.next({ force: immediate });
    }

    flush(): void {
        // Only force a run if we actually have a debounce window open.
        // Without this guard, every visibility-hidden would kick a sync
        // even when nothing changed since the last one.
        if (!this.pendingDebounce) return;
        this.trigger$.next({ force: true });
    }

    /** Drops the runs triggered so far that have not started, unless a new trigger comes before their turn. */
    cancel(): void {
        this.pendingDebounce = false;
        this.cancelled = true;
    }

    /**
     * SyncService calls this after a public sync op (`syncAll` /
     * `forcePushAll` / `forcePullAll` / `restoreSnapshot`) finishes
     * successfully. The timestamp gates the visibility-cooldown re-trigger;
     * failures don't update it (we want the next visible-tab to retry promptly).
     *
     * Also resets the failure-count circuit breaker — a successful
     * manual sync proves the backend is reachable, so any prior
     * auto-sync failures shouldn't keep the breaker tripped.
     */
    notifySyncCompleted(): void {
        this.syncedAt.set(Date.now());
        this.failureCount = 0;
    }

    /** SyncService.setActiveBackend wrapper hook: backend choice changed. */
    onBackendChanged(): void {
        this.failureCount = 0;
    }

    /** SyncService.setAutoSyncMode wrapper hook: the user changed the mode, so earlier failures no longer count. */
    onAutoToggle(): void {
        this.failureCount = 0;
    }

    /**
     * Feed the circuit breaker from a sync run that ran *outside* the
     * scheduler's own pipeline (currently `bootSync`). Success resets
     * the counter; failure increments and may disable auto-sync + toast
     * on hitting `MAX_FAILURES`. A failure while the browser is offline says
     * nothing of the source and is not counted.
     */
    recordRun(success: boolean): void {
        if (success) {
            this.failureCount = 0;
            return;
        }
        if (!this.win.navigator.onLine) return;
        this.failureCount++;
        if (this.failureCount >= MAX_FAILURES) {
            const id = this.backends.activeBackendId();
            const b = this.backends.get(id);

            if (b && !b.isAuthenticated()) {
                // If it failed because of auth (e.g. FSA grant expired),
                // give user a chance to re-grant before disabling.
                this.showAuthLapseSnackbar(b);
            } else {
                this.backends.setAutoSyncMode(id, 'off');
                this.snackBar.open(
                    this.i18n.translate('sync.autoSync.disabledAfterFailures', { max: MAX_FAILURES }),
                    this.i18n.translate('ui.CLOSE')
                );
            }
        }
    }

    private installPipeline(): void {
        this.trigger$
            .pipe(
                tap(() => {
                    this.pendingDebounce = true;
                    this.cancelled = false;
                }),
                // `force` triggers (visibility flush, schedule(immediate))
                // bypass the debounce wait. Otherwise wait for 60s of
                // silence before emitting. concatMap below serializes —
                // emissions during an in-flight run queue and play out
                // afterward, so changes that arrived mid-sync don't get
                // dropped.
                debounce((t: Trigger) => t.force ? of(0) : timer(DEBOUNCE_MS)),
                tap(() => { this.pendingDebounce = false; }),
                filter(() => this.runner !== null),
                concatMap(() => {
                    // Defensive: an async runner converts throws to
                    // rejected promises, but `this.runner!()` itself
                    // could synchronously throw (e.g. null-deref on a
                    // future refactor). Catching here prevents the
                    // outer subscription from terminating permanently.
                    try {
                        return from(this.runner!()).pipe(
                            // No tap-success: a run that syncs calls
                            // notifySyncCompleted itself.
                            tap({
                                error: e => {
                                    this.recordRun(false);
                                    console.warn(
                                        `[AutoSyncScheduler] Auto-sync failed (${this.failureCount}/${MAX_FAILURES} in a row)`,
                                        e
                                    );
                                }
                            }),
                            catchError(() => EMPTY)
                        );
                    } catch (e) {
                        console.error('[AutoSyncScheduler] Runner threw synchronously', e);
                        this.recordRun(false);
                        return EMPTY;
                    }
                }),
                takeUntilDestroyed(this.destroyRef)
            )
            .subscribe();
    }

    private installListeners(): void {
        // Listeners are kept alive for the entire app lifetime in production
        // (the service is providedIn: 'root'), but tests recreate the service
        // and would otherwise leak listeners onto the shared document/window.
        const onVisibilityChange = () => {
            if (this.doc.visibilityState === 'hidden') {
                this.flush();
            } else if (this.doc.visibilityState === 'visible') {
                if (Date.now() - this.lastSyncAt() > VISIBILITY_COOLDOWN_MS) {
                    this.schedule(true);
                }
            }
        };
        this.doc.addEventListener('visibilitychange', onVisibilityChange);
        this.destroyRef.onDestroy(() => {
            this.doc.removeEventListener('visibilitychange', onVisibilityChange);
        });
        fromEvent(this.win, 'online')
            .pipe(debounceTime(ONLINE_SETTLE_MS), takeUntilDestroyed(this.destroyRef))
            .subscribe(() => this.schedule(true));
    }

    private installEffects(): void {
        // React to every successful book save → schedule debounced auto-sync.
        effect(() => {
            const ts = this.session.lastSavedAt();
            if (ts > 0) this.schedule();
        });

        // Failures against an earlier config (creds / OAuth tokens / FSA handle) don't count against a new one.
        // An active source whose access lapsed prompts for it, since its automatic runs are skipped silently.
        const lastFingerprints = new Map<string, string>();
        effect(() => {
            for (const b of this.backends.list()) {
                const fp = b.configFingerprint();
                const prev = lastFingerprints.get(b.id);
                lastFingerprints.set(b.id, fp);
                // Skip by value, not by `prev === undefined`: if the
                // backend's async restore() resolves before this effect's
                // first tick, prev would be undefined yet fp would already
                // be in its resolved state. Treating that as "no change"
                // would miss a real auth lapse (e.g. autoSync=on from KV
                // but FSA transient grant already dropped to 'prompt').
                if (prev === fp) continue;
                if (fp === '' || fp.endsWith(':unknown')) continue;
                this.failureCount = 0;
                // Only prompt for the active backend — the scheduler only
                // processes the active one, so a lapse on an inactive
                // backend is harmless until the user swaps to it. Showing
                // its snackbar now would be noise.
                if (
                    b.id === this.backends.activeBackendId()
                    && this.backends.autoSyncEnabled()[b.id]
                    && !b.isAuthenticated()
                ) {
                    // untracked: this effect READS autoSyncEnabled() above
                    // for the condition; writing it from inside would form
                    // a self-trigger cycle without untracked.
                    untracked(() => {
                        this.showAuthLapseSnackbar(b);
                    });
                }
            }
        });
    }

    private showAuthLapseSnackbar(b: SyncBackend): void {
        const ref = this.snackBar.open(
            this.i18n.translate('sync.autoSync.permissionRegrantNeeded', { label: b.label }),
            b.authActionLabel,
            // 15s — security-relevant decision: leave enough time for a
            // distracted / cross-tab user to react before auto-disable.
            { duration: 15000 }
        );
        this.currentAuthSnackbar = ref;

        ref.onAction().pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
            // Mirror the afterDismissed guard: a displaced ref shouldn't
            // drive the auth flow even if its action somehow still fires.
            if (this.currentAuthSnackbar !== ref) return;
            b.authenticate().then(() => {
                // Successful re-auth: clear the circuit breaker and kick an
                // immediate run so the user doesn't have to wait for the
                // next save to see sync resume.
                this.failureCount = 0;
                this.schedule(true);
            }).catch((err: unknown) => {
                console.error(`[AutoSync] Failed to re-authenticate backend ${b.id}:`, err);
                this.backends.setAutoSyncMode(b.id, 'off');
                const msg = err instanceof Error ? err.message : String(err);
                this.snackBar.open(
                    this.i18n.translate('sync.autoSync.reauthFailed', { error: msg }),
                    this.i18n.translate('ui.CLOSE'),
                    { duration: 8000, panelClass: ['snackbar-error'] }
                );
            });
        });

        ref.afterDismissed().pipe(takeUntilDestroyed(this.destroyRef)).subscribe(dismiss => {
            // Stale dismissal (this ref was displaced by a newer auth
            // snackbar): swallow — the newer one owns the grace period.
            if (this.currentAuthSnackbar !== ref) return;
            this.currentAuthSnackbar = null;
            // Re-check auth: a timeout dismissal, or the user fixing the
            // grant via the settings page, should NOT disable. Only the
            // user actively ignoring an unresolved prompt does.
            if (!dismiss.dismissedByAction && !b.isAuthenticated()) {
                this.backends.setAutoSyncMode(b.id, 'off');
            }
        });
    }
}
