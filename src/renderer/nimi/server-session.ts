import { QueryClient } from '@tanstack/react-query';

import { clearServerCredentials } from './credential-vault';
import { syncConfiguredMusicServerOrigins } from './music-proxy-client';

import { useAuthStore } from '/@/renderer/store/auth.store';
import { getDlnaPlayer } from '/@/renderer/utils/host-capabilities';
import { ServerListItemWithCredential } from '/@/shared/types/domain-types';

/**
 * Cleanly disconnects the active music server without disturbing the user's Nimi
 * Runtime session or local AI Music Studio curations.
 */
export async function disconnectActiveMusicServer(options?: {
    readonly queryClient?: QueryClient;
    readonly serverId?: string;
}): Promise<void> {
    const authState = useAuthStore.getState();
    const targetServerId = options?.serverId ?? authState.currentServer?.id;

    if (options?.queryClient) {
        await options.queryClient.cancelQueries();
    }

    const dlna = getDlnaPlayer();
    if (dlna) {
        await dlna.disconnect().catch(() => undefined);
    }

    if (targetServerId) {
        await clearServerCredentials(targetServerId);
    }

    authState.actions.logout();
    await syncConfiguredMusicServerOrigins([]).catch(() => undefined);

    if (options?.queryClient) {
        setTimeout(() => {
            options.queryClient?.clear();
        }, 0);
    }
}

/**
 * Cleanly switches the active music server:
 * 1. Cancels in-flight requests for the previous server so stale responses cannot
 *    overwrite the new server's auth state.
 * 2. Clears the previous server's cached library data.
 * 3. Disconnects any active DLNA casting session bound to the previous server.
 * 4. Locks the Electron music proxy allowlist strictly to the newly selected server's
 *    origin(s) before activating it.
 */
export async function switchActiveMusicServer(
    server: ServerListItemWithCredential,
    options?: {
        readonly clearMusicFolder?: boolean;
        readonly queryClient?: QueryClient;
    },
): Promise<void> {
    const authState = useAuthStore.getState();
    const previousServerId = authState.currentServer?.id;
    const isChangingServer = Boolean(previousServerId && previousServerId !== server.id);

    if (options?.queryClient) {
        await options.queryClient.cancelQueries();
    }

    if (isChangingServer) {
        const dlna = getDlnaPlayer();
        if (dlna) {
            await dlna.disconnect().catch(() => undefined);
        }
    }

    await syncConfiguredMusicServerOrigins([server]).catch(() => undefined);

    authState.actions.setCurrentServer(server);
    if (options?.clearMusicFolder) {
        authState.actions.setMusicFolderId(undefined);
    }

    if (options?.queryClient && isChangingServer) {
        options.queryClient.clear();
    }
}
