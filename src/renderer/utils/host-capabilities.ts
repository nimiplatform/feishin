import type {
    DlnaPlayerBridge,
    DlnaPlayerListenerBridge,
    FeishinNimiHostBridge,
} from '/@/renderer/nimi/music-proxy-client';

export function getDlnaPlayer(): DlnaPlayerBridge | null {
    const win = getWindowRef();
    if (!win) {
        return null;
    }
    if (isFullElectronPreload() && win.api?.dlnaPlayer) {
        return win.api.dlnaPlayer;
    }
    return win.feishinNimiHost?.dlnaPlayer ?? null;
}

export function getDlnaPlayerListener(): DlnaPlayerListenerBridge | null {
    const win = getWindowRef();
    if (!win) {
        return null;
    }
    if (isFullElectronPreload() && win.api?.dlnaPlayerListener) {
        return win.api.dlnaPlayerListener;
    }
    return win.feishinNimiHost?.dlnaPlayerListener ?? null;
}

export function hasDlnaCasting(): boolean {
    return Boolean(getDlnaPlayer() && getDlnaPlayerListener());
}

export function hasMpvPlayback(): boolean {
    const win = getWindowRef();
    if (!win || !isFullElectronPreload()) {
        return false;
    }
    return Boolean(win.api?.mpvPlayer && win.api?.mpvPlayerListener);
}

export function hasProtectedPasswordVault(): boolean {
    const win = getWindowRef();
    if (!win) {
        return false;
    }
    return Boolean(
        win.feishinNimiHost?.credentials || (isFullElectronPreload() && win.api?.localSettings),
    );
}

/**
 * Returns true on any Electron desktop runtime (upstream Electron OR Nimi native
 * Electron desktop carrier), and false in a plain Web browser or managed-web webview
 * without a Feishin desktop host preload.
 */
export function isDesktopElectronRuntime(): boolean {
    return isFullElectronPreload() || isNimiDesktopHost();
}

/**
 * Returns true ONLY when Feishin's full upstream Electron preload (`window.api`)
 * is genuinely exposed. Never relies on `navigator.userAgent` (which includes
 * `Electron` inside managed-web webviews where `window.api` is absent).
 */
export function isFullElectronPreload(): boolean {
    const win = getWindowRef();
    if (!win) {
        return false;
    }
    const api = (win as { api?: unknown }).api;
    return typeof api === 'object' && api !== null;
}

/**
 * Returns true when running inside Feishin's Nimi native Electron desktop host
 * (`src-electron/preload.cts`).
 */
export function isNimiDesktopHost(): boolean {
    const win = getWindowRef();
    if (!win) {
        return false;
    }
    return typeof win.feishinNimiHost === 'object' && win.feishinNimiHost !== null;
}

/**
 * Feature-detects genuine Chromium/Web audio output device enumeration and sink routing
 * (`navigator.mediaDevices.enumerateDevices()` + `AudioContext.setSinkId` or
 * `HTMLMediaElement.setSinkId`).
 *
 * Returns true on Desktop Electron and Chromium Web browsers that actually support
 * output routing, and false on browsers (e.g. Safari/Firefox without setSinkId) so
 * Web browser mode stays honest about supported features.
 */
export function supportsAudioOutputDeviceSelection(): boolean {
    if (typeof navigator === 'undefined') {
        return false;
    }
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') {
        return false;
    }

    const hasAudioContextSinkId =
        typeof AudioContext !== 'undefined' &&
        typeof (AudioContext.prototype as { setSinkId?: unknown }).setSinkId === 'function';
    const hasMediaElementSinkId =
        typeof HTMLMediaElement !== 'undefined' &&
        typeof (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId === 'function';

    return hasAudioContextSinkId || hasMediaElementSinkId;
}

function getWindowRef(): null | (Window & { feishinNimiHost?: FeishinNimiHostBridge }) {
    if (typeof window === 'undefined') {
        return null;
    }
    return window as Window & { feishinNimiHost?: FeishinNimiHostBridge };
}
