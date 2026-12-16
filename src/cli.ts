import { createRequire } from 'node:module';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from './auth.ts';
import { loadDaemonConfig, toAuthConfig } from './config.ts';
import { FastApiPredictService } from './fast-predict.ts';
import { CoreMetaStore } from './meta-store.ts';
import type { ThreemaRuntime } from './runtime-types.ts';
import { ThreemaCoreServer } from './server.ts';
import { DictationConfigStore } from './stt/config-store.ts';
import { SttRegistry } from './stt/registry.ts';
import { DictationRelay } from './stt/relay.ts';
import { installPinnedNetwork, TlsPinVerifier, type DomainCertificatePin } from './tls-pinning.ts';

interface BackendAdapterModule {
    createThreemaBackendAdapter: (options: {
        readonly profileDir: string;
        readonly password: string;
        readonly wasmPath: string;
        readonly onUpdatePublicKeyPins: (pins: readonly DomainCertificatePin[] | undefined) => boolean;
        readonly getPinStatus: () => { readonly pinsLoaded: boolean; readonly pinCount: number };
        readonly logLevel?: 'debug' | 'info' | 'warn' | 'error';
        readonly readyTimeoutMs?: number;
    }) => Promise<ThreemaRuntime>;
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
    throw new Error('Usage: node src/cli.ts --config /path/to/profile.json (or DREIMAL_CONFIG env)');
}

async function main(): Promise<void> {
    const configPath = parseConfigArg(process.argv.slice(2));
    const { config, password } = loadDaemonConfig(configPath);

    console.info(`[dreimal] Starting profile=${config.profile} (${config.profileKind}) on ${config.host}:${config.port}`);

    // 1. Install fail-closed TLS SPKI pinning BEFORE loading or starting the Threema backend!
    const pinVerifier = new TlsPinVerifier({ isOnPrem: config.isOnPrem });
    const pinnedNet = installPinnedNetwork(pinVerifier);

    // 2. Open core-meta.sqlite (WAL, 0600) and recover any crashed in-flight sends -> 'unknown'
    const meta = new CoreMetaStore(config.metaDbPath);

    // 3. Load vendored Threema backend adapter from runtimeDir
    const adapterPath = path.join(config.runtimeDir, 'threema-backend.cjs');
    const wasmPath = path.join(config.runtimeDir, 'libthreema_bg.wasm');
    const requireFromRuntime = createRequire(adapterPath);
    const adapterMod = requireFromRuntime(adapterPath) as BackendAdapterModule;
    if (typeof adapterMod.createThreemaBackendAdapter !== 'function') {
        throw new Error(`Invalid runtime bundle at ${adapterPath}: missing createThreemaBackendAdapter export`);
    }

    const runtime = await adapterMod.createThreemaBackendAdapter({
        profileDir: config.profileDir,
        password,
        wasmPath,
        onUpdatePublicKeyPins: (pins) => pinVerifier.updatePins(pins),
        getPinStatus: () => ({ pinsLoaded: pinVerifier.pinsLoaded, pinCount: pinVerifier.pinCount }),
        logLevel: config.logLevel,
    });

    // 4. Start authenticated HTTP + WebSocket API server (+ optional v1 WebGUI + STT dictation relay)
    const auth = new AuthEngine(toAuthConfig(config));
    const defaultWebDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
    const sttRegistry = new SttRegistry({ config: config.dictation });
    const dictationConfigStore = new DictationConfigStore({ configPath, registry: sttRegistry });
    const dictation = new DictationRelay({
        registry: sttRegistry,
        maxConcurrentSessions: config.dictation?.maxConcurrentSessions,
        maxSessionDurationMs: config.dictation?.maxSessionDurationMs,
        connectTimeoutMs: config.dictation?.connectTimeoutMs,
        drainTimeoutMs: config.dictation?.drainTimeoutMs,
    });
    const fastPredict = new FastApiPredictService(config.predict);
    const server = new ThreemaCoreServer({
        host: config.host,
        port: config.port,
        auth,
        meta,
        runtime,
        dictation,
        dictationConfigStore,
        fastPredict,
        predictDisabled: config.predict?.enabled !== true,
        displayName: config.displayName,
        webDir: config.webDir ?? defaultWebDir,
    });

    const bound = await server.start();
    const st = runtime.getStatus();
    console.info(
        `[dreimal] Ready profile=${config.profile} listen=${bound.host}:${bound.port} pinsLoaded=${st.pinsLoaded} (${st.pinCount} groups) d2m=${st.d2mDeviceId ?? '-'}`,
    );

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.info(`[dreimal] Shutting down on ${signal}...`);
        try {
            await server.close();
        } catch (err) {
            console.error('[dreimal] server.close error:', err);
        }
        try {
            await runtime.close();
        } catch (err) {
            console.error('[dreimal] runtime.close error:', err);
        }
        try {
            meta.close();
        } catch (err) {
            console.error('[dreimal] meta.close error:', err);
        }
        try {
            await pinnedNet.close();
        } catch (err) {
            console.error('[dreimal] pinnedNet.close error:', err);
        }
        process.exit(0);
    };

    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.once('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
    console.error('[dreimal] Fatal startup error:', err);
    process.exit(1);
});
