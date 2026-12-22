import type {
    NimiAppRuntimeClient,
    NimiIntegrationCall,
    NimiIntegrationTarget,
} from '@nimiplatform/sdk/app';

import {
    guardNimiRuntime,
    isConnectionRequired,
    registerActiveAiAbortController,
} from './runtime-bridge';

export const NAVIDROME_LIBRARY_INTEGRATION_ID = 'io.github.nimiplatform.navidrome.library.v1';

export type CheckLocalNavidromeResult =
    | {
          readonly displayName: string;
          readonly permittedOperations: readonly string[];
          readonly playlistAuthRequired: boolean;
          readonly playlists: readonly NavidromeIntegrationPlaylistItem[];
          readonly serverInfo: NavidromeIntegrationServerInfo;
          readonly status: 'ready';
          readonly targetRef: string;
      }
    | {
          readonly message: string;
          readonly status: 'error' | 'unavailable';
      }
    | {
          readonly status: 'connection-required';
      };

export type IntegrationConsumerClient = Pick<
    NimiAppRuntimeClient['integration'],
    'getCall' | 'invoke' | 'listCatalog'
>;

export interface NavidromeIntegrationCreatePlaylistResult {
    readonly ok: boolean;
    readonly playlist: NavidromeIntegrationPlaylistItem;
}

export interface NavidromeIntegrationPlaylistItem {
    readonly duration: number;
    readonly id: string;
    readonly name: string;
    readonly public: boolean;
    readonly songCount: number;
}

export interface NavidromeIntegrationSearchResult {
    readonly query: string;
    readonly songs: readonly NavidromeIntegrationSongItem[];
}

export interface NavidromeIntegrationServerInfo {
    readonly authenticated: boolean;
    readonly musicFolder: string;
    readonly openSubsonicUrl: string;
    readonly openSubsonicVersion: string;
    readonly playlistCount: number;
    readonly port: number;
    readonly scannedAlbumCount: number;
    readonly scannedArtistCount: number;
    readonly scannedSongCount: number;
    readonly scanning: boolean;
    readonly serverVersion: string;
    readonly status: string;
}

export interface NavidromeIntegrationSongItem {
    readonly album: string;
    readonly artist: string;
    readonly duration: number;
    readonly genre?: string;
    readonly id: string;
    readonly title: string;
    readonly year?: number;
}

export interface PollIntegrationCallOptions {
    readonly input: Record<string, unknown>;
    readonly operation: string;
    readonly pollIntervalMs?: number;
    readonly signal?: AbortSignal;
    readonly targetRef: string;
    readonly timeoutMs?: number;
}

export type SaveNavidromePlaylistViaNimiResult =
    | {
          readonly matchedSongCount: number;
          readonly playlist: NavidromeIntegrationPlaylistItem;
          readonly status: 'created';
          readonly targetRef: string;
      }
    | {
          readonly message: string;
          readonly status: 'error' | 'unavailable';
      }
    | {
          readonly status: 'connection-required';
      };

export type SearchLocalNavidromeResult =
    | {
          readonly message: string;
          readonly status: 'error' | 'unavailable';
      }
    | {
          readonly songs: readonly NavidromeIntegrationSongItem[];
          readonly status: 'completed';
          readonly targetRef: string;
      }
    | {
          readonly status: 'connection-required';
      };

