import {
    getNimiShell,
    isNimiConnectionRequiredResult,
    type NimiRequireRuntimeOptions,
    type NimiRequireRuntimeResult,
    type NimiShellElement,
    requireNimiRuntime,
} from '@nimiplatform/app-shell';

export type RequireRuntimeFn = (
    options?: NimiRequireRuntimeOptions,
) => Promise<NimiRequireRuntimeResult>;

export type GetShellFn = () => NimiShellElement | null;

let requireRuntimeOverride: RequireRuntimeFn | null = null;
let getShellOverride: GetShellFn | null = null;

const activeAbortControllers = new Set<AbortController>();

export function setNimiRuntimeBridgeOverrides(overrides: {
    getShell?: GetShellFn | null;
    requireRuntime?: RequireRuntimeFn | null;
}): void {
    if ('requireRuntime' in overrides) {
        requireRuntimeOverride = overrides.requireRuntime ?? null;
    }
    if ('getShell' in overrides) {
        getShellOverride = overrides.getShell ?? null;
    }
}

export function resolveNimiShell(): NimiShellElement | null {
    if (getShellOverride) {
        return getShellOverride();
    }
    if (typeof document === 'undefined') {
        return null;
    }
    return getNimiShell();
}

export async function guardNimiRuntime(
    options: NimiRequireRuntimeOptions,
): Promise<NimiRequireRuntimeResult> {
    const fn = requireRuntimeOverride ?? requireNimiRuntime;
    return fn(options);
}

export function isConnectionRequired(result: unknown): boolean {
    return isNimiConnectionRequiredResult(result);
}

export function registerActiveAiAbortController(controller: AbortController): () => void {
    activeAbortControllers.add(controller);
    return () => {
        activeAbortControllers.delete(controller);
    };
}

export function abortAllActiveAiRequests(reason = 'Nimi session ended'): void {
    const controllers = [...activeAbortControllers];
    activeAbortControllers.clear();
    for (const controller of controllers) {
        if (!controller.signal.aborted) {
            controller.abort(reason);
        }
    }
}
