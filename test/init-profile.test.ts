import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { loadDaemonConfig } from '../src/config.ts';
import { initProfile } from '../src/init.ts';
import { sha256Hex } from '../src/meta-store.ts';

describe('Dreimal one-command profile initializer (src/init.ts)', () => {
    it('creates 0700 dirs, 0600 secrets/config, stores only SHA-256 hash, and refuses accidental overwrite', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-init-test-'));
        try {
            const configDir = path.join(tmp, 'cfg');
            const dataDir = path.join(tmp, 'data');
            const runtimeDir = path.join(tmp, 'runtime');

            const res = initProfile({
                profile: 'personal',
                profileKind: 'personal',
                host: '127.0.0.1',
                port: 18820,
                configDir,
                dataDir,
                runtimeDir,
            });

            assert.equal(res.tokenScope, 'webgui');
            assert.equal(res.runtimeReady, false);
            assert.match(res.token, /^[0-9a-f]{64}$/);

            if (process.platform !== 'win32') {
                assert.equal(fs.statSync(configDir).mode & 0o777, 0o700);
                assert.equal(fs.statSync(res.profileDir).mode & 0o777, 0o700);
                assert.equal(fs.statSync(res.configPath).mode & 0o777, 0o600);
                assert.equal(fs.statSync(res.passwordFile).mode & 0o777, 0o600);
                assert.equal(fs.statSync(res.tokenFile).mode & 0o777, 0o600);
            }

            // Plaintext token must NEVER appear inside the JSON config
            const rawJson = fs.readFileSync(res.configPath, 'utf8');
            assert.equal(rawJson.includes(res.token), false);
            assert.equal(rawJson.includes(sha256Hex(res.token)), true);

            // Generated config must pass the real fail-closed daemon loader
            const loaded = loadDaemonConfig(res.configPath);
            assert.equal(loaded.config.profile, 'personal');
            assert.equal(loaded.config.tokens[0]?.scope, 'webgui');
            assert.equal(loaded.config.tokens[0]?.tokenSha256Hex, sha256Hex(res.token));
            assert.ok(loaded.password.length >= 32);

            // Fail-closed: second run without --force must refuse to clobber existing secrets
            assert.throws(
                () =>
                    initProfile({
                        profile: 'personal',
                        profileKind: 'personal',
                        host: '127.0.0.1',
                        port: 18820,
                        configDir,
                        dataDir,
                        runtimeDir,
                    }),
                /Refusing to overwrite existing file/,
            );

            // Bot profile creates bot-scoped token and detects ready runtime
            fs.mkdirSync(runtimeDir, { recursive: true });
            fs.writeFileSync(path.join(runtimeDir, 'threema-backend.cjs'), '// stub\n');
            fs.writeFileSync(path.join(runtimeDir, 'libthreema_bg.wasm'), 'stub');
            const botRes = initProfile({
                profile: 'helper',
                profileKind: 'bot',
                host: '127.0.0.1',
                port: 18822,
                configDir,
                dataDir,
                runtimeDir,
            });
            assert.equal(botRes.tokenScope, 'bot');
            assert.equal(botRes.runtimeReady, true);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
