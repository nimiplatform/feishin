import type { NimiIntegrationCall, NimiIntegrationTarget } from '@nimiplatform/sdk/app';

import {
    NIMI_CONNECTION_REQUIRED_REASON_CODE,
    type NimiAppScope,
    type NimiRequireRuntimeResult,
} from '@nimiplatform/app-shell';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildProxiedMusicServerUrl } from '../music-proxy-client';
import {
    checkLocalNavidromeViaNimi,
    extractCandidateTrackQueriesFromCuration,
    findNavidromeIntegrationTarget,
    invokeAndPollIntegrationCall,
    NAVIDROME_LIBRARY_INTEGRATION_ID,
    savePlaylistToNavidromeViaNimi,
    searchLocalNavidromeViaNimi,
} from '../navidrome-integration';
import {
    abortAllActiveAiRequests,
    setNimiRuntimeBridgeOverrides,
} from '../runtime-bridge';

function createIntegrationScope(overrides: {
    getCall?: ReturnType<typeof vi.fn>;
    invoke?: ReturnType<typeof vi.fn>;
    listCatalog?: ReturnType<typeof vi.fn>;
}): NimiAppScope {
    const controller = new AbortController();
    return {
        client: {
            ai: {} as NimiAppScope['client']['ai'],
            appId: 'io.github.nimiplatform.feishin',
            integration: {
                cancelCall: vi.fn(),
                getCall: overrides.getCall ?? vi.fn(),
                invoke: overrides.invoke ?? vi.fn(),
                listCalls: vi.fn(async () => []),
                listCatalog: overrides.listCatalog ?? vi.fn(async () => []),
                listConnections: vi.fn(async () => []),
            },
            storage: {} as NimiAppScope['client']['storage'],
        } as unknown as NimiAppScope['client'],
        features: {
            agentManagement: false,
            localAgents: false,
            modelSettings: true,
        },
        signal: controller.signal,
        viewKey: 'user-1:runtime-1',
    };
}