export async function checkLocalNavidromeViaNimi(options?: {
    readonly pollIntervalMs?: number;
    readonly preferredTargetRef?: null | string;
    readonly signal?: AbortSignal;
}): Promise<CheckLocalNavidromeResult> {
    const runtimeResult = await guardNimiRuntime({
        action: 'partners',
        feature: 'Navidrome Integration',
    });

    if (isConnectionRequired(runtimeResult)) {
        return { status: 'connection-required' };
    }
    if (!runtimeResult.ok) {
        return {
            message: 'Nimi Runtime is currently unavailable.',
            status: 'error',
        };
    }

    const { scope } = runtimeResult;
    const controller = new AbortController();
    const unregister = registerActiveAiAbortController(controller);
    const onScopeAbort = () => controller.abort('scope_aborted');
    const onCallerAbort = () => controller.abort('caller_aborted');
    scope.signal.addEventListener('abort', onScopeAbort, { once: true });
    options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }
        const catalog = await scope.client.integration.listCatalog();
        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }
        const preferredTargetRef = options?.preferredTargetRef?.trim() || null;
        const target = findNavidromeIntegrationTarget(catalog, preferredTargetRef);
        if (!target || !target.available) {
            return {
                message: preferredTargetRef
                    ? 'The previously selected local Navidrome instance is no longer available. Re-check Navidrome in Nimi Home -> Integrations.'
                    : 'Local Navidrome (io.github.nimiplatform.navidrome.library.v1) is not available. Ensure Navidrome is running, connected to Nimi, and permitted for Feishin in Nimi Home -> Integrations.',
                status: 'unavailable',
            };
        }

        if (!target.permittedOperations.includes('library.server_info')) {
            return {
                message:
                    'Grant "library.server_info" permission to Feishin for Navidrome in Nimi Home -> Integrations.',
                status: 'unavailable',
            };
        }

        const infoCall = await invokeAndPollIntegrationCall<NavidromeIntegrationServerInfo>(
            scope.client.integration,
            {
                input: {},
                operation: 'library.server_info',
                pollIntervalMs: options?.pollIntervalMs,
                signal: controller.signal,
                targetRef: target.targetRef,
            },
        );

        let playlists: readonly NavidromeIntegrationPlaylistItem[] = [];
        let playlistAuthRequired = false;

        const canListPlaylists = target.permittedOperations.includes('library.list_playlists');

        if (canListPlaylists) {
            try {
                const playlistsCall = await invokeAndPollIntegrationCall<{
                    readonly playlists?: readonly NavidromeIntegrationPlaylistItem[];
                }>(scope.client.integration, {
                    input: {},
                    operation: 'library.list_playlists',
                    pollIntervalMs: options?.pollIntervalMs,
                    signal: controller.signal,
                    targetRef: target.targetRef,
                });
                playlists = Array.isArray(playlistsCall.data?.playlists)
                    ? playlistsCall.data.playlists
                    : [];
            } catch (error) {
                const code = (error as { errorCode?: string })?.errorCode;
                if (code === 'NAVIDROME_AUTH_REQUIRED') {
                    playlistAuthRequired = true;
                }
            }
        }

        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }

        const effectivePlaylistCount =
            playlists.length > 0 ? playlists.length : (infoCall.data.playlistCount ?? 0);

        return {
            displayName: target.displayName || 'Navidrome',
            permittedOperations: target.permittedOperations,
            playlistAuthRequired,
            playlists,
            serverInfo: {
                ...infoCall.data,
                playlistCount: effectivePlaylistCount,
            },
            status: 'ready',
            targetRef: target.targetRef,
        };
    } catch (error) {
        return {
            message:
                error instanceof Error
                    ? error.message
                    : 'Failed to inspect local Navidrome via Nimi Integration.',
            status: 'error',
        };
    } finally {
        scope.signal.removeEventListener('abort', onScopeAbort);
        options?.signal?.removeEventListener('abort', onCallerAbort);
        unregister();
    }
}

export function extractCandidateTrackQueriesFromCuration(curatedOutput: string): string[] {
    if (!curatedOutput.trim()) {
        return [];
    }
    const queries: string[] = [];
    const seen = new Set<string>();

    for (const rawLine of curatedOutput.split(/\r?\n/u)) {
        const trimmed = rawLine.trim();
        const numberedMatch = trimmed.match(/^(?:\d+[.)]|[-*])\s+(.+)$/u);
        if (!numberedMatch) {
            continue;
        }
        let candidate = (numberedMatch[1] ?? '')
            .replace(/\*\*([^*]+)\*\*/gu, '$1')
            .replace(/`([^`]+)`/gu, '$1')
            .replace(/\([^)]*\)\s*$/u, '')
            .trim();

        // Split "Artist - Track Title - Rationale" into the song title or first two parts.
        const dashParts = candidate
            .split(/\s+-\s+/u)
            .map((part) => part.replace(/^["']|["']$/gu, '').trim())
            .filter(Boolean);
        if (dashParts.length >= 2) {
            candidate = dashParts[1] ?? dashParts[0] ?? candidate;
        } else {
            const quoted = candidate.match(/"([^"]{2,80})"/u);
            if (quoted?.[1]) {
                candidate = quoted[1].trim();
            }
        }

        const clean = candidate.slice(0, 80).trim();
        const lower = clean.toLowerCase();
        if (clean.length >= 2 && !seen.has(lower)) {
            seen.add(lower);
            queries.push(clean);
        }
        if (queries.length >= 12) {
            break;
        }
    }

    return queries;
}

export function findNavidromeIntegrationTarget(
    catalog: readonly NimiIntegrationTarget[],
    preferredTargetRef?: null | string,
): NimiIntegrationTarget | null {
    const matches = catalog.filter(
        (target) => target.integrationId === NAVIDROME_LIBRARY_INTEGRATION_ID,
    );
    if (matches.length === 0) {
        return null;
    }
    const normalizedPreferred = preferredTargetRef?.trim();
    if (normalizedPreferred) {
        const exact = matches.find((target) => target.targetRef === normalizedPreferred);
        return exact?.available ? exact : null;
    }
    return matches.find((target) => target.available) ?? matches[0] ?? null;
}

export function formatNavidromeIntegrationError(errorCode: string, operation: string): string {
    switch (errorCode) {
        case 'NAVIDROME_AUTH_REQUIRED':
            return 'Sign in to your local Navidrome window first so authenticated library operations can run.';
        case 'NAVIDROME_HOST_UNAVAILABLE':
        case 'NAVIDROME_UNAVAILABLE':
            return 'Local Navidrome server is currently unavailable.';
        case 'NAVIDROME_INVALID_INPUT':
            return `Invalid input sent to Navidrome operation "${operation}".`;
        case 'NAVIDROME_UNSUPPORTED_OPERATION':
            return `Navidrome does not support operation "${operation}".`;
        default:
            return errorCode
                ? `Navidrome integration failed (${errorCode}).`
                : `Navidrome integration call "${operation}" failed.`;
    }
}

export async function invokeAndPollIntegrationCall<T>(
    integration: IntegrationConsumerClient,
    options: PollIntegrationCallOptions,
): Promise<{ readonly call: NimiIntegrationCall; readonly data: T }> {
    const pollIntervalMs = options.pollIntervalMs ?? 200;
    const timeoutMs = options.timeoutMs ?? 20_000;
    const deadline = Date.now() + timeoutMs;

    let call = await integration.invoke({
        inputJson: JSON.stringify(options.input),
        operation: options.operation,
        targetRef: options.targetRef,
    });

    while (call.status === 'accepted') {
        if (options.signal?.aborted) {
            throw new Error('Integration call aborted.');
        }
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for "${options.operation}" to complete.`);
        }
        await waitWithSignal(pollIntervalMs, options.signal);
        call = await integration.getCall({ callId: call.callId });
    }

    if (call.status !== 'completed') {
        const err = new Error(formatNavidromeIntegrationError(call.errorCode, options.operation));
        (err as Error & { errorCode?: string }).errorCode = call.errorCode;
        throw err;
    }

    const parsed = call.resultJson ? (JSON.parse(call.resultJson) as T) : ({} as T);
    return { call, data: parsed };
}

