#!/usr/bin/env node
/**
 * One-command fail-closed profile initializer for Dreimal.
 *
 * Creates owner-only directories (0700), database encryption passphrase (0600),
 * random 256-bit login/bot token (0600), and validated profile JSON config (0600)
 * storing only the token's SHA-256 digest.
 *
 * Usage:
 *   pnpm run init
 *   node src/init.ts --profile personal --port 18820
 *   node src/init.ts --profile bot --kind bot --port 18822
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ProfileKind } from './auth.ts';
import { loadDaemonConfig } from './config.ts';
import { sha256Hex } from './meta-store.ts';

export interface InitProfileOptions {
    readonly profile: string;
    readonly profileKind: ProfileKind;
    readonly host: string;
    readonly port: number;
    readonly configDir: string;
    readonly dataDir: string;
    readonly runtimeDir: string;
    readonly force?: boolean;
}

export interface InitProfileResult {
    readonly configPath: string;
    readonly passwordFile: string;
    readonly tokenFile: string;
    readonly profileDir: string;
    readonly runtimeDir: string;
    readonly runtimeReady: boolean;
    readonly token: string;
    readonly tokenScope: 'webgui' | 'bot';
}

const PROFILE_RE = /^[a-z0-9_-]{1,32}$/;

function writePrivateFile(filePath: string, content: string, force: boolean): void {
    if (fs.existsSync(filePath) && !force) {
        throw new Error(`Refusing to overwrite existing file without --force: ${filePath}`);
    }
    const fd = fs.openSync(filePath, 'w', 0o600);
    try {
        fs.writeFileSync(fd, content, 'utf8');
    } finally {
        fs.closeSync(fd);
    }
    if (process.platform !== 'win32') {
        fs.chmodSync(filePath, 0o600);
    }
}

export function initProfile(opts: InitProfileOptions): InitProfileResult {
    if (!PROFILE_RE.test(opts.profile)) {
        throw new Error(`Invalid profile name "${opts.profile}": must match /^[a-z0-9_-]{1,32}$/`);
    }
    if (opts.profileKind !== 'personal' && opts.profileKind !== 'bot') {
        throw new Error(`Invalid profile kind "${opts.profileKind}": must be "personal" or "bot"`);
    }
    if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
        throw new Error(`Invalid port: ${String(opts.port)}`);
    }

    const configDir = path.resolve(opts.configDir);
    const dataDir = path.resolve(opts.dataDir);
    const profileDir = path.join(dataDir, opts.profile);
    const runtimeDir = path.resolve(opts.runtimeDir);

    const configPath = path.join(configDir, `${opts.profile}.json`);
    const passwordFile = path.join(configDir, `${opts.profile}.pass`);
    const tokenScope = opts.profileKind === 'bot' ? 'bot' : 'webgui';
    const tokenFile = path.join(configDir, `${opts.profile}.${tokenScope}.token`);

    const targets = [configPath, passwordFile, tokenFile];
    if (!opts.force) {
        for (const t of targets) {
            if (fs.existsSync(t)) {
                throw new Error(`Refusing to overwrite existing file without --force: ${t}`);
            }
        }
    }

    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
        fs.chmodSync(configDir, 0o700);
        fs.chmodSync(profileDir, 0o700);
    }

    const passphrase = crypto.randomBytes(32).toString('base64');
    const token = crypto.randomBytes(32).toString('hex');
    const tokenSha256Hex = sha256Hex(token);
    const displayName = opts.profile.charAt(0).toUpperCase() + opts.profile.slice(1);

    const configObj = {
        profile: opts.profile,
        displayName,
        profileKind: opts.profileKind,
        host: opts.host,
        port: opts.port,
        profileDir,
        passwordFile,
        runtimeDir,
        logLevel: 'warn',
        tokens: [
            {
                id: `${tokenScope}-main`,
                tokenSha256Hex,
                scope: tokenScope,
            },
        ],
    };

    writePrivateFile(passwordFile, `${passphrase}\n`, Boolean(opts.force));
    writePrivateFile(tokenFile, `${token}\n`, Boolean(opts.force));
    writePrivateFile(configPath, `${JSON.stringify(configObj, null, 2)}\n`, Boolean(opts.force));

    // Self-verify via the daemon's real fail-closed config loader
    loadDaemonConfig(configPath);

    const runtimeReady =
        fs.existsSync(path.join(runtimeDir, 'threema-backend.cjs')) &&
        fs.existsSync(path.join(runtimeDir, 'libthreema_bg.wasm'));

    return {
        configPath,
        passwordFile,
        tokenFile,
        profileDir,
        runtimeDir,
        runtimeReady,
        token,
        tokenScope,
    };
}

function parseCliArgs(argv: readonly string[]): InitProfileOptions & { readonly help?: boolean } {
    const home = os.homedir();
    let profile = 'personal';
    let profileKind: ProfileKind = 'personal';
    let host = '127.0.0.1';
    let port = 18820;
    let configDir = path.join(home, '.config', 'dreimal');
    let dataDir = path.join(home, '.local', 'share', 'dreimal');
    let runtimeDir = path.join(home, '.local', 'lib', 'dreimal', 'runtime');
    let force = false;
    let portExplicit = false;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--help' || arg === '-h') {
            return { profile, profileKind, host, port, configDir, dataDir, runtimeDir, force, help: true };
        } else if (arg === '--profile' && argv[i + 1]) {
            profile = argv[++i]!;
        } else if (arg === '--kind' && argv[i + 1]) {
            const k = argv[++i]!;
            if (k !== 'personal' && k !== 'bot') {
                throw new Error(`Invalid --kind "${k}" (expected "personal" or "bot")`);
            }
            profileKind = k;
        } else if (arg === '--host' && argv[i + 1]) {
            host = argv[++i]!;
        } else if (arg === '--port' && argv[i + 1]) {
            port = Number(argv[++i]!);
            portExplicit = true;
        } else if (arg === '--config-dir' && argv[i + 1]) {
            configDir = argv[++i]!;
        } else if (arg === '--data-dir' && argv[i + 1]) {
            dataDir = argv[++i]!;
        } else if (arg === '--runtime-dir' && argv[i + 1]) {
            runtimeDir = argv[++i]!;
        } else if (arg === '--force') {
            force = true;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    if (profileKind === 'bot' && !portExplicit) {
        port = 18822;
    }

    return { profile, profileKind, host, port, configDir, dataDir, runtimeDir, force };
}

function printHelp(): void {
    console.log(`Usage: pnpm run init [options]

Options:
  --profile <name>      Profile slug (default: personal)
  --kind personal|bot   Profile kind (default: personal)
  --host <ip>           Bind address (default: 127.0.0.1)
  --port <num>          TCP port (default: 18820 personal, 18822 bot)
  --config-dir <dir>    Config & secrets dir (default: ~/.config/dreimal)
  --data-dir <dir>      Profile data root (default: ~/.local/share/dreimal)
  --runtime-dir <dir>   Threema 2.0 runtime bundle dir (default: ~/.local/lib/dreimal/runtime)
  --force               Overwrite existing config/secret files
  -h, --help            Show this help
`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const opts = parseCliArgs(process.argv.slice(2));
        if (opts.help) {
            printHelp();
            process.exit(0);
        }
        const res = initProfile(opts);
        console.log(`Dreimal profile initialized cleanly (0600/0700 verified):`);
        console.log(`  Config:   ${res.configPath}`);
        console.log(`  Password: ${res.passwordFile}`);
        console.log(`  Token:    ${res.tokenFile} (scope: ${res.tokenScope})`);
        console.log(`  Data dir: ${res.profileDir}`);
        console.log('');
        if (!res.runtimeReady) {
            console.log(`Note: Threema 2.0 runtime bundle not found yet in:`);
            console.log(`  ${res.runtimeDir}`);
            console.log(`  Follow docs/OPERATIONS.md ("Building the Threema 2.0 Runtime Bundle") before pairing.`);
            console.log('');
        }
        console.log('Next steps:');
        console.log(`  1. Pair:  node src/pair.ts --config ${res.configPath}`);
        console.log(`  2. Start: pnpm start -- --config ${res.configPath}`);
        console.log(`  3. Login: open http://${opts.host}:${opts.port}/ and paste the token from ${res.tokenFile}`);
    } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
}
