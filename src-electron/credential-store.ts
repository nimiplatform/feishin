import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface CredentialLoadAllResult extends CredentialStoreStatus {
    readonly credentials: Record<string, HydratedServerCredentials>;
}

export interface CredentialSetResult extends CredentialStoreStatus {
    readonly persisted: boolean;
}

export type CredentialStorageMode = 'os-encrypted' | 'session-only';

export interface CredentialStoreStatus {
    readonly encryptionAvailable: boolean;
    readonly storageMode: CredentialStorageMode;
}

export interface HydratedServerCredentials {
    readonly credential?: string;
    readonly ndCredential?: string;
}

export interface SafeStorageLike {
    readonly decryptString: (encrypted: Buffer) => string;
    readonly encryptString: (plainText: string) => Buffer;
    readonly isEncryptionAvailable: () => boolean;
}

export interface ServerCredentialRecord {
    readonly credential?: string;
    readonly ndCredential?: string;
    readonly password?: string;
}

interface PersistedCredentialFile {
    readonly entries: Record<string, string>;
    readonly schemaVersion: 1;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Protects music server credentials (tokens and optional saved passwords) using
 * Electron `safeStorage` when OS encryption is available.
 *
 * Security invariant:
 * - NEVER writes plaintext credentials to disk.
 * - When `safeStorage.isEncryptionAvailable()` is false, keeps secrets strictly in
 *   session-only process memory and reports `storageMode: 'session-only'` so the
 *   renderer can inform the user transparently.
 */
export class MusicServerCredentialStore {
    private readonly memoryEntries = new Map<string, ServerCredentialRecord>();
    private readonly safeStorage: SafeStorageLike;
    private readonly storageFilePath: null | string;
    private writeQueue: Promise<void> = Promise.resolve();
    private writeSeq = 0;

    constructor(storageFilePath: null | string, safeStorage: SafeStorageLike) {
        this.storageFilePath = storageFilePath;
        this.safeStorage = safeStorage;
    }

    async clearPassword(serverId: string): Promise<void> {
        const cleanId = assertValidServerId(serverId);
        const existing = this.memoryEntries.get(cleanId);
        if (!existing || existing.password === undefined) {
            return;
        }
        const next: ServerCredentialRecord = {
            ...(existing.credential ? { credential: existing.credential } : {}),
            ...(existing.ndCredential ? { ndCredential: existing.ndCredential } : {}),
        };
        if (isEmptyRecord(next)) {
            this.memoryEntries.delete(cleanId);
        } else {
            this.memoryEntries.set(cleanId, next);
        }
        if (this.isEncryptionAvailable()) {
            await this.enqueuePersist();
        }
    }

    async clearServer(serverId: string): Promise<void> {
        const cleanId = assertValidServerId(serverId);
        const hadEntry = this.memoryEntries.delete(cleanId);
        if (hadEntry && this.isEncryptionAvailable()) {
            await this.enqueuePersist();
        }
    }

    getAllHydratedCredentials(): CredentialLoadAllResult {
        const status = this.getStatus();
        const credentials: Record<string, HydratedServerCredentials> = {};
        for (const [serverId, record] of this.memoryEntries.entries()) {
            if (record.credential || record.ndCredential) {
                credentials[serverId] = {
                    ...(record.credential ? { credential: record.credential } : {}),
                    ...(record.ndCredential ? { ndCredential: record.ndCredential } : {}),
                };
            }
        }
        return {
            ...status,
            credentials,
        };
    }

    getPassword(serverId: string): null | string {
        const cleanId = assertValidServerId(serverId);
        return this.memoryEntries.get(cleanId)?.password ?? null;
    }

    getStatus(): CredentialStoreStatus {
        const encryptionAvailable = this.isEncryptionAvailable();
        return {
            encryptionAvailable,
            storageMode: encryptionAvailable ? 'os-encrypted' : 'session-only',
        };
    }

    async load(): Promise<CredentialStoreStatus> {
        const status = this.getStatus();
        if (!this.storageFilePath || !status.encryptionAvailable) {
            return status;
        }

        let raw: string;
        try {
            raw = await readFile(this.storageFilePath, 'utf8');
        } catch {
            return status;
        }

        let parsed: Partial<PersistedCredentialFile>;
        try {
            parsed = JSON.parse(raw) as Partial<PersistedCredentialFile>;
        } catch {
            return status;
        }

        if (parsed.schemaVersion !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
            return status;
        }

        for (const [serverId, cipherHex] of Object.entries(parsed.entries)) {
            if (
                !serverId ||
                serverId.length > 256 ||
                FORBIDDEN_KEYS.has(serverId) ||
                typeof cipherHex !== 'string' ||
                !/^[0-9a-f]+$/iu.test(cipherHex) ||
                cipherHex.length % 2 !== 0
            ) {
                continue;
            }
            try {
                const decrypted = this.safeStorage.decryptString(Buffer.from(cipherHex, 'hex'));
                const record = JSON.parse(decrypted) as Partial<ServerCredentialRecord>;
                const normalized: ServerCredentialRecord = {
                    ...(normalizeOptionalSecret(record.credential)
                        ? { credential: normalizeOptionalSecret(record.credential) }
                        : {}),
                    ...(normalizeOptionalSecret(record.ndCredential)
                        ? { ndCredential: normalizeOptionalSecret(record.ndCredential) }
                        : {}),
                    ...(normalizeOptionalSecret(record.password)
                        ? { password: normalizeOptionalSecret(record.password) }
                        : {}),
                };
                if (!isEmptyRecord(normalized)) {
                    this.memoryEntries.set(serverId, normalized);
                }
            } catch {
                // Skip undecryptable entries (e.g. rotated OS profile key).
            }
        }

        return status;
    }