export async function savePlaylistToNavidromeViaNimi(
    args: {
        readonly curatedOutput?: string;
        readonly name: string;
        readonly songIds?: readonly string[];
    },
    options?: {
        readonly pollIntervalMs?: number;
        readonly preferredTargetRef?: null | string;
        readonly signal?: AbortSignal;
    },
): Promise<SaveNavidromePlaylistViaNimiResult> {
    const trimmedName = args.name.trim().slice(0, 128);
    if (!trimmedName) {
        return { message: 'Enter a playlist name first.', status: 'error' };
    }

    const runtimeResult = await guardNimiRuntime({
        action: 'partners',
        feature: 'Navidrome Integration',
    });

    if (isConnectionRequired(runtimeResult)) {
        return { status: 'connection-required' };
    }
    if (!runtimeResult.ok) {
        return { message: 'Nimi Runtime is currently unavailable.', status: 'error' };
    }

    const { scope } = runtimeResult;
    const controller = new AbortController();
    const unregister = registerActiveAiAbortController(controller);
    const onScopeAbort = () => controller.abort('scope_aborted');
    const onCallerAbort = () => controller.abort('caller_aborted');
    scope.signal.addEventListener('abort', onScopeAbort, { once: true });
    options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }
        const catalog = await scope.client.integration.listCatalog();
        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }
        const preferredTargetRef = options?.preferredTargetRef?.trim() || null;
        const target = findNavidromeIntegrationTarget(catalog, preferredTargetRef);
        if (!target || !target.available) {
            return {
                message: preferredTargetRef
                    ? 'The selected local Navidrome instance is no longer available. Re-check or re-search Navidrome before saving.'
                    : 'Local Navidrome is not available. Ensure Navidrome is running and permitted in Nimi Home -> Integrations.',
                status: 'unavailable',
            };
        }

        if (!target.permittedOperations.includes('library.create_playlist')) {
            return {
                message:
                    'Grant "library.create_playlist" permission to Feishin for Navidrome in Nimi Home -> Integrations.',
                status: 'unavailable',
            };
        }

        const resolvedIds: string[] = [];
        const seenIds = new Set<string>();
        for (const id of args.songIds ?? []) {
            const clean = id.trim();
            if (clean && !seenIds.has(clean)) {
                seenIds.add(clean);
                resolvedIds.push(clean);
            }
        }

        const canSearch = target.permittedOperations.includes('library.search');

        if (resolvedIds.length === 0 && canSearch && args.curatedOutput?.trim()) {
            const candidateQueries = extractCandidateTrackQueriesFromCuration(args.curatedOutput);
            for (const candidate of candidateQueries) {
                if (controller.signal.aborted || scope.signal.aborted) {
                    throw new Error('Integration call aborted.');
                }
                try {
                    const searchRes =
                        await invokeAndPollIntegrationCall<NavidromeIntegrationSearchResult>(
                            scope.client.integration,
                            {
                                input: {
                                    albumCount: 0,
                                    artistCount: 0,
                                    query: candidate,
                                    songCount: 3,
                                },
                                operation: 'library.search',
                                pollIntervalMs: options?.pollIntervalMs,
                                signal: controller.signal,
                                targetRef: target.targetRef,
                            },
                        );
                    const firstMatch = searchRes.data?.songs?.[0];
                    if (firstMatch?.id && !seenIds.has(firstMatch.id)) {
                        seenIds.add(firstMatch.id);
                        resolvedIds.push(firstMatch.id);
                    }
                } catch {
                    if (controller.signal.aborted || scope.signal.aborted) {
                        throw new Error('Integration call aborted.');
                    }
                    // Continue attempting remaining curated track titles.
                }
            }
        }

        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }

        const createdRes =
            await invokeAndPollIntegrationCall<NavidromeIntegrationCreatePlaylistResult>(
                scope.client.integration,
                {
                    input: {
                        name: trimmedName,
                        songIds: resolvedIds,
                    },
                    operation: 'library.create_playlist',
                    pollIntervalMs: options?.pollIntervalMs,
                    signal: controller.signal,
                    targetRef: target.targetRef,
                },
            );

        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }

        return {
            matchedSongCount: resolvedIds.length,
            playlist: createdRes.data.playlist,
            status: 'created',
            targetRef: target.targetRef,
        };
    } catch (error) {
        return {
            message:
                error instanceof Error
                    ? error.message
                    : 'Failed to save playlist to Navidrome via Nimi Integration.',
            status: 'error',
        };
    } finally {
        scope.signal.removeEventListener('abort', onScopeAbort);
        options?.signal?.removeEventListener('abort', onCallerAbort);
        unregister();
    }
}

