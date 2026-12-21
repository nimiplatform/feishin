import {
    type CredentialStorageMode,
    type FeishinCredentialHostBridge,
    getFeishinNimiHostBridge,
} from './music-proxy-client';

import { isFullElectronPreload } from '/@/renderer/utils/host-capabilities';
import { toast } from '/@/shared/components/toast/toast';

export interface CredentialVaultLoadResult {
    readonly credentials: Record<string, SavedServerSecrets>;
    readonly encryptionAvailable: boolean;
    readonly storageMode: CredentialStorageMode;
}

export interface CredentialVaultSaveResult {
    readonly encryptionAvailable: boolean;
    readonly persisted: boolean;
    readonly storageMode: CredentialStorageMode;
}

export interface SavedServerSecrets {
    readonly credential?: string;
    readonly ndCredential?: string;
}

const SESSION_ONLY_NOTICE_TOAST_ID = 'feishin-credential-session-only-notice';

// Session-only in-memory store used strictly when OS-level encryption is unavailable
// (e.g. Web browser or Linux Desktop without an unlocked keyring). Never serialized to disk.
const sessionMemorySecrets = new Map<
    string,
    { credential?: string; ndCredential?: string; password?: string }
>();

let sessionOnlyNoticeShown = false;

export function canSaveServerPassword(): boolean {
    return Boolean(getNativeCredentialBridge() || getUpstreamLocalSettings());
}

export async function clearServerCredentials(serverId: string): Promise<void> {
    if (!serverId) {
        return;
    }
    sessionMemorySecrets.delete(serverId);
    const bridge = getNativeCredentialBridge();
    if (bridge) {
        await bridge.clearServer(serverId).catch(() => undefined);
    }
    const localSettings = getUpstreamLocalSettings();
    if (localSettings) {
        localSettings.passwordRemove(serverId);
    }
}

export async function getServerPassword(serverId: string): Promise<null | string> {
    if (!serverId) {
        return null;
    }
    const bridge = getNativeCredentialBridge();
    if (bridge) {
        try {
            return await bridge.getPassword(serverId);
        } catch {
            return null;
        }
    }
    const localSettings = getUpstreamLocalSettings();
    if (localSettings) {
        return localSettings.passwordGet(serverId);
    }
    return null;
}

export async function loadAllServerCredentials(): Promise<CredentialVaultLoadResult> {
    const bridge = getNativeCredentialBridge();
    if (bridge) {
        try {
            const result = await bridge.loadAll();
            const merged: Record<string, SavedServerSecrets> = { ...result.credentials };
            for (const [serverId, entry] of sessionMemorySecrets.entries()) {
                if (entry.credential || entry.ndCredential) {
                    merged[serverId] = {
                        ...merged[serverId],
                        ...(entry.credential ? { credential: entry.credential } : {}),
                        ...(entry.ndCredential ? { ndCredential: entry.ndCredential } : {}),
                    };
                }
            }
            return {
                credentials: merged,
                encryptionAvailable: result.encryptionAvailable,
                storageMode: result.storageMode,
            };
        } catch {
            // Fall back to session-only memory without ever reading or writing plaintext disk files.
        }
    }

    const credentials: Record<string, SavedServerSecrets> = {};
    for (const [serverId, entry] of sessionMemorySecrets.entries()) {
        if (entry.credential || entry.ndCredential) {
            credentials[serverId] = {
                ...(entry.credential ? { credential: entry.credential } : {}),
                ...(entry.ndCredential ? { ndCredential: entry.ndCredential } : {}),
            };
        }
    }
    return {
        credentials,
        encryptionAvailable: false,
        storageMode: 'session-only',
    };
}

export function notifySessionOnlyCredentialMode(
    reason: 'os-encryption-unavailable' | 'web-browser',
): void {
    if (sessionOnlyNoticeShown) {
        return;
    }
    sessionOnlyNoticeShown = true;
    const message =
        reason === 'os-encryption-unavailable'
            ? 'OS credential encryption is unavailable on this device. Music server sessions are kept in memory for this session only and are never saved as plaintext on disk.'
            : 'Music server credentials are kept in memory for this browser session only and are never saved as plaintext on disk.';
    toast.warn({
        id: SESSION_ONLY_NOTICE_TOAST_ID,
        message,
    });
}

