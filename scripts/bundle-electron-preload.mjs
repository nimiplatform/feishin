import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareElectronIcons } from './app-icons.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distElectronDir = path.join(appRoot, 'dist-electron');
await mkdir(distElectronDir, { recursive: true });
await writeFile(
    path.join(distElectronDir, 'package.json'),
    `${JSON.stringify({ type: 'module' }, null, 2)}\n`,
);
prepareElectronIcons(appRoot);

const result = await build({
    bundle: true,
    entryPoints: [path.join(appRoot, 'src-electron/preload.cts')],
    external: ['electron'],
    format: 'cjs',
    logLevel: 'silent',
    metafile: true,
    outfile: path.join(distElectronDir, 'preload.cjs'),
    platform: 'node',
    target: 'node22',
});

for (const output of Object.values(result.metafile?.outputs || {})) {
    for (const imp of output.imports || []) {
        if (imp.external && imp.path.startsWith('@nimiplatform/')) {
            throw new Error(
                `Electron preload bundle must not retain external Nimi import: ${imp.path}`,
            );
        }
    }
}
