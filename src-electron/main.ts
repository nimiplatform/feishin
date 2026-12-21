import { configureNimiElectronAppHostProfile } from '@nimiplatform/kit/shell/electron/host-profile';
import {
    app,
    BrowserWindow,
    ipcMain,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
    Menu,
    net,
    protocol,
    safeStorage,
    session,
    webContents,
} from 'electron';
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { MusicServerCredentialStore } from './credential-store.js';
import { registerFeishinDlnaBridge } from './dlna-bridge.js';
import {
    handleMusicProxyRequest,
    isMusicProxyPathname,
    MusicServerOriginAllowlist,
} from './music-proxy.js';

declare const __NIMI_ELECTRON_PRODUCTION__: boolean;

// Bind userData, sessionData, and temp to the Nimi-assigned Host profile on this PC
// before any session, window, or companion state initializes.
try {
    configureNimiElectronAppHostProfile(app);
} catch (error) {
    process.stderr.write(
        `[nimi-app-host-profile] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    app.exit(78);
    throw error;
}

const {
    createNimiElectronAppChromeHost,
    isAllowedElectronRendererUrl,
    NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
    registerNimiElectronAppBridge,
} = await import('@nimiplatform/kit/shell/electron/main');

const APP_ID = 'io.github.nimiplatform.feishin';
const NATIVE_BUNDLE_IDENTIFIER = 'ai.nimi.apps.io.github.nimiplatform.feishin';
const ALLOWLIST_FILENAME = 'feishin-music-proxy-allowlist.json';
const CREDENTIAL_STORE_FILENAME = 'feishin-server-credentials.enc.json';
const IS_PRODUCTION_BUNDLE =
    typeof __NIMI_ELECTRON_PRODUCTION__ !== 'undefined' && __NIMI_ELECTRON_PRODUCTION__;

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const appIconPath = path.join(
    currentDir,
    process.platform === 'win32'
        ? 'app-icon.ico'
        : process.platform === 'darwin'
          ? 'app-icon-macos.png'
          : 'app-icon.png',
);
if (IS_PRODUCTION_BUNDLE && !existsSync(appIconPath)) {
    throw new Error('Packaged App icon is missing.');
}
const windowIcon = existsSync(appIconPath) ? appIconPath : undefined;
const preloadPath = path.join(currentDir, 'preload.cjs');
const productionRendererUrl = 'https://feishin.invalid/';
const developmentRendererUrl = readDevelopmentRendererUrl();
const rendererUrl = developmentRendererUrl || productionRendererUrl;
const allowedRendererUrls = [rendererUrl];

let resettingRenderer = false;
let quitting = false;
let allowlist: MusicServerOriginAllowlist | undefined;
let credentialStore: MusicServerCredentialStore | undefined;
let dlnaBridge: ReturnType<typeof registerFeishinDlnaBridge> | undefined;

app.setName('Feishin');
if (process.platform === 'win32') {
    app.setAppUserModelId(
        IS_PRODUCTION_BUNDLE ? NATIVE_BUNDLE_IDENTIFIER : `ai.nimi.dev.apps.${APP_ID}`,
    );
}

const chromeHost = createNimiElectronAppChromeHost({
    allowedRendererUrls,
    app,
    menu: {
        buildFromTemplate: (template) =>
            Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
        setApplicationMenu: (menu) => Menu.setApplicationMenu(menu as Electron.Menu | null),
    },
    metadata: { name: 'Feishin', version: '1.17.0' },
    titleBarStyle: 'native',
});

protocol.registerSchemesAsPrivileged([NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION]);

function assertAllowedIpcSender(event: IpcMainEvent | IpcMainInvokeEvent): void {
    const senderUrl = event.senderFrame?.url || event.sender.getURL();
    if (!isAllowedElectronRendererUrl(senderUrl, allowedRendererUrls)) {
        throw new Error('Unauthorized renderer origin.');
    }
}

void app.whenReady().then(async () => {
    if (process.platform === 'darwin' && !IS_PRODUCTION_BUNDLE && windowIcon) {
        app.dock?.setIcon(windowIcon);
    }

    allowlist = new MusicServerOriginAllowlist(
        path.join(app.getPath('userData'), ALLOWLIST_FILENAME),
    );
    await allowlist.load();

    credentialStore = new MusicServerCredentialStore(
        path.join(app.getPath('userData'), CREDENTIAL_STORE_FILENAME),
        safeStorage,
    );
    await credentialStore.load();

    dlnaBridge = registerFeishinDlnaBridge({
        assertAllowedSender: assertAllowedIpcSender,
        ipcMain,
    });

    registerNimiElectronAppBridge({
        allowedRendererUrls,
        appId: APP_ID,
        assetMediaPlatform: {
            protocol,
            webContents,
            webRequest: session.defaultSession.webRequest,
        },
        chromeHost,
        ipcMain,
        onSessionInvalidated: handleNimiSessionInvalidated,
    });

    ipcMain.handle('feishin:credentials-status', (event) => {
        assertAllowedIpcSender(event);
        if (!credentialStore) {
            throw new Error('Credential store is not initialized.');
        }
        return credentialStore.getStatus();
    });

    ipcMain.handle('feishin:credentials-load-all', (event) => {
        assertAllowedIpcSender(event);
        if (!credentialStore) {
            throw new Error('Credential store is not initialized.');
        }
        return credentialStore.getAllHydratedCredentials();
    });

    ipcMain.handle(
        'feishin:credentials-set',
        async (
            event,
            payload: {
                credential?: unknown;
                ndCredential?: unknown;
                password?: unknown;
                serverId?: unknown;
            },
        ) => {
            assertAllowedIpcSender(event);
            if (!credentialStore) {
                throw new Error('Credential store is not initialized.');
            }
            const serverId = typeof payload?.serverId === 'string' ? payload.serverId : '';
            const patch: {
                credential?: null | string;
                ndCredential?: null | string;
                password?: null | string;
            } = {};
            if (payload && 'credential' in payload) {
                patch.credential =
                    typeof payload.credential === 'string' ? payload.credential : null;
            }
            if (payload && 'ndCredential' in payload) {
                patch.ndCredential =
                    typeof payload.ndCredential === 'string' ? payload.ndCredential : null;
            }
            if (payload && 'password' in payload) {
                patch.password = typeof payload.password === 'string' ? payload.password : null;
            }
            return credentialStore.setServerCredentials(serverId, patch);
        },
    );

    ipcMain.handle('feishin:credentials-get-password', (event, payload: { serverId?: unknown }) => {
        assertAllowedIpcSender(event);
        if (!credentialStore) {
            throw new Error('Credential store is not initialized.');
        }
        const serverId = typeof payload?.serverId === 'string' ? payload.serverId : '';
        return credentialStore.getPassword(serverId);
    });

    ipcMain.handle(
        'feishin:credentials-clear-password',
        async (event, payload: { serverId?: unknown }) => {
            assertAllowedIpcSender(event);
            if (!credentialStore) {
                throw new Error('Credential store is not initialized.');
            }
            const serverId = typeof payload?.serverId === 'string' ? payload.serverId : '';
            await credentialStore.clearPassword(serverId);
            return { ok: true };
        },
    );

    ipcMain.handle(
        'feishin:credentials-clear-server',
        async (event, payload: { serverId?: unknown }) => {
            assertAllowedIpcSender(event);
            if (!credentialStore) {
                throw new Error('Credential store is not initialized.');
            }
            const serverId = typeof payload?.serverId === 'string' ? payload.serverId : '';
            await credentialStore.clearServer(serverId);
            return { ok: true };
        },
    );

    ipcMain.handle(
        'feishin:allow-music-server-origin',
        async (event, payload: { serverUrl?: unknown }) => {
            assertAllowedIpcSender(event);
            if (!allowlist) {
                throw new Error('Music proxy allowlist is not initialized.');
            }
            const serverUrl = typeof payload?.serverUrl === 'string' ? payload.serverUrl : '';
            return allowlist.allowOrigin(serverUrl);
        },
    );

    ipcMain.handle(
        'feishin:sync-music-server-origins',
        async (event, payload: { serverUrls?: unknown }) => {
            assertAllowedIpcSender(event);
            if (!allowlist) {
                throw new Error('Music proxy allowlist is not initialized.');
            }
            const serverUrls = Array.isArray(payload?.serverUrls)
                ? payload.serverUrls.filter((item): item is string => typeof item === 'string')
                : [];
            return allowlist.syncOrigins(serverUrls);
        },
    );

    const renderer = new URL(rendererUrl);
    protocol.handle(renderer.protocol.slice(0, -1), async (request) => {
        const url = new URL(request.url);
        if (url.host !== renderer.host) {
            return new Response(null, { status: 403 });
        }

        if (isMusicProxyPathname(url.pathname)) {
            if (!allowlist) {
                return Response.json(
                    { error: 'Feishin music proxy is not ready.' },
                    { status: 503 },
                );
            }
            return handleMusicProxyRequest(request, {
                allowlist,
                rendererOrigin: renderer.origin,
            });
        }

        if (developmentRendererUrl) {
            return net.fetch(request, { bypassCustomProtocolHandlers: true });
        }

        const baseDir = path.join(appRoot, 'dist', 'renderer');
        const isRootHtml = url.pathname === '/' || url.pathname === '/index.html';
        if (isRootHtml) {
            const indexFile = path.join(baseDir, 'index.html');
            if (!existsSync(indexFile)) {
                return new Response(null, { status: 404 });
            }
            const rawHtml = await readFile(indexFile, 'utf8');
            return new Response(rawHtml, {
                headers: {
                    'cache-control': 'no-store',
                    'content-type': 'text/html; charset=utf-8',
                },
                status: 200,
            });
        }

        const requestedPath = decodeURIComponent(url.pathname);
        const resolvedFile = path.resolve(baseDir, `.${requestedPath}`);
        if (
            resolvedFile.startsWith(baseDir + path.sep) &&
            existsSync(resolvedFile) &&
            statSync(resolvedFile).isFile()
        ) {
            return net.fetch(pathToFileURL(resolvedFile).href);
        }

        return new Response(null, { status: 404 });
    });

    await createMainWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            void createMainWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (
        process.platform !== 'darwin' &&
        !resettingRenderer &&
        BrowserWindow.getAllWindows().length === 0
    ) {
        app.quit();
    }
});

app.on('before-quit', () => {
    quitting = true;
    dlnaBridge?.dispose();
});

async function createMainWindow(): Promise<void> {
    const win = new BrowserWindow({
        autoHideMenuBar: true,
        height: 820,
        icon: windowIcon,
        minHeight: 600,
        minWidth: 480,
        title: 'Feishin',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            preload: preloadPath,
            sandbox: true,
        },
        width: 1280,
    });
    chromeHost.bindWindow(win);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
        if (
            !isAllowedElectronRendererUrl(targetUrl, allowedRendererUrls) ||
            isMusicProxyPathname(new URL(targetUrl).pathname)
        ) {
            event.preventDefault();
        }
    });
    try {
        await win.loadURL(rendererUrl);
    } catch (error) {
        if (!win.isDestroyed()) {
            throw error;
        }
    }
}

// Handles Kit 0.27 onSessionInvalidated unconditionally without relying on cause.retryable
// to retain an authenticated Nimi workspace. Main-process MusicServerCredentialStore preserves
// both safeStorage-encrypted and session-only music server credentials across renderer reset.
function handleNimiSessionInvalidated(cause?: { readonly reasonCode?: string }): void {
    const windows = BrowserWindow.getAllWindows();
    if (quitting || windows.length === 0) {
        return;
    }

    for (const win of windows) {
        if (!win.isDestroyed()) {
            win.webContents.send('feishin:nimi-session-invalidated', {
                reasonCode: cause?.reasonCode ?? 'session-invalid',
            });
        }
    }

    resetAccountScopedRenderer();
}

function readDevelopmentRendererUrl(): string {
    const flag = '--nimi-dev-renderer-url';
    const prefix = '--nimi-dev-renderer-url=';
    const hasDevelopmentRendererArgument = process.argv.some(
        (value) => value === flag || value.startsWith(prefix),
    );
    if (IS_PRODUCTION_BUNDLE && hasDevelopmentRendererArgument) {
        throw new Error('The production Electron bundle rejects --nimi-dev-renderer-url.');
    }
    if (process.argv.includes(flag)) {
        throw new Error('Nimi development renderer URL is missing.');
    }
    const values = process.argv.filter((value) => value.startsWith(prefix));
    if (values.length === 0) {
        return '';
    }
    if (values.length !== 1) {
        throw new Error('Nimi development renderer URL must be singular.');
    }
    const selected = values[0];
    if (!selected) {
        throw new Error('Nimi development renderer URL is missing.');
    }
    const raw = selected.slice(prefix.length);
    const parsed = new URL(raw);
    if (
        parsed.protocol !== 'http:' ||
        !['127.0.0.1', '::1', '[::1]', 'localhost'].includes(parsed.hostname.toLowerCase()) ||
        !parsed.port ||
        parsed.username ||
        parsed.password ||
        (parsed.pathname !== '/' && parsed.pathname !== '') ||
        parsed.search ||
        parsed.hash
    ) {
        throw new Error('Nimi development renderer URL must be exact loopback.');
    }
    return parsed.origin;
}

function resetAccountScopedRenderer(): void {
    const windows = BrowserWindow.getAllWindows();
    if (quitting || windows.length === 0) {
        return;
    }
    resettingRenderer = true;
    try {
        for (const win of windows) {
            win.destroy();
        }
        void createMainWindow().catch((error: unknown) => {
            process.stderr.write(
                `[nimi-app-session-reset] ${error instanceof Error ? error.message : String(error)}\n`,
            );
        });
    } finally {
        resettingRenderer = false;
    }
}
