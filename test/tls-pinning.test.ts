import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocketServer } from 'ws';

import {
    computeSpkiSha256,
    domainMatchesPin,
    installPinnedNetwork,
    TlsPinVerifier,
    type DomainCertificatePin,
} from '../src/tls-pinning.ts';

interface GeneratedPki {
    tmpDir: string;
    caCertPem: string;
    serverCertPem: string;
    serverKeyPem: string;
    wrongHostCertPem: string;
    wrongHostKeyPem: string;
    serverSpkiSha256: Buffer;
}

function generateTestPki(): GeneratedPki {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-tls-test-'));
    const runSsl = (args: string[]) =>
        execFileSync('openssl', args, { cwd: tmpDir, stdio: 'pipe' });

    // Generate self-signed CA
    runSsl([
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-nodes',
        '-subj', '/CN=ThreemaCoreTestCA',
    ]);

    // Generate server cert valid for localhost / 127.0.0.1
    fs.writeFileSync(
        path.join(tmpDir, 'server.ext'),
        'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n',
    );
    runSsl([
        'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-keyout', 'server.key', '-out', 'server.csr', '-nodes',
        '-subj', '/CN=localhost',
    ]);
    runSsl([
        'x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
        '-CAcreateserial', '-out', 'server.crt', '-days', '1', '-extfile', 'server.ext',
    ]);

    // Generate cert for wrong SAN (evil.example)
    fs.writeFileSync(
        path.join(tmpDir, 'wrong.ext'),
        'subjectAltName=DNS:evil.example\nextendedKeyUsage=serverAuth\n',
    );
    runSsl([
        'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-keyout', 'wrong.key', '-out', 'wrong.csr', '-nodes',
        '-subj', '/CN=evil.example',
    ]);
    runSsl([
        'x509', '-req', '-in', 'wrong.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
        '-CAcreateserial', '-out', 'wrong.crt', '-days', '1', '-extfile', 'wrong.ext',
    ]);

    const caCertPem = fs.readFileSync(path.join(tmpDir, 'ca.crt'), 'utf8');
    const serverCertPem = fs.readFileSync(path.join(tmpDir, 'server.crt'), 'utf8');
    const serverKeyPem = fs.readFileSync(path.join(tmpDir, 'server.key'), 'utf8');
    const wrongHostCertPem = fs.readFileSync(path.join(tmpDir, 'wrong.crt'), 'utf8');
    const wrongHostKeyPem = fs.readFileSync(path.join(tmpDir, 'wrong.key'), 'utf8');
    const serverSpkiSha256 = computeSpkiSha256(serverCertPem);

    return {
        tmpDir,
        caCertPem,
        serverCertPem,
        serverKeyPem,
        wrongHostCertPem,
        wrongHostKeyPem,
        serverSpkiSha256,
    };
}

function openWebSocketExpectResult(url: string): Promise<{ ok: true; message: string } | { ok: false; error: unknown }> {
    return new Promise((resolve) => {
        const ws = new globalThis.WebSocket(url);
        const timer = setTimeout(() => {
            try { ws.close(); } catch { /* ignore */ }
            resolve({ ok: false, error: new Error('WS timeout') });
        }, 5000);

        ws.addEventListener('message', (ev) => {
            clearTimeout(timer);
            const msg = String(ev.data);
            ws.close();
            resolve({ ok: true, message: msg });
        });
        ws.addEventListener('error', (err) => {
            clearTimeout(timer);
            resolve({ ok: false, error: err });
        });
    });
}

