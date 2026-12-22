import type { NimiRequireRuntimeReason } from '@nimiplatform/app-shell';
import type { JsonValue } from '@nimiplatform/sdk/types';

import { isNimiStorageNotFoundError } from '@nimiplatform/sdk/app';

import {
    guardNimiRuntime,
    isConnectionRequired,
    registerActiveAiAbortController,
} from './runtime-bridge';

export const STUDIO_STORAGE_PATH = 'feishin/v1/studio.json';
export const LOCAL_STUDIO_STORAGE_KEY = 'feishin.nimi.studio.v1';

// Keep serialized runtime JSON well under Nimi Runtime's 256 KiB single-doc limit.
const MAX_STORED_CURATIONS = 40;
const MAX_INLINE_COVER_ART_BYTES = 16 * 1024;

export interface FeishinStudioDocument {
    readonly curations: StudioCurationItem[];
    readonly schemaVersion: 1;
    readonly serverBookmarks: StudioServerBookmark[];
    readonly updatedAt: string;
}

export type LoadStudioFromRuntimeResult =
    | {
          readonly document: FeishinStudioDocument;
          readonly status: 'loaded';
      }
    | {
          readonly document: null;
          readonly status: 'not-found';
      }
    | {
          readonly message: string;
          readonly status: 'error';
      }
    | {
          readonly reason: NimiRequireRuntimeReason;
          readonly status: 'connection-required';
      };

export type SaveStudioToRuntimeResult =
    | {
          readonly message: string;
          readonly status: 'error';
      }
    | {
          readonly reason: NimiRequireRuntimeReason;
          readonly status: 'connection-required';
      }
    | {
          readonly savedAt: string;
          readonly sizeBytes: number;
          readonly status: 'saved';
      };

export interface StudioCurationItem {
    readonly content: string;
    readonly coverArtDataUrl?: string;
    readonly createdAt: string;
    readonly id: string;
    readonly mode: 'liner-notes' | 'playlist';
    readonly prompt: string;
    readonly title: string;
}

/**
 * Non-secret server bookmark safe to store in Runtime JSON.
 * Never includes passwords, tokens, usernames, or session credentials.
 */
export interface StudioServerBookmark {
    readonly id: string;
    readonly name: string;
    readonly type: string;
    readonly url: string;
}

export function extractTitleFromCuratorOutput(output: string, fallbackPrompt: string): string {
    const firstHeading = output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.startsWith('#'));
    if (firstHeading) {
        const cleaned = firstHeading.replace(/^#+\s*/u, '').trim();
        if (cleaned) {
            return cleaned.slice(0, 96);
        }
    }
    const cleanedPrompt = fallbackPrompt.trim().replace(/\s+/gu, ' ');
    return cleanedPrompt ? cleanedPrompt.slice(0, 72) : 'Untitled Curation';
}

/**
 * Matches Nimi Runtime's live `BridgeError` (`{ name: 'BridgeError', code: 'not-found', message: 'not-found' }`)
 * as well as standard 404 / ENOENT shapes.
 */
export function isNotFoundError(error: unknown): boolean {
    if (isNimiStorageNotFoundError(error)) {
        return true;
    }
    if (!error || typeof error !== 'object') {
        return false;
    }
    const record = error as {
        code?: unknown;
        message?: unknown;
        reasonCode?: unknown;
        status?: unknown;
        statusCode?: unknown;
    };
    if (record.status === 404 || record.statusCode === 404) {
        return true;
    }
    const combined =
        `${String(record.code ?? '')} ${String(record.reasonCode ?? '')} ${String(record.message ?? '')}`.toLowerCase();
    return (
        combined.includes('not-found') ||
        combined.includes('not_found') ||
        combined.includes('not found') ||
        combined.includes('enoent')
    );
}

export function loadLocalStudioCurations(): StudioCurationItem[] {
    if (typeof localStorage === 'undefined') {
        return [];
    }
    try {
        const raw = localStorage.getItem(LOCAL_STUDIO_STORAGE_KEY);
        if (!raw) return [];
        const parsed = parseStudioDocument(JSON.parse(raw));
        return parsed?.curations ?? [];
    } catch {
        return [];
    }
}

