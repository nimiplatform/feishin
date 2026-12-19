import type { NimiShellElement } from '@nimiplatform/app-shell';

import { useEffect } from 'react';

import { syncConfiguredMusicServerOrigins } from './music-proxy-client';
import { abortAllActiveAiRequests, resolveNimiShell } from './runtime-bridge';
import { useNimiMusicStudioStore } from './studio-store';

import { useServerList } from '/@/renderer/store/auth.store';

export interface NimiLifecycleCallbacks {
    readonly onAbortAi: (reason: string) => void;
    readonly onClearRuntimeCache: () => void;
}

/**
 * Attaches strictly passive lifecycle listeners to `<nimi-shell>`.
 *
 * - Never calls `requireNimiRuntime` or triggers Nimi Center on mount.
 * - Never clears user state on transient `nimi:scope-change({ scope: null })`.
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

    shell.addEventListener('nimi:revoked', handleRevoked as EventListener);
    shell.addEventListener('nimi:disconnected', handleDisconnected as EventListener);

    return () => {
        shell.removeEventListener('nimi:revoked', handleRevoked as EventListener);
        shell.removeEventListener('nimi:disconnected', handleDisconnected as EventListener);
    };
}

export const NimiLifecycleBridge = () => {
    const clearRuntimeSyncCache = useNimiMusicStudioStore((state) => state.clearRuntimeSyncCache);
    const serverList = useServerList();

    useEffect(() => {
        void syncConfiguredMusicServerOrigins(Object.values(serverList)).catch(() => undefined);
    }, [serverList]);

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
