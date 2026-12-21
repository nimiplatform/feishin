import merge from 'lodash/merge';
import { nanoid } from 'nanoid/non-secure';
import { devtools, persist } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import { shallow } from 'zustand/shallow';
import { createWithEqualityFn } from 'zustand/traditional';

import {
    clearServerCredentials,
    loadAllServerCredentials,
    notifySessionOnlyCredentialMode,
    saveServerCredentials,
} from '/@/renderer/nimi/credential-vault';
import {
    type CredentialStorageMode,
    getFeishinNimiHostBridge,
    syncConfiguredMusicServerOrigins,
} from '/@/renderer/nimi/music-proxy-client';
import {
    ServerListItem,
    ServerListItemWithCredential,
    ServerType,
} from '/@/shared/types/domain-types';

export interface AuthSlice extends AuthState {
    actions: {
        addServer: (args: ServerListItemWithCredential) => void;
        deleteServer: (id: string) => void;
        getServer: (id: string) => null | ServerListItemWithCredential;
        hydrateServerCredentials: () => Promise<CredentialStorageMode>;
        logout: () => void;
        setCurrentServer: (server: null | ServerListItemWithCredential) => void;
        setMusicFolderId: (musicFolderId: string[] | undefined) => void;
        updateServer: (id: string, args: Partial<ServerListItemWithCredential>) => void;
    };
}

export interface AuthState {
    credentialsHydrated: boolean;
    credentialStorageMode: CredentialStorageMode;
    currentServer: null | ServerListItemWithCredential;
    deviceId: string;
    serverList: Record<string, ServerListItemWithCredential>;
}

function hasValidServerCredentials(
    server:
        | null
        | Pick<ServerListItemWithCredential, 'credential' | 'ndCredential' | 'type'>
        | undefined,
): boolean {
    if (!server || !server.credential) {
        return false;
    }
    if (server.type === ServerType.NAVIDROME && !server.ndCredential) {
        return false;
    }
    return true;
}

function stripServerSecrets(
    server: null | ServerListItemWithCredential | undefined,
): null | ServerListItemWithCredential {
    if (!server) {
        return null;
    }
    const sanitized: ServerListItemWithCredential = {
        ...server,
        credential: '',
    };
    delete sanitized.ndCredential;
    return sanitized;
}

let hydrationPromise: null | Promise<CredentialStorageMode> = null;

export function resetAuthHydrationForTests(): void {
    hydrationPromise = null;
}

