/// <reference types="vite/client" />
import type {
    NimiModelPillIntrinsicProps,
    NimiShellIntrinsicProps,
} from '@nimiplatform/app-shell';

interface ImportMetaEnv {
    readonly VITE_NIMI_MODE?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}

declare module 'react' {
    namespace JSX {
        interface IntrinsicElements {
            'nimi-model-pill': NimiModelPillIntrinsicProps & {
                style?: React.CSSProperties;
            };
            'nimi-shell': NimiShellIntrinsicProps;
        }
    }
}