export async function loadStudioFromRuntime(): Promise<LoadStudioFromRuntimeResult> {
    const guard = await guardNimiRuntime({
        action: 'storage',
        feature: 'Music Studio Storage',
    });

    if (!guard.ok) {
        if (isConnectionRequired(guard)) {
            return {
                reason: guard.reason,
                status: 'connection-required',
            };
        }
        return {
            message: `Runtime storage unavailable (${guard.reason}).`,
            status: 'error',
        };
    }

    const { scope } = guard;
    if (scope.signal.aborted) {
        return {
            message: 'Nimi session ended before loading studio data.',
            status: 'error',
        };
    }

    const controller = new AbortController();
    const unregister = registerActiveAiAbortController(controller);
    const onScopeAbort = () => controller.abort('scope_aborted');
    scope.signal.addEventListener('abort', onScopeAbort, { once: true });

    try {
        const result = await scope.client.storage.readJson(STUDIO_STORAGE_PATH);
        if (controller.signal.aborted || scope.signal.aborted) {
            return {
                message: 'Nimi session ended before loading studio data.',
                status: 'error',
            };
        }
        const parsed = parseStudioDocument(result.value);
        if (!parsed) {
            return {
                document: null,
                status: 'not-found',
            };
        }
        return {
            document: parsed,
            status: 'loaded',
        };
    } catch (error) {
        if (controller.signal.aborted || scope.signal.aborted) {
            return {
                message: 'Nimi session ended before loading studio data.',
                status: 'error',
            };
        }
        if (isNotFoundError(error)) {
            return {
                document: null,
                status: 'not-found',
            };
        }
        return {
            message: error instanceof Error ? error.message : String(error),
            status: 'error',
        };
    } finally {
        scope.signal.removeEventListener('abort', onScopeAbort);
        unregister();
    }
}

export function mergeStudioCurations(
    local: readonly StudioCurationItem[],
    remote: readonly StudioCurationItem[],
): StudioCurationItem[] {
    const byId = new Map<string, StudioCurationItem>();
    for (const item of remote) {
        byId.set(item.id, item);
    }
    for (const item of local) {
        const existing = byId.get(item.id);
        if (!existing) {
            byId.set(item.id, item);
        } else {
            // Preserve local cover art preview if remote stripped large data URL.
            byId.set(item.id, {
                ...existing,
                ...item,
                ...(item.coverArtDataUrl
                    ? { coverArtDataUrl: item.coverArtDataUrl }
                    : existing.coverArtDataUrl
                      ? { coverArtDataUrl: existing.coverArtDataUrl }
                      : {}),
            });
        }
    }
    return [...byId.values()]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, MAX_STORED_CURATIONS);
}

export function normalizeStudioPayloadForJson(doc: FeishinStudioDocument): JsonValue {
    const trimmed: FeishinStudioDocument = {
        curations: doc.curations.slice(0, MAX_STORED_CURATIONS).map((item) => {
            const includeCover =
                typeof item.coverArtDataUrl === 'string' &&
                item.coverArtDataUrl.length <= MAX_INLINE_COVER_ART_BYTES;
            return {
                content: item.content,
                ...(includeCover ? { coverArtDataUrl: item.coverArtDataUrl } : {}),
                createdAt: item.createdAt,
                id: item.id,
                mode: item.mode,
                prompt: item.prompt,
                title: item.title,
            };
        }),
        schemaVersion: 1,
        serverBookmarks: sanitizeServerBookmarks(doc.serverBookmarks),
        updatedAt: doc.updatedAt,
    };

    // Strict JSON normalization strips undefined values and non-JSON prototypes.
    return JSON.parse(JSON.stringify(trimmed)) as JsonValue;
}

