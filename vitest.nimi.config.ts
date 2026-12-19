import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
    resolve: {
        alias: {
            '/@/i18n': path.resolve(repoRoot, './src/i18n'),
            '/@/remote': path.resolve(repoRoot, './src/remote'),
            '/@/renderer': path.resolve(repoRoot, './src/renderer'),
            '/@/shared': path.resolve(repoRoot, './src/shared'),
            'is-electron': path.resolve(repoRoot, './src/renderer/shims/is-electron.ts'),
        },
    },
    test: {
        environment: 'node',
        include: [
            'src/renderer/nimi/__tests__/**/*.test.ts',
            'src-electron/__tests__/**/*.test.ts',
        ],
    },
});
