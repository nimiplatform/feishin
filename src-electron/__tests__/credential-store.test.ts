import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { MusicServerCredentialStore, type SafeStorageLike } from '../credential-store';

function createMockSafeStorage(options: { available: boolean }): SafeStorageLike {
    const prefix = Buffer.from('ENC-V1:');
    return {
        decryptString(encrypted: Buffer): string {
            if (!options.available) {
                throw new Error('OS encryption unavailable');
            }
            if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
                throw new Error('Invalid ciphertext prefix');
            }
            const body = encrypted.subarray(prefix.length);
            const inverted = Buffer.from(body.map((b) => b ^ 0x5a));
            return inverted.toString('utf8');
        },
        encryptString(plainText: string): Buffer {
            if (!options.available) {
                throw new Error('OS encryption unavailable');
            }
            const raw = Buffer.from(plainText, 'utf8');
            const inverted = Buffer.from(raw.map((b) => b ^ 0x5a));
            return Buffer.concat([prefix, inverted]);
        },
        isEncryptionAvailable(): boolean {
            return options.available;
        },
    };
}

describe('Feishin OS-protected music server credential store', () => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            if (fn) {
                await fn();
            }
        }
    });

    it('encrypts tokens and optional passwords via safeStorage with zero plaintext on disk and reloads cleanly', async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), 'feishin-cred-test-'));
        cleanups.push(() => rm(tempDir, { force: true, recursive: true }));

        const storagePath = path.join(tempDir, 'feishin-server-credentials.enc.json');
        const safeStorage = createMockSafeStorage({ available: true });

        const store = new MusicServerCredentialStore(storagePath, safeStorage);
        await store.load();

        const result = await store.setServerCredentials('srv-navidrome-1', {
            credential: 'u=alice&s=salt99&t=subsonictok99',
            ndCredential: 'nd-jwt-super-secret',
            password: 'my-navidrome-password',
        });
        expect(result).toEqual({
            encryptionAvailable: true,
            persisted: true,
            storageMode: 'os-encrypted',
        });

        // Verify raw file on disk contains NO plaintext secrets.
        const rawDisk = await readFile(storagePath, 'utf8');
        expect(rawDisk).not.toContain('nd-jwt-super-secret');
        expect(rawDisk).not.toContain('subsonictok99');
        expect(rawDisk).not.toContain('my-navidrome-password');
        expect(rawDisk).toContain('"schemaVersion": 1');

        // Reload in a fresh store instance simulating app restart.
        const reloaded = new MusicServerCredentialStore(storagePath, safeStorage);
        await reloaded.load();

        const hydrated = reloaded.getAllHydratedCredentials();
        expect(hydrated.storageMode).toBe('os-encrypted');
        expect(hydrated.credentials['srv-navidrome-1']).toEqual({
            credential: 'u=alice&s=salt99&t=subsonictok99',
            ndCredential: 'nd-jwt-super-secret',
        });
        // Bulk hydration must NEVER include raw passwords.
        expect('password' in hydrated.credentials['srv-navidrome-1']).toBe(false);
        expect(reloaded.getPassword('srv-navidrome-1')).toBe('my-navidrome-password');

        // Clearing password removes only password while preserving session tokens.
        await reloaded.clearPassword('srv-navidrome-1');
        expect(reloaded.getPassword('srv-navidrome-1')).toBeNull();
        expect(reloaded.getAllHydratedCredentials().credentials['srv-navidrome-1']).toEqual({
            credential: 'u=alice&s=salt99&t=subsonictok99',
            ndCredential: 'nd-jwt-super-secret',
        });

        // Clearing server deletes entry and removes empty credential file on disk.
        await reloaded.clearServer('srv-navidrome-1');
        expect(reloaded.getAllHydratedCredentials().credentials).toEqual({});
        await expect(access(storagePath)).rejects.toThrow();
    });

    it('NEVER falls back to plaintext disk persistence when OS safeStorage encryption is unavailable', async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), 'feishin-cred-unavail-'));
        cleanups.push(() => rm(tempDir, { force: true, recursive: true }));

        const storagePath = path.join(tempDir, 'feishin-server-credentials.enc.json');
        const unavailableSafeStorage = createMockSafeStorage({ available: false });

        const store = new MusicServerCredentialStore(storagePath, unavailableSafeStorage);
        const status = await store.load();
        expect(status).toEqual({
            encryptionAvailable: false,
            storageMode: 'session-only',
        });

        const saveRes = await store.setServerCredentials('srv-jellyfin-1', {
            credential: 'jf-api-token-secret',
            password: 'jf-password',
        });
        expect(saveRes).toEqual({
            encryptionAvailable: false,
            persisted: false,
            storageMode: 'session-only',
        });

        // Disk file MUST NOT exist (no plaintext fallback!).
        await expect(access(storagePath)).rejects.toThrow();

        // Credentials exist in session-only memory for the active process...
        expect(store.getAllHydratedCredentials().credentials['srv-jellyfin-1']).toEqual({
            credential: 'jf-api-token-secret',
        });
        expect(store.getPassword('srv-jellyfin-1')).toBe('jf-password');

        // ...and are gone after process restart.
        const freshAfterRestart = new MusicServerCredentialStore(
            storagePath,
            unavailableSafeStorage,
        );
        await freshAfterRestart.load();
        expect(freshAfterRestart.getAllHydratedCredentials().credentials).toEqual({});
        expect(freshAfterRestart.getPassword('srv-jellyfin-1')).toBeNull();
    });

    it('preserves existing encrypted disk file intact if OS encryption becomes temporarily unavailable', async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), 'feishin-cred-locked-'));
        cleanups.push(() => rm(tempDir, { force: true, recursive: true }));

        const storagePath = path.join(tempDir, 'feishin-server-credentials.enc.json');
        const unlocked = createMockSafeStorage({ available: true });

        const store1 = new MusicServerCredentialStore(storagePath, unlocked);
        await store1.setServerCredentials('srv-1', { credential: 'persisted-secret' });
        const beforeRaw = await readFile(storagePath, 'utf8');

        // Simulate locked OS keyring on a later launch.
        const locked = createMockSafeStorage({ available: false });
        const store2 = new MusicServerCredentialStore(storagePath, locked);
        await store2.load();
        await store2.setServerCredentials('srv-temp', { credential: 'session-secret' });
        await store2.clearServer('srv-1');

        const afterRaw = await readFile(storagePath, 'utf8');
        expect(afterRaw).toBe(beforeRaw);
        expect(afterRaw).not.toContain('session-secret');
    });

    it('rejects empty or prototype-polluting server identifiers', async () => {
        const store = new MusicServerCredentialStore(
            null,
            createMockSafeStorage({ available: true }),
        );
        await expect(store.setServerCredentials('', { credential: 'x' })).rejects.toThrow();
        await expect(
            store.setServerCredentials('__proto__', { credential: 'x' }),
        ).rejects.toThrow();
        await expect(
            store.setServerCredentials('constructor', { credential: 'x' }),
        ).rejects.toThrow();
    });

    it('serializes 50 iterations of concurrent same-millisecond token + password writes without tempPath collisions or session-only downgrades', async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), 'feishin-cred-race-'));
        cleanups.push(() => rm(tempDir, { force: true, recursive: true }));

        const storagePath = path.join(tempDir, 'feishin-server-credentials.enc.json');
        const safeStorage = createMockSafeStorage({ available: true });
        const store = new MusicServerCredentialStore(storagePath, safeStorage);
        await store.load();

        for (let i = 0; i < 50; i += 1) {
            const [tokenRes, passwordRes] = await Promise.all([
                store.setServerCredentials('srv-race', {
                    credential: `cred-iter-${i}`,
                    ndCredential: `jwt-iter-${i}`,
                }),
                store.setServerCredentials('srv-race', {
                    password: `pass-iter-${i}`,
                }),
            ]);
            expect(tokenRes).toEqual({
                encryptionAvailable: true,
                persisted: true,
                storageMode: 'os-encrypted',
            });
            expect(passwordRes).toEqual({
                encryptionAvailable: true,
                persisted: true,
                storageMode: 'os-encrypted',
            });
        }

        // Verify zero orphaned temp files remain in tempDir.
        const files = await readdir(tempDir);
        expect(files).toEqual(['feishin-server-credentials.enc.json']);

        // Reload in a fresh store and confirm final tokens & password persisted intact.
        const reloaded = new MusicServerCredentialStore(storagePath, safeStorage);
        await reloaded.load();
        expect(reloaded.getAllHydratedCredentials().credentials['srv-race']).toEqual({
            credential: 'cred-iter-49',
            ndCredential: 'jwt-iter-49',
        });
        expect(reloaded.getPassword('srv-race')).toBe('pass-iter-49');
    }, 20_000);
});
