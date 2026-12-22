import type { NimiAppSessionSnapshot, NimiShellElement } from '@nimiplatform/app-shell';

import { useEffect } from 'react';

import { getFeishinNimiHostBridge, syncConfiguredMusicServerOrigins } from './music-proxy-client';
import { abortAllActiveAiRequests, resolveNimiShell } from './runtime-bridge';
import { useNimiMusicStudioStore } from './studio-store';

import { useCurrentServerWithCredential } from '/@/renderer/store/auth.store';

export interface NimiLifecycleCallbacks {
    readonly onAbortAi: (reason: string) => void;
    readonly onClearRuntimeCache: () => void;
}

/**
 * Attaches strictly passive lifecycle listeners to `<nimi-shell>` using the
 * App Shell 0.28.0 `snapshot.revoked` / `snapshot.view` contract.
 *
 * - Never calls `requireNimiRuntime` or triggers Nimi Center on mount.
 * - Never treats `snapshot.view === null` as revocation.
 * - Preserves active Music Studio state and Feishin's own music server connection
 *   across same-view transient disconnects and reconnects (same `snapshot.view.viewKey`).
 * - Immediately aborts in-flight Nimi AI/integration/storage requests and clears
 *   Nimi runtime session state on late-mount or live revocation (`snapshot.revoked`),
 *   true sign-out, explicit manual disconnect, or account/view switch.
 */
export function attachNimiLifecycleListeners(
    shell: Pick<NimiShellElement, 'addEventListener' | 'removeEventListener' | 'snapshot'>,
    callbacks: NimiLifecycleCallbacks,
): () => void {
    let lastProcessedSnapshot: NimiAppSessionSnapshot | null = null;
    let wasRevoked = false;
    let wasSignedIn = false;
    let admittedAccountId: null | string = null;
    let activeViewKey: null | string = null;

    const triggerCleanup = (reason: string) => {
        callbacks.onAbortAi(reason);
        callbacks.onClearRuntimeCache();
    };

    const syncSnapshot = (snapshot: NimiAppSessionSnapshot) => {
        if (snapshot === lastProcessedSnapshot) {
            return;
        }
        lastProcessedSnapshot = snapshot;

        if (snapshot.revoked) {
            activeViewKey = null;
            wasSignedIn = false;
            if (!wasRevoked) {
                wasRevoked = true;
                triggerCleanup('Nimi authorization revoked');
            }
            return;
        }
        wasRevoked = false;

        const nextAccountId =
            snapshot.identity.status === 'signed-in'
                ? (snapshot.identity.user?.accountId ?? null)
                : null;
        const nextViewKey = snapshot.view?.viewKey ?? null;

        if (nextAccountId && admittedAccountId && nextAccountId !== admittedAccountId) {
            admittedAccountId = nextAccountId;
            activeViewKey = nextViewKey;
            wasSignedIn = true;
            triggerCleanup('Nimi account switched');
            return;
        }
        if (nextAccountId && !admittedAccountId) {
            admittedAccountId = nextAccountId;
        }

        if (nextViewKey && activeViewKey && nextViewKey !== activeViewKey) {
            activeViewKey = nextViewKey;
            wasSignedIn = snapshot.identity.status === 'signed-in';
            triggerCleanup('Nimi session view changed');
            return;
        }

        const explicitDisconnectReason =
            snapshot.runtime.status === 'disconnected' ? snapshot.runtime.reason : undefined;
        const signedOutAfterSignIn = wasSignedIn && snapshot.identity.status === 'signed-out';
        if (
            signedOutAfterSignIn ||
            explicitDisconnectReason === 'manual-disconnect' ||
            explicitDisconnectReason === 'signed-out'
        ) {
            activeViewKey = null;
            wasSignedIn = false;
            triggerCleanup(
                signedOutAfterSignIn || explicitDisconnectReason === 'signed-out'
                    ? 'Nimi session signed out'
                    : 'Nimi session disconnected',
            );
            return;
        }

        if (nextViewKey) {
            activeViewKey = nextViewKey;
        }
        if (snapshot.identity.status === 'signed-in') {
            wasSignedIn = true;
        }
    };

    syncSnapshot(shell.snapshot);

    const handleStateChange = (event: Event) => {
        const detail = (event as CustomEvent<{ readonly snapshot: NimiAppSessionSnapshot }>).detail;
        syncSnapshot(detail.snapshot);
    };

    const handleShellTransition = () => {
        syncSnapshot(shell.snapshot);
    };

    shell.addEventListener('nimi:state-change', handleStateChange as EventListener);
    shell.addEventListener('nimi:scope-change', handleShellTransition as EventListener);
    shell.addEventListener('nimi:disconnected', handleShellTransition as EventListener);
    shell.addEventListener('nimi:revoked', handleShellTransition as EventListener);

    return () => {
        shell.removeEventListener('nimi:state-change', handleStateChange as EventListener);
        shell.removeEventListener('nimi:scope-change', handleShellTransition as EventListener);
        shell.removeEventListener('nimi:disconnected', handleShellTransition as EventListener);
        shell.removeEventListener('nimi:revoked', handleShellTransition as EventListener);
    };
}

export const NimiLifecycleBridge = () => {
    const clearRuntimeSyncCache = useNimiMusicStudioStore((state) => state.clearRuntimeSyncCache);
    const currentServer = useCurrentServerWithCredential();

    const currentServerUrl = currentServer?.url;
    const currentServerRemoteUrl = currentServer?.remoteUrl;

    // Keep the Electron music proxy strictly bound to the currently selected server's
    // origin(s) so credentials are never forwarded to dormant or disconnected servers.
    useEffect(() => {
        const activeServers =
            currentServerUrl || currentServerRemoteUrl
                ? [{ remoteUrl: currentServerRemoteUrl, url: currentServerUrl }]
                : [];
        void syncConfiguredMusicServerOrigins(activeServers).catch(() => undefined);
    }, [currentServerRemoteUrl, currentServerUrl]);

    useEffect(() => {
        const host = getFeishinNimiHostBridge();
        if (!host?.onNimiSessionInvalidated) {
            return undefined;
        }
        return host.onNimiSessionInvalidated((payload) => {
            abortAllActiveAiRequests(
                payload?.reasonCode
                    ? `Nimi runtime session interrupted (${payload.reasonCode})`
                    : 'Nimi runtime session interrupted',
            );
            clearRuntimeSyncCache();
        });
    }, [clearRuntimeSyncCache]);

    useEffect(() => {
        const shell = resolveNimiShell();
        if (!shell) {
            return undefined;
        }
        return attachNimiLifecycleListeners(shell, {
            onAbortAi: abortAllActiveAiRequests,
            onClearRuntimeCache: clearRuntimeSyncCache,
        });
    }, [clearRuntimeSyncCache]);

    return null;
};