export async function removeServerPassword(serverId: string): Promise<void> {
    if (!serverId) {
        return;
    }
    const existing = sessionMemorySecrets.get(serverId);
    if (existing) {
        delete existing.password;
        if (!existing.credential && !existing.ndCredential) {
            sessionMemorySecrets.delete(serverId);
        }
    }
    const bridge = getNativeCredentialBridge();
    if (bridge) {
        await bridge.clearPassword(serverId).catch(() => undefined);
    }
    const localSettings = getUpstreamLocalSettings();
    if (localSettings) {
        localSettings.passwordRemove(serverId);
    }
}

export function resetCredentialVaultSessionForTests(): void {
    sessionMemorySecrets.clear();
    sessionOnlyNoticeShown = false;
}

export async function saveServerCredentials(
    serverId: string,
    patch: {
        readonly credential?: null | string;
        readonly ndCredential?: null | string;
    },
    options?: { readonly silentNotice?: boolean },
): Promise<CredentialVaultSaveResult> {
    if (!serverId) {
        return {
            encryptionAvailable: false,
            persisted: false,
            storageMode: 'session-only',
        };
    }

    const existing = sessionMemorySecrets.get(serverId) ?? {};
    const nextCredential =
        'credential' in patch ? patch.credential || undefined : existing.credential;
    const nextNdCredential =
        'ndCredential' in patch ? patch.ndCredential || undefined : existing.ndCredential;

    if (!nextCredential && !nextNdCredential && !existing.password) {
        sessionMemorySecrets.delete(serverId);
    } else {
        sessionMemorySecrets.set(serverId, {
            ...existing,
            credential: nextCredential,
            ndCredential: nextNdCredential,
        });
    }

    const bridge = getNativeCredentialBridge();
    if (bridge) {
        try {
            const result = await bridge.set({
                ...('credential' in patch ? { credential: patch.credential ?? null } : {}),
                ...('ndCredential' in patch ? { ndCredential: patch.ndCredential ?? null } : {}),
                serverId,
            });
            if (
                !result.persisted &&
                !options?.silentNotice &&
                (nextCredential || nextNdCredential)
            ) {
                notifySessionOnlyCredentialMode('os-encryption-unavailable');
            }
            return result;
        } catch {
            if (!options?.silentNotice && (nextCredential || nextNdCredential)) {
                notifySessionOnlyCredentialMode('os-encryption-unavailable');
            }
            return {
                encryptionAvailable: false,
                persisted: false,
                storageMode: 'session-only',
            };
        }
    }

    if (!options?.silentNotice && (nextCredential || nextNdCredential)) {
        notifySessionOnlyCredentialMode('web-browser');
    }
    return {
        encryptionAvailable: false,
        persisted: false,
        storageMode: 'session-only',
    };
}

export async function saveServerPassword(serverId: string, password: string): Promise<boolean> {
    if (!serverId || !password) {
        return false;
    }
    const bridge = getNativeCredentialBridge();
    if (bridge) {
        try {
            const result = await bridge.set({ password, serverId });
            if (!result.persisted) {
                notifySessionOnlyCredentialMode('os-encryption-unavailable');
                return false;
            }
            return true;
        } catch {
            notifySessionOnlyCredentialMode('os-encryption-unavailable');
            return false;
        }
    }
    const localSettings = getUpstreamLocalSettings();
    if (localSettings) {
        return localSettings.passwordSet(password, serverId);
    }
    return false;
}

function getNativeCredentialBridge(): FeishinCredentialHostBridge | null {
    return getFeishinNimiHostBridge()?.credentials ?? null;
}

function getUpstreamLocalSettings() {
    if (!isFullElectronPreload() || typeof window === 'undefined') {
        return null;
    }
    return window.api?.localSettings ?? null;
}