export function parseStudioDocument(raw: unknown): FeishinStudioDocument | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const record = raw as {
        curations?: unknown;
        serverBookmarks?: unknown;
        updatedAt?: unknown;
    };
    const rawCurations = Array.isArray(record.curations) ? record.curations : [];
    const curations: StudioCurationItem[] = [];
    for (const entry of rawCurations) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as Record<string, unknown>;
        if (
            typeof item.id !== 'string' ||
            typeof item.title !== 'string' ||
            typeof item.content !== 'string'
        ) {
            continue;
        }
        curations.push({
            content: item.content,
            ...(typeof item.coverArtDataUrl === 'string'
                ? { coverArtDataUrl: item.coverArtDataUrl }
                : {}),
            createdAt:
                typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
            id: item.id,
            mode: item.mode === 'liner-notes' ? 'liner-notes' : 'playlist',
            prompt: typeof item.prompt === 'string' ? item.prompt : '',
            title: item.title,
        });
    }

    const serverBookmarks = Array.isArray(record.serverBookmarks)
        ? sanitizeServerBookmarks(record.serverBookmarks)
        : [];

    return {
        curations: curations.slice(0, MAX_STORED_CURATIONS),
        schemaVersion: 1,
        serverBookmarks,
        updatedAt:
            typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString(),
    };
}

/**
 * Strips all secret fields from Feishin server entries, retaining only non-secret
 * connection bookmarks (`id`, `name`, `type`, `url`).
 */
export function sanitizeServerBookmarks(
    servers: ReadonlyArray<{
        readonly id?: unknown;
        readonly name?: unknown;
        readonly type?: unknown;
        readonly url?: unknown;
    }>,
): StudioServerBookmark[] {
    const bookmarks: StudioServerBookmark[] = [];
    for (const server of servers) {
        if (
            typeof server.id === 'string' &&
            server.id.trim() &&
            typeof server.name === 'string' &&
            server.name.trim() &&
            typeof server.type === 'string' &&
            server.type.trim() &&
            typeof server.url === 'string' &&
            server.url.trim()
        ) {
            bookmarks.push({
                id: server.id.trim(),
                name: server.name.trim(),
                type: server.type.trim(),
                url: server.url.trim(),
            });
        }
    }
    return bookmarks;
}

export function saveLocalStudioCurations(curations: readonly StudioCurationItem[]): void {
    if (typeof localStorage === 'undefined') {
        return;
    }
    try {
        const doc: FeishinStudioDocument = {
            curations: [...curations].slice(0, MAX_STORED_CURATIONS),
            schemaVersion: 1,
            serverBookmarks: [],
            updatedAt: new Date().toISOString(),
        };
        localStorage.setItem(LOCAL_STUDIO_STORAGE_KEY, JSON.stringify(doc));
    } catch {
        // Ignore quota errors on local preview persistence.
    }
}

export async function saveStudioToRuntime(
    curations: readonly StudioCurationItem[],
    serverBookmarks: readonly StudioServerBookmark[],
): Promise<SaveStudioToRuntimeResult> {
    const guard = await guardNimiRuntime({
        action: 'storage',
        feature: 'Music Studio Storage',
    });

    if (!guard.ok) {
        if (isConnectionRequired(guard)) {
            return {
                reason: guard.reason,
                status: 'connection-required',
            };
        }
        return {
            message: `Runtime storage unavailable (${guard.reason}).`,
            status: 'error',
        };
    }

    const { scope } = guard;
    if (scope.signal.aborted) {
        return {
            message: 'Nimi session ended before saving studio data.',
            status: 'error',
        };
    }

    const controller = new AbortController();
    const unregister = registerActiveAiAbortController(controller);
    const onScopeAbort = () => controller.abort('scope_aborted');
    scope.signal.addEventListener('abort', onScopeAbort, { once: true });

    const updatedAt = new Date().toISOString();
    const payload = normalizeStudioPayloadForJson({
        curations: [...curations],
        schemaVersion: 1,
        serverBookmarks: [...serverBookmarks],
        updatedAt,
    });

    try {
        const result = await scope.client.storage.writeJson(STUDIO_STORAGE_PATH, payload);
        if (controller.signal.aborted || scope.signal.aborted) {
            return {
                message: 'Nimi session ended before saving studio data.',
                status: 'error',
            };
        }
        return {
            savedAt: updatedAt,
            sizeBytes: result.sizeBytes,
            status: 'saved',
        };
    } catch (error) {
        return {
            message: error instanceof Error ? error.message : String(error),
            status: 'error',
        };
    } finally {
        scope.signal.removeEventListener('abort', onScopeAbort);
        unregister();
    }
}
