import i18n from '/@/i18n/i18n';
import { removeServerPassword } from '/@/renderer/nimi/credential-vault';
import { useAuthStore } from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { toast } from '/@/shared/components/toast/toast';
import { ServerListItem } from '/@/shared/types/types';

export interface ServerBoundAxiosRequestConfig {
    nimiBoundServerId?: string;
}

const AUTH_FAILURE_TOAST_ID = 'auth-failure';

export const authenticationFailure = (currentServer: null | ServerListItem, message?: string) => {
    const store = useAuthStore.getState();

    // Never log out or toast against a newly selected server when a stale/debounced
    // auth failure from a previously active server settles late.
    if (currentServer?.id && store.currentServer?.id !== currentServer.id) {
        return;
    }

    const serverId = currentServer?.id ?? store.currentServer?.id;

    toast.error({
        id: AUTH_FAILURE_TOAST_ID,
        message: message ?? (i18n.t('error.sessionExpiredError') as string),
    });

    if (!serverId) {
        return;
    }

    logger.warn('Music server session token expired', { serverId });
    void removeServerPassword(serverId);

    // logout() clears credentials on the server list entry and sets currentServer to null.
    // If there is no current server, still clear the matching server list entry.
    if (store.currentServer) {
        store.actions.logout();
    } else {
        store.actions.updateServer(serverId, {
            credential: '',
            ndCredential: undefined,
            savePassword: false,
        });
    }
};

export function getBoundServerId(config: unknown): string | undefined {
    if (!config || typeof config !== 'object') {
        return undefined;
    }
    const id = (config as ServerBoundAxiosRequestConfig).nimiBoundServerId;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
}
