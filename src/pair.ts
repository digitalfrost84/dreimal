import { createRequire } from 'node:module';
import * as path from 'node:path';
import process from 'node:process';

import { loadDaemonConfig } from './config.ts';
import { installPinnedNetwork, TlsPinVerifier, type DomainCertificatePin } from './tls-pinning.ts';

interface PairAdapterModule {
    pairThreemaProfile: (options: {
        readonly profileDir: string;
        readonly password: string;
        readonly wasmPath: string;
        readonly onUpdatePublicKeyPins: (pins: readonly DomainCertificatePin[] | undefined) => boolean;
        readonly getPinStatus: () => { readonly pinsLoaded: boolean; readonly pinCount: number };
        readonly logLevel?: 'debug' | 'info' | 'warn' | 'error';
        readonly settleMs?: number;
    }) => Promise<{ readonly d2mDeviceId: string; readonly cspDeviceId: string; readonly profileDir: string }>;
}

function parseConfigArg(argv: string[]): string {
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--config' && argv[i + 1]) {
            return argv[i + 1]!;
        }
    }
    if (process.env.DREIMAL_CONFIG) {
        return process.env.DREIMAL_CONFIG;
    }
    if (process.env.THREEMA_CORE_CONFIG) {
        return process.env.THREEMA_CORE_CONFIG;
    }
    throw new Error('Usage: node src/pair.ts --config /path/to/profile.json (or DREIMAL_CONFIG env)');
}

async function main(): Promise<void> {
    const configPath = parseConfigArg(process.argv.slice(2));
    const { config, password } = loadDaemonConfig(configPath);
    console.info(`[dreimal:pair] Starting Device Join for profile=${config.profile} (${config.profileKind})`);

    const pinVerifier = new TlsPinVerifier({ isOnPrem: config.isOnPrem });
    const pinnedNet = installPinnedNetwork(pinVerifier);

    try {
        const adapterPath = path.join(config.runtimeDir, 'threema-backend.cjs');
        const wasmPath = path.join(config.runtimeDir, 'libthreema_bg.wasm');
        const requireFromRuntime = createRequire(adapterPath);
        const mod = requireFromRuntime(adapterPath) as PairAdapterModule;
        if (typeof mod.pairThreemaProfile !== 'function') {
            throw new Error(`Runtime bundle at ${adapterPath} does not export pairThreemaProfile`);
        }

        const result = await mod.pairThreemaProfile({
            profileDir: config.profileDir,
            password,
            wasmPath,
            onUpdatePublicKeyPins: (pins) => pinVerifier.updatePins(pins),
            getPinStatus: () => ({ pinsLoaded: pinVerifier.pinsLoaded, pinCount: pinVerifier.pinCount }),
            logLevel: config.logLevel,
            settleMs: 5000,
        });
        console.info(
            `[dreimal:pair] Paired profile=${config.profile} d2m=${result.d2mDeviceId} csp=${result.cspDeviceId}`,
        );
    } finally {
        await pinnedNet.close();
    }
    process.exit(0);
}

main().catch((err) => {
    console.error('[dreimal:pair] Pairing failed:', err);
    process.exit(1);
});