describe('Feishin renderer music proxy URL builder & Navidrome Nimi Integration', () => {
    afterEach(() => {
        setNimiRuntimeBridgeOverrides({
            getShell: null,
            requireRuntime: null,
        });
    });

    it('rewrites http and https server URLs to same-origin /_music_proxy routes idempotently', () => {
        expect(buildProxiedMusicServerUrl('http://127.0.0.1:4533', 'https://feishin.invalid')).toBe(
            'https://feishin.invalid/_music_proxy/http/127.0.0.1:4533',
        );
        expect(
            buildProxiedMusicServerUrl('http://192.168.1.25:4533/rest/', 'https://feishin.invalid'),
        ).toBe('https://feishin.invalid/_music_proxy/http/192.168.1.25:4533/rest');
        expect(
            buildProxiedMusicServerUrl(
                'https://feishin.invalid/_music_proxy/http/127.0.0.1:4533/',
                'https://feishin.invalid',
            ),
        ).toBe('https://feishin.invalid/_music_proxy/http/127.0.0.1:4533');
    });

    it('polls integration.getCall while status === "accepted" until "completed"', async () => {
        const invoke = vi.fn(async (): Promise<NimiIntegrationCall> => ({
            accountLabel: 'local',
            callId: 'call-101',
            consumerDisplayName: 'Feishin',
            createdAt: null,
            errorCode: '',
            operation: 'library.server_info',
            resultJson: '',
            status: 'accepted',
            targetDisplayName: 'Navidrome',
            targetRef: 'target-navidrome-1',
            updatedAt: null,
        }));

        let pollCount = 0;
        const getCall = vi.fn(async (): Promise<NimiIntegrationCall> => {
            pollCount += 1;
            if (pollCount < 2) {
                return {
                    accountLabel: 'local',
                    callId: 'call-101',
                    consumerDisplayName: 'Feishin',
                    createdAt: null,
                    errorCode: '',
                    operation: 'library.server_info',
                    resultJson: '',
                    status: 'accepted',
                    targetDisplayName: 'Navidrome',
                    targetRef: 'target-navidrome-1',
                    updatedAt: null,
                };
            }
            return {
                accountLabel: 'local',
                callId: 'call-101',
                consumerDisplayName: 'Feishin',
                createdAt: null,
                errorCode: '',
                operation: 'library.server_info',
                resultJson: JSON.stringify({
                    openSubsonicUrl: 'http://127.0.0.1:4533',
                    playlistCount: 3,
                    serverVersion: '0.60.0',
                    status: 'ok',
                }),
                status: 'completed',
                targetDisplayName: 'Navidrome',
                targetRef: 'target-navidrome-1',
                updatedAt: null,
            };
        });

        const result = await invokeAndPollIntegrationCall<{
            openSubsonicUrl: string;
            playlistCount: number;
            serverVersion: string;
        }>(
            {
                getCall,
                invoke,
                listCatalog: vi.fn(async () => []),
            },
            {
                input: {},
                operation: 'library.server_info',
                pollIntervalMs: 5,
                targetRef: 'target-navidrome-1',
            },
        );

        expect(invoke).toHaveBeenCalledTimes(1);
        expect(getCall).toHaveBeenCalledTimes(2);
        expect(result.data.openSubsonicUrl).toBe('http://127.0.0.1:4533');
        expect(result.data.playlistCount).toBe(3);
    });

    it('discovers local Navidrome via listCatalog and queries server_info + list_playlists', async () => {
        const target: NimiIntegrationTarget = {
            accountLabel: 'local',
            available: true,
            displayName: 'Navidrome - Music Library',
            integrationId: NAVIDROME_LIBRARY_INTEGRATION_ID,
            kind: 'app',
            operations: [],
            permittedOperations: [
                'library.server_info',
                'library.list_playlists',
                'library.search',
                'library.create_playlist',
            ],
            skill: 'Navidrome library',
            targetRef: 'target-nd-1',
        };

        const invoke = vi.fn(async ({ operation }: { operation: string }) => {
            if (operation === 'library.server_info') {
                return {
                    accountLabel: 'local',
                    callId: 'c-info',
                    consumerDisplayName: 'Feishin',
                    createdAt: null,
                    errorCode: '',
                    operation,
                    resultJson: JSON.stringify({
                        authenticated: true,
                        musicFolder: 'C:/Music',
                        openSubsonicUrl: 'http://127.0.0.1:4533',
                        openSubsonicVersion: '1.16.1',
                        playlistCount: 1,
                        port: 4533,
                        scannedAlbumCount: 1,
                        scannedArtistCount: 1,
                        scannedSongCount: 2,
                        scanning: false,
                        serverVersion: '0.60.0',
                        status: 'ok',
                    }),
                    status: 'completed',
                    targetDisplayName: 'Navidrome',
                    targetRef: 'target-nd-1',
                    updatedAt: null,
                } satisfies NimiIntegrationCall;
            }

            return {
                accountLabel: 'local',
                callId: 'c-pl',
                consumerDisplayName: 'Feishin',
                createdAt: null,
                errorCode: '',
                operation,
                resultJson: '',
                status: 'accepted',
                targetDisplayName: 'Navidrome',
                targetRef: 'target-nd-1',
                updatedAt: null,
            } satisfies NimiIntegrationCall;
        });

        const getCall = vi.fn(async (): Promise<NimiIntegrationCall> => ({
            accountLabel: 'local',
            callId: 'c-pl',
            consumerDisplayName: 'Feishin',
            createdAt: null,
            errorCode: '',
            operation: 'library.list_playlists',
            resultJson: JSON.stringify({
                playlists: [
                    {
                        duration: 180,
                        id: 'pl-1',
                        name: 'Midnight Sessions',
                        public: false,
                        songCount: 2,
                    },
                    {
                        duration: 240,
                        id: 'pl-2',
                        name: 'Morning Focus',
                        public: false,
                        songCount: 3,
                    },
                ],
            }),
            status: 'completed',
            targetDisplayName: 'Navidrome',
            targetRef: 'target-nd-1',
            updatedAt: null,
        }));

        const scope = createIntegrationScope({
            getCall,
            invoke,
            listCatalog: vi.fn(async () => [target]),
        });

        const requireRuntime = vi.fn(async (): Promise<NimiRequireRuntimeResult> => ({
            ok: true,
            scope,
        }));
        setNimiRuntimeBridgeOverrides({ requireRuntime });

        const checkRes = await checkLocalNavidromeViaNimi({ pollIntervalMs: 5 });
        expect(requireRuntime).toHaveBeenCalledWith({
            action: 'partners',
            feature: 'Navidrome Integration',
        });
        expect(checkRes.status).toBe('ready');
        if (checkRes.status === 'ready') {
            expect(checkRes.serverInfo.openSubsonicUrl).toBe('http://127.0.0.1:4533');
            expect(checkRes.serverInfo.serverVersion).toBe('0.60.0');
            expect(checkRes.serverInfo.playlistCount).toBe(2);
            expect(checkRes.playlists).toHaveLength(2);
        }
    });

    it('matches curated tracks via library.search and saves playlist via library.create_playlist with getCall polling', async () => {
        const curatedText = [
            '# Nocturnal Loopback Mix',
            '1. Nimi Quartet - Midnight Echo - Warm late-night synth pulse',
            '2. Nimi Quartet - Dawn Signal - Crisp morning horizon',
        ].join('\n');

        expect(extractCandidateTrackQueriesFromCuration(curatedText)).toEqual([
            'Midnight Echo',
            'Dawn Signal',
        ]);

        const target: NimiIntegrationTarget = {
            accountLabel: 'local',
            available: true,
            displayName: 'Navidrome',
            integrationId: NAVIDROME_LIBRARY_INTEGRATION_ID,
            kind: 'app',
            operations: [],
            permittedOperations: ['library.search', 'library.create_playlist'],
            skill: 'Navidrome library',
            targetRef: 'target-nd-1',
        };

        const invoke = vi.fn(
            async ({
                inputJson,
                operation,
            }: {
                inputJson: string;
                operation: string;
            }): Promise<NimiIntegrationCall> => {
                const parsed = JSON.parse(inputJson) as {
                    name?: string;
                    query?: string;
                    songIds?: string[];
                };
                if (operation === 'library.search') {
                    const id = parsed.query === 'Midnight Echo' ? 'song-midnight' : 'song-dawn';
                    return {
                        accountLabel: 'local',
                        callId: `search-${id}`,
                        consumerDisplayName: 'Feishin',
                        createdAt: null,
                        errorCode: '',
                        operation,
                        resultJson: JSON.stringify({
                            query: parsed.query,
                            songs: [
                                {
                                    album: 'Loopback Sessions',
                                    artist: 'Nimi Quartet',
                                    duration: 12,
                                    id,
                                    title: parsed.query,
                                },
                            ],
                        }),
                        status: 'completed',
                        targetDisplayName: 'Navidrome',
                        targetRef: 'target-nd-1',
                        updatedAt: null,
                    };
                }

                return {
                    accountLabel: 'local',
                    callId: 'create-pl-call',
                    consumerDisplayName: 'Feishin',
                    createdAt: null,
                    errorCode: '',
                    operation,
                    resultJson: '',
                    status: 'accepted',
                    targetDisplayName: 'Navidrome',
                    targetRef: 'target-nd-1',
                    updatedAt: null,
                };
            },
        );

        const getCall = vi.fn(async (): Promise<NimiIntegrationCall> => ({
            accountLabel: 'local',
            callId: 'create-pl-call',
            consumerDisplayName: 'Feishin',
            createdAt: null,
            errorCode: '',
            operation: 'library.create_playlist',
            resultJson: JSON.stringify({
                ok: true,
                playlist: {
                    duration: 24,
                    id: 'pl-created-1',
                    name: 'Nocturnal Loopback Mix',
                    public: false,
                    songCount: 2,
                },
            }),
            status: 'completed',
            targetDisplayName: 'Navidrome',
            targetRef: 'target-nd-1',
            updatedAt: null,
        }));

        const scope = createIntegrationScope({
            getCall,
            invoke,
            listCatalog: vi.fn(async () => [target]),
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async (): Promise<NimiRequireRuntimeResult> => ({
                ok: true,
                scope,
            })),
        });

        const searchRes = await searchLocalNavidromeViaNimi('Midnight Echo', { pollIntervalMs: 5 });
        expect(searchRes.status).toBe('completed');
        if (searchRes.status === 'completed') {
            expect(searchRes.songs[0]?.id).toBe('song-midnight');
            expect(searchRes.targetRef).toBe('target-nd-1');
        }

        const createRes = await savePlaylistToNavidromeViaNimi(
            {
                curatedOutput: curatedText,
                name: 'Nocturnal Loopback Mix',
            },
            {
                pollIntervalMs: 5,
                preferredTargetRef: searchRes.status === 'completed' ? searchRes.targetRef : null,
            },
        );
        expect(createRes.status).toBe('created');
        if (createRes.status === 'created') {
            expect(createRes.playlist.name).toBe('Nocturnal Loopback Mix');
            expect(createRes.matchedSongCount).toBe(2);
            expect(createRes.targetRef).toBe('target-nd-1');
        }
        expect(getCall).toHaveBeenCalledWith({ callId: 'create-pl-call' });

        // Connection-required path returns cleanly without throwing
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async (): Promise<NimiRequireRuntimeResult> => ({
                ok: false,
                prompted: true,
                reason: 'disconnected',
                reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
            })),
        });
        const blocked = await checkLocalNavidromeViaNimi();
        expect(blocked.status).toBe('connection-required');
    });

    it('fails closed when a locked preferredTargetRef disappears, becomes unavailable, or loses permission instead of falling back', async () => {
        const targetA: NimiIntegrationTarget = {
            accountLabel: 'local',
            available: true,
            displayName: 'Navidrome A',
            integrationId: NAVIDROME_LIBRARY_INTEGRATION_ID,
            kind: 'app',
            operations: [],
            permittedOperations: ['library.search', 'library.create_playlist'],
            skill: 'Navidrome library',
            targetRef: 'target-nd-a',
        };
        const targetB: NimiIntegrationTarget = {
            accountLabel: 'local',
            available: true,
            displayName: 'Navidrome B',
            integrationId: NAVIDROME_LIBRARY_INTEGRATION_ID,
            kind: 'app',
            operations: [],
            permittedOperations: ['library.search', 'library.create_playlist'],
            skill: 'Navidrome library',
            targetRef: 'target-nd-b',
        };

        expect(findNavidromeIntegrationTarget([targetB, targetA], 'target-nd-a')?.targetRef).toBe(
            'target-nd-a',
        );
        expect(findNavidromeIntegrationTarget([targetB], 'target-nd-a')).toBeNull();
        expect(
            findNavidromeIntegrationTarget(
                [{ ...targetA, available: false }, targetB],
                'target-nd-a',
            ),
        ).toBeNull();

        let catalog: readonly NimiIntegrationTarget[] = [targetA, targetB];
        const invoke = vi.fn(
            async ({ operation, targetRef }: { operation: string; targetRef: string }) =>
                ({
                    accountLabel: 'local',
                    callId: 'call-search-a',
                    consumerDisplayName: 'Feishin',
                    createdAt: null,
                    errorCode: '',
                    operation,
                    resultJson: JSON.stringify({
                        query: 'echo',
                        songs: [
                            {
                                album: 'Album A',
                                artist: 'Artist A',
                                duration: 180,
                                id: 'song-a-1',
                                title: 'Echo A',
                            },
                        ],
                    }),
                    status: 'completed',
                    targetDisplayName: 'Navidrome A',
                    targetRef,
                    updatedAt: null,
                }) satisfies NimiIntegrationCall,
        );

        const scope = createIntegrationScope({
            invoke,
            listCatalog: vi.fn(async () => catalog),
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async (): Promise<NimiRequireRuntimeResult> => ({
                ok: true,
                scope,
            })),
        });

        // 1. Search locks onto target-nd-a
        const searchRes = await searchLocalNavidromeViaNimi('echo', { pollIntervalMs: 5 });
        expect(searchRes.status).toBe('completed');
        if (searchRes.status !== 'completed') {
            return;
        }
        expect(searchRes.targetRef).toBe('target-nd-a');

        // 2. Original target disappears while target-nd-b remains available -> MUST fail closed
        catalog = [targetB];
        const missingTargetSave = await savePlaylistToNavidromeViaNimi(
            {
                name: 'Bound Playlist',
                songIds: ['song-a-1'],
            },
            {
                pollIntervalMs: 5,
                preferredTargetRef: searchRes.targetRef,
            },
        );
        expect(missingTargetSave.status).toBe('unavailable');
        expect(invoke).toHaveBeenCalledTimes(1);

        // 3. Original target returns but without create_playlist permission -> MUST fail closed
        catalog = [{ ...targetA, permittedOperations: ['library.search'] }, targetB];
        const unpermittedSave = await savePlaylistToNavidromeViaNimi(
            {
                name: 'Bound Playlist',
                songIds: ['song-a-1'],
            },
            {
                pollIntervalMs: 5,
                preferredTargetRef: searchRes.targetRef,
            },
        );
        expect(unpermittedSave.status).toBe('unavailable');
        expect(invoke).toHaveBeenCalledTimes(1);

        // 4. Original target has all permissions revoked (empty permittedOperations) -> MUST fail closed
        catalog = [{ ...targetA, permittedOperations: [] }, targetB];
        const emptyPermsSave = await savePlaylistToNavidromeViaNimi(
            {
                name: 'Bound Playlist',
                songIds: ['song-a-1'],
            },
            {
                pollIntervalMs: 5,
                preferredTargetRef: searchRes.targetRef,
            },
        );
        expect(emptyPermsSave.status).toBe('unavailable');
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('aborts in-flight Navidrome search and playlist save when Nimi session is revoked or switched', async () => {
        const target: NimiIntegrationTarget = {
            accountLabel: 'local',
            available: true,
            displayName: 'Navidrome',
            integrationId: NAVIDROME_LIBRARY_INTEGRATION_ID,
            kind: 'app',
            operations: [],
            permittedOperations: ['library.search', 'library.create_playlist'],
            skill: 'Navidrome library',
            targetRef: 'target-nd-1',
        };

        let resolveCatalog!: (rows: readonly NimiIntegrationTarget[]) => void;
        const invoke = vi.fn();
        const scope = createIntegrationScope({
            invoke,
            listCatalog: vi.fn(
                () =>
                    new Promise<readonly NimiIntegrationTarget[]>((resolve) => {
                        resolveCatalog = resolve;
                    }),
            ),
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async (): Promise<NimiRequireRuntimeResult> => ({
                ok: true,
                scope,
            })),
        });

        const savePromise = savePlaylistToNavidromeViaNimi({
            name: 'Account A Mix',
            songIds: ['song-1'],
        });
        await vi.waitFor(() => expect(scope.client.integration.listCatalog).toHaveBeenCalledTimes(1));

        // Account switch / revocation aborts all active requests before listCatalog finishes.
        abortAllActiveAiRequests('Nimi account switched');
        resolveCatalog([target]);

        const saveResult = await savePromise;
        expect(saveResult.status).toBe('error');
        expect(invoke).not.toHaveBeenCalled();

        // Also verify in-flight search aborts during polling without leaking results.
        let resolveSearchCatalog!: (rows: readonly NimiIntegrationTarget[]) => void;
        const searchScope = createIntegrationScope({
            invoke,
            listCatalog: vi.fn(
                () =>
                    new Promise<readonly NimiIntegrationTarget[]>((resolve) => {
                        resolveSearchCatalog = resolve;
                    }),
            ),
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async (): Promise<NimiRequireRuntimeResult> => ({
                ok: true,
                scope: searchScope,
            })),
        });

        const searchPromise = searchLocalNavidromeViaNimi('midnight');
        await vi.waitFor(() =>
            expect(searchScope.client.integration.listCatalog).toHaveBeenCalledTimes(1),
        );
        abortAllActiveAiRequests('Nimi authorization revoked');
        resolveSearchCatalog([target]);

        const searchResult = await searchPromise;
        expect(searchResult.status).toBe('error');
        expect(invoke).not.toHaveBeenCalled();
    });
});