describe('TLS SPKI certificate pinning (fail-closed)', () => {
    let pki: GeneratedPki;
    let goodServer: https.Server;
    let goodWss: WebSocketServer;
    let goodPort: number;
    let wrongSanServer: https.Server;
    let wrongSanPort: number;

    before(async () => {
        pki = generateTestPki();

        goodServer = https.createServer(
            { cert: pki.serverCertPem, key: pki.serverKeyPem },
            (req, res) => {
                if (req.method === 'POST' && req.url === '/upload') {
                    const chunks: Buffer[] = [];
                    req.on('data', (c: Buffer) => chunks.push(c));
                    req.on('end', () => {
                        res.writeHead(200, { 'content-type': 'application/json' });
                        res.end(
                            JSON.stringify({
                                ok: true,
                                contentType: req.headers['content-type'] ?? '',
                                body: Buffer.concat(chunks).toString('utf8'),
                            }),
                        );
                    });
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            },
        );
        goodWss = new WebSocketServer({ server: goodServer });
        goodWss.on('connection', (socket) => {
            socket.send('ws-pinned-ok');
        });
        await new Promise<void>((resolve) => goodServer.listen(0, '127.0.0.1', resolve));
        goodPort = (goodServer.address() as { port: number }).port;

        wrongSanServer = https.createServer(
            { cert: pki.wrongHostCertPem, key: pki.wrongHostKeyPem },
            (_req, res) => {
                res.writeHead(200);
                res.end('should-never-reach');
            },
        );
        await new Promise<void>((resolve) => wrongSanServer.listen(0, '127.0.0.1', resolve));
        wrongSanPort = (wrongSanServer.address() as { port: number }).port;
    });

    after(async () => {
        goodWss.close();
        await new Promise<void>((resolve) => goodServer.close(() => resolve()));
        await new Promise<void>((resolve) => wrongSanServer.close(() => resolve()));
        fs.rmSync(pki.tmpDir, { recursive: true, force: true });
    });

    it('matches exact and single-label wildcard FQDNs accurately', () => {
        assert.equal(domainMatchesPin('mediator-1.threema.ch', { fqdn: '*.threema.ch', matchMode: 'include-subdomains' }), true);
        assert.equal(domainMatchesPin('a.b.threema.ch', { fqdn: '*.threema.ch', matchMode: 'include-subdomains' }), false);
        assert.equal(domainMatchesPin('evil-threema.ch', { fqdn: '*.threema.ch', matchMode: 'include-subdomains' }), false);
        assert.equal(domainMatchesPin('api.threema.ch', { fqdn: 'api.threema.ch', matchMode: 'exact' }), true);
        assert.equal(domainMatchesPin('sub.api.threema.ch', { fqdn: 'api.threema.ch', matchMode: 'exact' }), false);
    });

    it('fails closed for both fetch and WebSocket before pins are loaded', async () => {
        const verifier = new TlsPinVerifier({ isOnPrem: false });
        const net = installPinnedNetwork(verifier, { ca: pki.caCertPem });
        try {
            await assert.rejects(() => globalThis.fetch(`https://localhost:${goodPort}/health`));
            const wsRes = await openWebSocketExpectResult(`wss://localhost:${goodPort}/ws`);
            assert.equal(wsRes.ok, false);
        } finally {
            await net.close();
        }
    });

    it('rejects pinned domain with wrong SPKI for both fetch and WebSocket', async () => {
        const verifier = new TlsPinVerifier({ isOnPrem: false });
        const wrongPin: DomainCertificatePin[] = [
            {
                fqdn: 'localhost',
                matchMode: 'exact',
                spkis: [{ algorithm: 'sha256', value: randomBytes(32) }],
            },
        ];
        verifier.updatePins(wrongPin);

        const net = installPinnedNetwork(verifier, { ca: pki.caCertPem });
        try {
            await assert.rejects(() => globalThis.fetch(`https://localhost:${goodPort}/health`));
            const wsRes = await openWebSocketExpectResult(`wss://localhost:${goodPort}/ws`);
            assert.equal(wsRes.ok, false);
        } finally {
            await net.close();
        }
    });

    it('rejects bad hostname SAN and untrusted CA even when SPKI matches', async () => {
        const verifier = new TlsPinVerifier({ isOnPrem: false });
        const wrongSanSpki = computeSpkiSha256(pki.wrongHostCertPem);
        verifier.updatePins([
            {
                fqdn: 'localhost',
                matchMode: 'exact',
                spkis: [
                    { algorithm: 'sha256', value: pki.serverSpkiSha256 },
                    { algorithm: 'sha256', value: wrongSanSpki },
                ],
            },
        ]);

        // Bad SAN (cert is for evil.example, connecting to localhost)
        const netWithCa = installPinnedNetwork(verifier, { ca: pki.caCertPem });
        try {
            await assert.rejects(() => globalThis.fetch(`https://localhost:${wrongSanPort}/`));
        } finally {
            await netWithCa.close();
        }

        // Untrusted CA (default system CA does not trust our ephemeral test CA)
        const netNoCustomCa = installPinnedNetwork(verifier);
        try {
            await assert.rejects(() => globalThis.fetch(`https://localhost:${goodPort}/health`));
        } finally {
            await netNoCustomCa.close();
        }
    });

    it('accepts valid CA + SAN + matching SPKI for both fetch and WebSocket, and invalidates cache on pin rotation', async () => {
        const verifier = new TlsPinVerifier({ isOnPrem: false });
        verifier.updatePins([
            {
                fqdn: 'localhost',
                matchMode: 'exact',
                spkis: [{ algorithm: 'sha256', value: pki.serverSpkiSha256 }],
            },
        ]);

        const net = installPinnedNetwork(verifier, { ca: pki.caCertPem });
        try {
            const res = await globalThis.fetch(`https://localhost:${goodPort}/health`);
            assert.equal(res.status, 200);
            const json = (await res.json()) as { ok: boolean };
            assert.equal(json.ok, true);

            const wsRes = await openWebSocketExpectResult(`wss://localhost:${goodPort}/ws`);
            assert.equal(wsRes.ok, true);
            if (wsRes.ok) {
                assert.equal(wsRes.message, 'ws-pinned-ok');
            }

            // Rotate pins to a mismatched SPKI -> cached cert re-validation returns false & next fetch fails!
            const revalidated = verifier.updatePins([
                {
                    fqdn: 'localhost',
                    matchMode: 'exact',
                    spkis: [{ algorithm: 'sha256', value: randomBytes(32) }],
                },
            ]);
            assert.equal(revalidated, false);
            await assert.rejects(() => globalThis.fetch(`https://localhost:${goodPort}/health`));
        } finally {
            await net.close();
        }
    });

    it('serializes both globalThis.FormData and pre-captured Node FormData as multipart/form-data for blob uploads', async () => {
        const PreCapturedFormData = globalThis.FormData;
        const verifier = new TlsPinVerifier({ isOnPrem: false });
        verifier.updatePins([
            {
                fqdn: 'localhost',
                matchMode: 'exact',
                spkis: [{ algorithm: 'sha256', value: pki.serverSpkiSha256 }],
            },
        ]);

        const net = installPinnedNetwork(verifier, { ca: pki.caCertPem });
        try {
            const fdGlobal = new globalThis.FormData();
            fdGlobal.append('blob', new Blob([new TextEncoder().encode('hello-global-blob')]));
            const res1 = await globalThis.fetch(`https://localhost:${goodPort}/upload`, {
                method: 'POST',
                headers: { accept: 'text/plain' },
                body: fdGlobal,
            });
            assert.equal(res1.status, 200);
            const j1 = (await res1.json()) as { ok: boolean; contentType: string; body: string };
            assert.match(j1.contentType, /^multipart\/form-data;\s*boundary=/i);
            assert.ok(j1.body.includes('hello-global-blob'), `expected blob payload, got: ${j1.body}`);
            assert.ok(!j1.body.includes('[object FormData]'));

            const fdForeign = new PreCapturedFormData();
            fdForeign.append('blob', new Blob([new TextEncoder().encode('hello-foreign-blob')]));
            const res2 = await globalThis.fetch(`https://localhost:${goodPort}/upload`, {
                method: 'POST',
                headers: { accept: 'text/plain' },
                body: fdForeign,
            });
            assert.equal(res2.status, 200);
            const j2 = (await res2.json()) as { ok: boolean; contentType: string; body: string };
            assert.match(j2.contentType, /^multipart\/form-data;\s*boundary=/i);
            assert.ok(j2.body.includes('hello-foreign-blob'), `expected foreign blob payload, got: ${j2.body}`);
            assert.ok(!j2.body.includes('[object FormData]'));
        } finally {
            await net.close();
        }
    });
});
