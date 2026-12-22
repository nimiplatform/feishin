import { create } from 'zustand';

import {
    loadLocalStudioCurations,
    mergeStudioCurations,
    saveLocalStudioCurations,
    type StudioCurationItem,
    type StudioServerBookmark,
} from './studio-storage';

export interface NimiMusicStudioState {
    clearRuntimeSyncCache: () => void;
    close: () => void;
    curations: StudioCurationItem[];
    deleteCuration: (id: string) => void;
    lastRuntimeSyncAt: null | string;
    mergeRemoteStudio: (
        remoteCurations: readonly StudioCurationItem[],
        remoteBookmarks: readonly StudioServerBookmark[],
        syncedAt: string,
    ) => void;
    open: () => void;
    opened: boolean;
    runtimeServerBookmarks: StudioServerBookmark[];
    runtimeSessionEpoch: number;
    saveCuration: (item: StudioCurationItem) => void;
    setLastRuntimeSyncAt: (timestamp: null | string) => void;
    toggle: () => void;
}

export const useNimiMusicStudioStore = create<NimiMusicStudioState>((set) => ({
    clearRuntimeSyncCache: () =>
        set((state) => ({
            lastRuntimeSyncAt: null,
            runtimeServerBookmarks: [],
            runtimeSessionEpoch: state.runtimeSessionEpoch + 1,
        })),
    close: () => set({ opened: false }),
    curations: loadLocalStudioCurations(),
    deleteCuration: (id) =>
        set((state) => {
            const next = state.curations.filter((entry) => entry.id !== id);
            saveLocalStudioCurations(next);
            return { curations: next };
        }),
    lastRuntimeSyncAt: null,
    mergeRemoteStudio: (remoteCurations, remoteBookmarks, syncedAt) =>
        set((state) => {
            const merged = mergeStudioCurations(state.curations, remoteCurations);
            saveLocalStudioCurations(merged);
            return {
                curations: merged,
                lastRuntimeSyncAt: syncedAt,
                runtimeServerBookmarks: [...remoteBookmarks],
            };
        }),
    open: () => set({ opened: true }),
    opened: false,
    runtimeServerBookmarks: [],
    runtimeSessionEpoch: 0,
    saveCuration: (item) =>
        set((state) => {
            const next = [item, ...state.curations.filter((entry) => entry.id !== item.id)];
            saveLocalStudioCurations(next);
            return { curations: next };
        }),
    setLastRuntimeSyncAt: (timestamp) => set({ lastRuntimeSyncAt: timestamp }),
    toggle: () => set((state) => ({ opened: !state.opened })),
}));