export const useAuthStore = createWithEqualityFn<AuthSlice>()(
    persist(
        devtools(
            immer((set, get) => ({
                actions: {
                    addServer: (args) => {
                        set((state) => {
                            state.serverList[args.id] = args;
                        });
                        if (args.credential || args.ndCredential) {
                            void saveServerCredentials(args.id, {
                                credential: args.credential || null,
                                ndCredential: args.ndCredential ?? null,
                            }).then((res) => {
                                set((state) => {
                                    state.credentialStorageMode = res.storageMode;
                                });
                            });
                        }
                    },
                    deleteServer: (id) => {
                        const wasCurrent = get().currentServer?.id === id;
                        set((state) => {
                            delete state.serverList[id];

                            if (state.currentServer?.id === id) {
                                state.currentServer = null;
                            }
                        });
                        void clearServerCredentials(id);
                        if (wasCurrent) {
                            void syncConfiguredMusicServerOrigins([]).catch(() => undefined);
                        }
                    },
                    getServer: (id) => {
                        const server = get().serverList[id];
                        if (server) return server;
                        return null;
                    },
                    hydrateServerCredentials: async () => {
                        if (hydrationPromise) {
                            return hydrationPromise;
                        }
                        hydrationPromise = (async () => {
                            const current = get();
                            const legacyEntries: Array<{
                                credential?: string;
                                id: string;
                                ndCredential?: string;
                            }> = [];

                            for (const [id, srv] of Object.entries(current.serverList)) {
                                if (srv?.credential || srv?.ndCredential) {
                                    legacyEntries.push({
                                        credential: srv.credential || undefined,
                                        id,
                                        ndCredential: srv.ndCredential || undefined,
                                    });
                                }
                            }
                            if (
                                current.currentServer &&
                                (current.currentServer.credential ||
                                    current.currentServer.ndCredential) &&
                                !legacyEntries.some((item) => item.id === current.currentServer?.id)
                            ) {
                                legacyEntries.push({
                                    credential: current.currentServer.credential || undefined,
                                    id: current.currentServer.id,
                                    ndCredential: current.currentServer.ndCredential || undefined,
                                });
                            }

                            const loaded = await loadAllServerCredentials();
                            let effectiveMode: CredentialStorageMode = loaded.storageMode;
                            const hydratedCredentials = { ...loaded.credentials };

                            // Migrate any legacy plaintext tokens found in pre-upgrade localStorage
                            // into OS-encrypted safeStorage (or session-only memory if unavailable).
                            for (const legacy of legacyEntries) {
                                const alreadyProtected = hydratedCredentials[legacy.id];
                                if (
                                    !alreadyProtected?.credential &&
                                    !alreadyProtected?.ndCredential
                                ) {
                                    const saved = await saveServerCredentials(
                                        legacy.id,
                                        {
                                            credential: legacy.credential ?? null,
                                            ndCredential: legacy.ndCredential ?? null,
                                        },
                                        { silentNotice: true },
                                    );
                                    effectiveMode = saved.storageMode;
                                    hydratedCredentials[legacy.id] = {
                                        ...(legacy.credential
                                            ? { credential: legacy.credential }
                                            : {}),
                                        ...(legacy.ndCredential
                                            ? { ndCredential: legacy.ndCredential }
                                            : {}),
                                    };
                                }
                            }

                            set((state) => {
                                for (const [id, srv] of Object.entries(state.serverList)) {
                                    const secrets = hydratedCredentials[id];
                                    if (secrets) {
                                        srv.credential = secrets.credential ?? srv.credential ?? '';
                                        if (secrets.ndCredential !== undefined) {
                                            srv.ndCredential = secrets.ndCredential;
                                        }
                                    }
                                }
                                if (state.currentServer) {
                                    const currentSecrets =
                                        hydratedCredentials[state.currentServer.id];
                                    if (currentSecrets) {
                                        state.currentServer.credential =
                                            currentSecrets.credential ??
                                            state.currentServer.credential ??
                                            '';
                                        if (currentSecrets.ndCredential !== undefined) {
                                            state.currentServer.ndCredential =
                                                currentSecrets.ndCredential;
                                        }
                                    }
                                }
                                state.credentialStorageMode = effectiveMode;
                                state.credentialsHydrated = true;
                            });

                            if (legacyEntries.length > 0 && effectiveMode === 'session-only') {
                                notifySessionOnlyCredentialMode(
                                    getFeishinNimiHostBridge()?.credentials
                                        ? 'os-encryption-unavailable'
                                        : 'web-browser',
                                );
                            }

                            const nextCurrent = get().currentServer;
                            await syncConfiguredMusicServerOrigins(
                                nextCurrent && hasValidServerCredentials(nextCurrent)
                                    ? [nextCurrent]
                                    : [],
                            ).catch(() => undefined);

                            return effectiveMode;
                        })();
                        return hydrationPromise;
                    },
                    logout: () => {
                        const currentServerId = get().currentServer?.id;
                        set((state) => {
                            const currentServer = state.currentServer;
                            if (!currentServer) {
                                return;
                            }

                            const server = state.serverList[currentServer.id];
                            if (server) {
                                server.credential = '';
                                server.ndCredential = undefined;
                                server.savePassword = false;
                            }

                            state.currentServer = null;
                        });
                        if (currentServerId) {
                            void clearServerCredentials(currentServerId);
                        }
                        void syncConfiguredMusicServerOrigins([]).catch(() => undefined);
                    },
                    setCurrentServer: (server) => {
                        set((state) => {
                            state.currentServer = server;
                        });
                        if (!server) {
                            void syncConfiguredMusicServerOrigins([]).catch(() => undefined);
                        }
                    },
                    setMusicFolderId: (musicFolderId: string[] | undefined) => {
                        set((state) => {
                            if (state.currentServer) {
                                state.currentServer.musicFolderId = musicFolderId;
                                const serverId = state.currentServer.id;
                                if (state.serverList[serverId]) {
                                    state.serverList[serverId].musicFolderId = musicFolderId;
                                }
                            }
                        });
                    },
                    updateServer: (id: string, args: Partial<ServerListItemWithCredential>) => {
                        let nextCredential: string | undefined;
                        let nextNdCredential: string | undefined;
                        const credentialsTouched = 'credential' in args || 'ndCredential' in args;

                        set((state) => {
                            const updatedServer = {
                                ...state.serverList[id],
                                ...args,
                            };

                            if (
                                state.currentServer?.id === id &&
                                !('musicFolderId' in args) &&
                                state.currentServer.musicFolderId !== undefined
                            ) {
                                updatedServer.musicFolderId = state.currentServer.musicFolderId;
                            }

                            state.serverList[id] = updatedServer;
                            if (state.currentServer?.id === id) {
                                state.currentServer = updatedServer;
                            }
                            nextCredential = updatedServer.credential;
                            nextNdCredential = updatedServer.ndCredential;
                        });

                        if (credentialsTouched) {
                            void saveServerCredentials(
                                id,
                                {
                                    credential: nextCredential || null,
                                    ndCredential: nextNdCredential ?? null,
                                },
                                { silentNotice: !nextCredential && !nextNdCredential },
                            ).then((res) => {
                                set((state) => {
                                    state.credentialStorageMode = res.storageMode;
                                });
                            });
                        }
                    },
                },
                credentialsHydrated: false,
                credentialStorageMode: 'session-only',
                currentServer: null,
                deviceId: nanoid(),
                serverList: {},
            })),
            { name: 'store_authentication' },
        ),
        {
            merge: (persistedState, currentState) => merge(currentState, persistedState),
            name: 'store_authentication',
            partialize: (state) => ({
                currentServer: stripServerSecrets(state.currentServer),
                deviceId: state.deviceId,
                serverList: Object.fromEntries(
                    Object.entries(state.serverList).map(([id, server]) => [
                        id,
                        stripServerSecrets(server)!,
                    ]),
                ),
            }),
            version: 2,
        },
    ),
);