export async function searchLocalNavidromeViaNimi(
    query: string,
    options?: {
        readonly pollIntervalMs?: number;
        readonly preferredTargetRef?: null | string;
        readonly signal?: AbortSignal;
        readonly songCount?: number;
    },
): Promise<SearchLocalNavidromeResult> {
    const runtimeResult = await guardNimiRuntime({
        action: 'partners',
        feature: 'Navidrome Integration',
    });

    if (isConnectionRequired(runtimeResult)) {
        return { status: 'connection-required' };
    }
    if (!runtimeResult.ok) {
        return { message: 'Nimi Runtime is currently unavailable.', status: 'error' };
    }

    const { scope } = runtimeResult;
    const controller = new AbortController();
    const unregister = registerActiveAiAbortController(controller);
    const onScopeAbort = () => controller.abort('scope_aborted');
    const onCallerAbort = () => controller.abort('caller_aborted');
    scope.signal.addEventListener('abort', onScopeAbort, { once: true });
    options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }
        const catalog = await scope.client.integration.listCatalog();
        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }
        const preferredTargetRef = options?.preferredTargetRef?.trim() || null;
        const target = findNavidromeIntegrationTarget(catalog, preferredTargetRef);
        if (!target || !target.available) {
            return {
                message: preferredTargetRef
                    ? 'The selected local Navidrome instance is no longer available. Re-check Local Navidrome before searching.'
                    : 'Local Navidrome is not available. Ensure Navidrome is running and permitted in Nimi Home -> Integrations.',
                status: 'unavailable',
            };
        }

        if (!target.permittedOperations.includes('library.search')) {
            return {
                message:
                    'Grant "library.search" permission to Feishin for Navidrome in Nimi Home -> Integrations.',
                status: 'unavailable',
            };
        }

        const res = await invokeAndPollIntegrationCall<NavidromeIntegrationSearchResult>(
            scope.client.integration,
            {
                input: {
                    albumCount: 10,
                    artistCount: 10,
                    query: query.trim(),
                    songCount: options?.songCount ?? 30,
                },
                operation: 'library.search',
                pollIntervalMs: options?.pollIntervalMs,
                signal: controller.signal,
                targetRef: target.targetRef,
            },
        );

        if (controller.signal.aborted || scope.signal.aborted) {
            throw new Error('Integration call aborted.');
        }

        return {
            songs: Array.isArray(res.data?.songs) ? res.data.songs : [],
            status: 'completed',
            targetRef: target.targetRef,
        };
    } catch (error) {
        return {
            message:
                error instanceof Error
                    ? error.message
                    : 'Failed to search Navidrome library via Nimi Integration.',
            status: 'error',
        };
    } finally {
        scope.signal.removeEventListener('abort', onScopeAbort);
        options?.signal?.removeEventListener('abort', onCallerAbort);
        unregister();
    }
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('Integration call aborted.'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('Integration call aborted.'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
