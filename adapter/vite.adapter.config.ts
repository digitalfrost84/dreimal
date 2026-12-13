import baseConfig from './vite.config';

export default function defineAdapterConfig(viteEnv: Parameters<typeof baseConfig>[0]) {
    const cfg = baseConfig(viteEnv);
    if (cfg.build?.lib && typeof cfg.build.lib === 'object') {
        cfg.build.lib.entry = './cli/threema-backend-adapter.ts';
        cfg.build.lib.formats = ['cjs'];
        cfg.build.lib.fileName = () => 'threema-backend.cjs';
    }
    if (cfg.build) {
        cfg.build.outDir = '../../dist-adapter';
        cfg.build.emptyOutDir = true;
    }
    return cfg;
}