export const useCredentialsHydrated = (): boolean =>
    useAuthStore((state) => state.credentialsHydrated);

export const useCurrentServerId = (): string =>
    useAuthStore((state) => {
        const currentServer = state.currentServer;

        if (!currentServer) {
            return '';
        }

        return currentServer.id;
    }, shallow);

export const useCurrentServer = () =>
    useAuthStore((state) => {
        if (!state.currentServer) {
            return null;
        }

        return {
            enableAudiobooks: state.currentServer?.enableAudiobooks,
            features: state.currentServer?.features,
            id: state.currentServer?.id,
            isAdmin: state.currentServer?.isAdmin,
            musicFolderId: state.currentServer?.musicFolderId,
            name: state.currentServer?.name,
            preferInstantMix: state.currentServer?.preferInstantMix,
            preferRemoteUrl: state.currentServer?.preferRemoteUrl,
            remoteUrl: state.currentServer?.remoteUrl,
            savePassword: state.currentServer?.savePassword,
            type: state.currentServer?.type,
            url: state.currentServer?.url,
            userId: state.currentServer?.userId,
            username: state.currentServer?.username,
            version: state.currentServer?.version,
        };
    }, shallow) as ServerListItem;

export const useIsAdmin = () =>
    useAuthStore((state) => {
        return {
            isAdmin: state.currentServer?.isAdmin ?? false,
            userId: state.currentServer?.userId,
        };
    }, shallow);

export const useCurrentServerWithCredential = () =>
    useAuthStore((state) => state.currentServer) as ServerListItemWithCredential;

export const useServerList = () => useAuthStore((state) => state.serverList);

export const useAuthStoreActions = () => useAuthStore((state) => state.actions);

export const getServerById = (id?: string) => {
    if (!id) {
        return null;
    }

    return useAuthStore.getState().actions.getServer(id);
};

export const usePermissions = () => {
    const { isAdmin, userId } = useIsAdmin();

    return {
        playlists: {
            editOwner: isAdmin,
            editPublic: isAdmin,
        },
        radio: {
            create: true,
            delete: isAdmin,
            edit: isAdmin,
        },
        userId: userId,
    };
};
