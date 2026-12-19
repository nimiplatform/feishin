import { registerNimiShellElements } from '@nimiplatform/app-shell/runtime';

export const FEISHIN_APP_ID = 'io.github.nimiplatform.feishin';

let initialized = false;

/**
 * Registers `<nimi-shell>` and `<nimi-model-pill>` custom elements for the native
 * Electron renderer, ensures `#nimi-shell-bootstrap` is present in `<head>`, and
 * guarantees a single empty `<nimi-shell>` sibling of `#root` on `document.body`.
 */
export function initNimiShellForNativeRenderer(): void {
    if (initialized || typeof document === 'undefined') {
        return;
    }
    initialized = true;

    if (
        !document.getElementById('nimi-shell-bootstrap') &&
        typeof __NIMI_APP_SHELL_BOOTSTRAP__ !== 'undefined'
    ) {
        const script = document.createElement('script');
        script.type = 'application/json';
        script.id = 'nimi-shell-bootstrap';
        script.textContent = JSON.stringify(__NIMI_APP_SHELL_BOOTSTRAP__);
        document.head.appendChild(script);
    }

    registerNimiShellElements();

    if (!document.querySelector('nimi-shell') && document.body) {
        const shell = document.createElement('nimi-shell');
        shell.setAttribute('app-id', FEISHIN_APP_ID);
        shell.setAttribute('access-mode', 'guest-preview');
        shell.setAttribute('surface-tone', 'auto');
        document.body.prepend(shell);
    }
}