    async setServerCredentials(
        serverId: string,
        patch: {
            readonly credential?: null | string;
            readonly ndCredential?: null | string;
            readonly password?: null | string;
        },
    ): Promise<CredentialSetResult> {
        const cleanId = assertValidServerId(serverId);
        const existing = this.memoryEntries.get(cleanId) ?? {};

        const nextCredential =
            'credential' in patch ? normalizeOptionalSecret(patch.credential) : existing.credential;
        const nextNdCredential =
            'ndCredential' in patch
                ? normalizeOptionalSecret(patch.ndCredential)
                : existing.ndCredential;
        const nextPassword =
            'password' in patch ? normalizeOptionalSecret(patch.password) : existing.password;

        const nextRecord: ServerCredentialRecord = {
            ...(nextCredential ? { credential: nextCredential } : {}),
            ...(nextNdCredential ? { ndCredential: nextNdCredential } : {}),
            ...(nextPassword ? { password: nextPassword } : {}),
        };

        if (isEmptyRecord(nextRecord)) {
            this.memoryEntries.delete(cleanId);
        } else {
            this.memoryEntries.set(cleanId, nextRecord);
        }

        const encryptionAvailable = this.isEncryptionAvailable();
        if (!encryptionAvailable) {
            // Fail closed against plaintext disk persistence: remain session-only in memory.
            return {
                encryptionAvailable: false,
                persisted: false,
                storageMode: 'session-only',
            };
        }

        try {
            await this.enqueuePersist();
            return {
                encryptionAvailable: true,
                persisted: Boolean(this.storageFilePath),
                storageMode: 'os-encrypted',
            };
        } catch {
            return {
                encryptionAvailable: false,
                persisted: false,
                storageMode: 'session-only',
            };
        }
    }

    private enqueuePersist(): Promise<void> {
        const next = this.writeQueue.then(() => this.persistEncrypted());
        this.writeQueue = next.catch(() => undefined);
        return next;
    }

    private isEncryptionAvailable(): boolean {
        try {
            return Boolean(this.safeStorage.isEncryptionAvailable());
        } catch {
            return false;
        }
    }

    private async persistEncrypted(): Promise<void> {
        if (!this.storageFilePath) {
            return;
        }
        if (!this.isEncryptionAvailable()) {
            return;
        }

        const encryptedEntries: Record<string, string> = {};
        for (const [serverId, record] of this.memoryEntries.entries()) {
            if (isEmptyRecord(record)) {
                continue;
            }
            const serialized = JSON.stringify(record);
            const encrypted = this.safeStorage.encryptString(serialized);
            encryptedEntries[serverId] = encrypted.toString('hex');
        }

        const dir = path.dirname(this.storageFilePath);
        await mkdir(dir, { mode: 0o700, recursive: true });

        if (Object.keys(encryptedEntries).length === 0) {
            try {
                await unlink(this.storageFilePath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                    throw error;
                }
            }
            return;
        }

        const payload: PersistedCredentialFile = {
            entries: encryptedEntries,
            schemaVersion: 1,
        };
        this.writeSeq += 1;
        const uniqueSuffix = `${process.pid}-${Date.now()}-${this.writeSeq}-${randomBytes(6).toString('hex')}`;
        const tempPath = `${this.storageFilePath}.tmp-${uniqueSuffix}`;
        try {
            await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
                encoding: 'utf8',
                mode: 0o600,
            });
            await rename(tempPath, this.storageFilePath);
        } catch (error) {
            await unlink(tempPath).catch(() => undefined);
            throw error;
        }
    }
}

function assertValidServerId(serverId: string): string {
    if (typeof serverId !== 'string') {
        throw new Error('Invalid server identifier.');
    }
    const trimmed = serverId.trim();
    if (!trimmed || trimmed.length > 256 || FORBIDDEN_KEYS.has(trimmed)) {
        throw new Error('Invalid server identifier.');
    }
    return trimmed;
}

function isEmptyRecord(record: ServerCredentialRecord): boolean {
    return !record.credential && !record.ndCredential && !record.password;
}

function normalizeOptionalSecret(value: null | string | undefined): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    return value.length > 0 ? value : undefined;
}
