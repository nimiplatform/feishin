import clsx from 'clsx';

import styles from './default-layout.module.css';

import { ContextMenuController } from '/@/renderer/features/context-menu/context-menu-controller';
import { MainContent } from '/@/renderer/layouts/default-layout/main-content';
import { PlayerBar } from '/@/renderer/layouts/default-layout/player-bar';
import { WindowBar } from '/@/renderer/layouts/window-bar';
import { useSettingsStore, useWindowBarStyle } from '/@/renderer/store/settings.store';
import { hasDlnaCasting, hasMpvPlayback } from '/@/renderer/utils/host-capabilities';
import { Platform, PlayerType } from '/@/shared/types/types';

// Restrict playback engine to capabilities genuinely available on this host.
const currentPlaybackType = useSettingsStore.getState().playback.type;
const isPlaybackTypeSupported =
    currentPlaybackType === PlayerType.WEB ||
    currentPlaybackType === PlayerType.JUKEBOX ||
    (currentPlaybackType === PlayerType.LOCAL && hasMpvPlayback()) ||
    (currentPlaybackType === PlayerType.DLNA && hasDlnaCasting());

if (!isPlaybackTypeSupported) {
    useSettingsStore.getState().actions.setSettings({
        playback: {
            type: PlayerType.WEB,
        },
    });
}

interface DefaultLayoutProps {
    shell?: boolean;
}

export const DefaultLayout = ({ shell }: DefaultLayoutProps) => {
    const windowBarStyle = useWindowBarStyle();

    return (
        <>
            <div
                className={clsx(styles.layout, {
                    [styles.macos]: windowBarStyle === Platform.MACOS,
                    [styles.windows]: windowBarStyle === Platform.WINDOWS,
                })}
                id="default-layout"
            >
                <WindowBar />
                <MainContent shell={shell} />
                <PlayerBar />
            </div>
            <ContextMenuController.Root />
        </>
    );
};
