import type { NimiShellElement } from '@nimiplatform/app-shell';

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
 * Attaches strictly passive lifecycle listeners to `<nimi-shell>`.
 *
 * - Never calls `requireNimiRuntime` or triggers Nimi Center on mount.
 * - Never clears user state on transient `nimi:scope-change({ scope: null })`.
 * - Never disconnects or modifies Feishin's music server authentication or playback.
 * - Aborts active AI streams and clears runtime-only sync metadata only on
 *   genuine revocation (`nimi:revoked`) or non-retained sign-out
 *   (`nimi:disconnected` with `detail.retained === false`).
 */
export function attachNimiLifecycleListeners(
    shell: Pick<NimiShellElement, 'addEventListener' | 'removeEventListener'>,
    callbacks: NimiLifecycleCallbacks,
): () => void {
    const handleRevoked = () => {
        callbacks.onAbortAi('Nimi authorization revoked');
        callbacks.onClearRuntimeCache();
    };

    const handleDisconnected = (event: Event) => {
        const detail = (event as CustomEvent<{ manual?: boolean; retained?: boolean }>).detail;
        if (detail && detail.retained === false) {
            callbacks.onAbortAi('Nimi session disconnected');
            callbacks.onClearRuntimeCache();
        }
    };

    const handleScopeChange = (event: Event) => {
        const detail = (event as CustomEvent<{ retained?: boolean; scope?: unknown }>).detail;
        if (detail && !detail.scope && detail.retained === false) {
            callbacks.onAbortAi('Nimi session cleared');
            callbacks.onClearRuntimeCache();
        }
    };

    shell.addEventListener('nimi:revoked', handleRevoked as EventListener);
    shell.addEventListener('nimi:disconnected', handleDisconnected as EventListener);
    shell.addEventListener('nimi:scope-change', handleScopeChange as EventListener);

    return () => {
        shell.removeEventListener('nimi:revoked', handleRevoked as EventListener);
        shell.removeEventListener('nimi:disconnected', handleDisconnected as EventListener);
        shell.removeEventListener('nimi:scope-change', handleScopeChange as EventListener);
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
