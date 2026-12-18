import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';
import { defineConfig, normalizePath } from 'vite';

import { kuromojiDictionaryPlugin } from './vite.kuromoji-plugin';
import { createReactPlugin } from './vite.react-plugin';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
    const isWebRelease = mode === 'web-release';
    const isWebCarrier =
        mode === 'web' || isWebRelease || process.env.NIMI_APP_CARRIER === 'web';
    const outDir = path.resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer');

    return {
        ...(isWebRelease ? {} : { base: './' }),
        build: {
            emptyOutDir: true,
            outDir,
            rollupOptions: {
                input: {
                    favicon: normalizePath(path.resolve(repoRoot, './assets/icons/favicon.ico')),
                    index: normalizePath(path.resolve(repoRoot, './src/renderer/index.html')),
                },
                output: {
                    assetFileNames: (assetInfo) => {
                        const stableNames = ['favicon.ico'];

                        if (
                            assetInfo.names.length === 1 &&
                            stableNames.includes(assetInfo.names[0])
                        ) {
                            return 'assets/[name][extname]';
                        }

                        return 'assets/[name]-[hash][extname]';
                    },
                },
            },
            sourcemap: false,
        },
        cacheDir: path.resolve(repoRoot, './node_modules/.vite'),
        css: {
            modules: {
                generateScopedName: 'fs-[name]-[local]',
                localsConvention: 'camelCase',
            },
        },
        define: {
            'import.meta.env.VITE_NIMI_MODE': JSON.stringify('1'),
        },
        optimizeDeps: {
            exclude: [
                '@tanstack/react-query-persist-client',
                'idb-keyval',
            ],
            include: [
                'bind-event-listener',
                '@atlaskit/pragmatic-drag-and-drop/element/adapter',
            ],
        },
        plugins: [
            nimiAppVitePlugin({
                root: repoRoot,
                ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
            }),
            createReactPlugin(),
            kuromojiDictionaryPlugin(),
        ],
        resolve: {
            alias: {
                '/@/i18n': path.resolve(repoRoot, './src/i18n'),
                '/@/lyrics-conversion-api': path.resolve(
                    repoRoot,
                    './src/main/features/core/lyrics/furigana.ts',
                ),
                '/@/remote': path.resolve(repoRoot, './src/remote'),
                '/@/renderer': path.resolve(repoRoot, './src/renderer'),
                '/@/shared': path.resolve(repoRoot, './src/shared'),
                'is-electron': path.resolve(repoRoot, './src/renderer/shims/is-electron.ts'),
                path: path.resolve(repoRoot, './src/renderer/shims/path.ts'),
            },
        },
        root: path.resolve(repoRoot, './src/renderer'),
    };
});
