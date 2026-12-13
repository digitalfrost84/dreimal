import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto';
import * as tls from 'node:tls';
import {
    Agent,
    fetch as undiciFetch,
    FormData as UndiciFormData,
    setGlobalDispatcher,
    WebSocket as UndiciWebSocket,
    type Dispatcher,
} from 'undici';

export interface SpkiPinEntry {
    readonly algorithm: 'sha256';
    readonly value: Uint8Array;
}

export interface DomainCertificatePin {
    readonly fqdn: string;
    readonly matchMode: 'exact' | 'include-subdomains';
    readonly spkis: readonly SpkiPinEntry[];
}

export class TlsPinningError extends Error {
    public readonly code: string;
    public readonly hostname: string;

    public constructor(code: string, hostname: string, message: string) {
        super(message);
        this.name = 'TlsPinningError';
        this.code = code;
        this.hostname = hostname;
    }
}

export function computeSpkiSha256(certDerOrPem: Buffer | Uint8Array | string): Buffer {
    const x509 = new X509Certificate(certDerOrPem);
    const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
    return createHash('sha256').update(spkiDer).digest();
}

function escapeRegexLiteral(input: string): string {
    return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function domainMatchesPin(hostname: string, pin: Pick<DomainCertificatePin, 'fqdn' | 'matchMode'>): boolean {
    const normalizedHost = hostname.toLowerCase().replace(/\.$/, '');
    const normalizedFqdn = pin.fqdn.toLowerCase().replace(/\.$/, '');

    if (pin.matchMode === 'exact') {
        return normalizedHost === normalizedFqdn;
    }

    // Mirrors threema-desktop/apps/desktop/src/electron/tls-cert-verifier.ts:
    // leading '*' expands to a single non-dot label ([^.]*).
    const starIdx = normalizedFqdn.indexOf('*');
    if (starIdx === -1) {
        return normalizedHost === normalizedFqdn;
    }
    const prefix = escapeRegexLiteral(normalizedFqdn.slice(0, starIdx));
    const suffix = escapeRegexLiteral(normalizedFqdn.slice(starIdx + 1));
    const regex = new RegExp(`^${prefix}[^.]*${suffix}$`, 'u');
    return regex.test(normalizedHost);
}

function spkiMatchesAny(actualSha256: Buffer, spkis: readonly SpkiPinEntry[]): boolean {
    for (const entry of spkis) {
        if (entry.algorithm !== 'sha256') {
            continue;
        }
        const expected = Buffer.from(entry.value);
        if (expected.length === actualSha256.length && timingSafeEqual(actualSha256, expected)) {
            return true;
        }
    }
    return false;
}

export interface TlsPinVerifierOptions {
    readonly isOnPrem?: boolean;
    readonly maxCachedCerts?: number;
    readonly logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export class TlsPinVerifier {
    private readonly _isOnPrem: boolean;
    private readonly _maxCachedCerts: number;
    private readonly _log: Pick<Console, 'info' | 'warn' | 'error'>;
    private readonly _certStore = new Map<string, Buffer>();
    private _pins: readonly DomainCertificatePin[] | undefined;
    private _onPinsUpdated?: () => void;

    public constructor(options: TlsPinVerifierOptions = {}) {
        this._isOnPrem = options.isOnPrem ?? false;
        this._maxCachedCerts = options.maxCachedCerts ?? 512;
        this._log = options.logger ?? console;
    }

    public get pinsLoaded(): boolean {
        return this._pins !== undefined;
    }

    public get pinCount(): number {
        return this._pins?.length ?? 0;
    }

    public setOnPinsUpdated(handler: (() => void) | undefined): void {
        this._onPinsUpdated = handler;
    }

    /**
     * Atomically replaces the active SPKI pins and eagerly re-validates all
     * previously observed leaf certificates (mirroring checkPinsAgainstCertStore).
     */
    public updatePins(newPins: readonly DomainCertificatePin[] | undefined): boolean {
        if (newPins === undefined) {
            this._pins = undefined;
            this._onPinsUpdated?.();
            return true;
        }

        const frozenPins: DomainCertificatePin[] = newPins.map((pin) => ({
            fqdn: pin.fqdn,
            matchMode: pin.matchMode,
            spkis: pin.spkis.map((entry) => ({
                algorithm: entry.algorithm,
                value: Uint8Array.from(entry.value),
            })),
        }));

        this._pins = frozenPins;

        let allCachedValid = true;
        for (const [hostname, certDer] of this._certStore) {
            const err = this._verifySpkiOnly(hostname, certDer, frozenPins);
            if (err !== undefined) {
                this._log.error(`[tls-pinning] Re-validation failed for cached host ${hostname}: ${err.message}`);
                allCachedValid = false;
            }
        }

        this._onPinsUpdated?.();
        return allCachedValid;
    }

    /**
     * Node TLS `checkServerIdentity` hook:
     *  1. Always runs standard Node hostname/SAN verification first.
     *  2. Fails closed in consumer builds if pins have not yet been loaded.
     *  3. Verifies leaf DER SPKI SHA-256 against matching pins in constant time.
     */
    public checkServerIdentity(hostname: string, cert: tls.PeerCertificate): Error | undefined {
        const standardErr = tls.checkServerIdentity(hostname, cert);
        if (standardErr !== undefined) {
            return standardErr;
        }

        if (!cert || !cert.raw || cert.raw.length === 0) {
            return new TlsPinningError(
                'ERR_TLS_MISSING_PEER_CERT',
                hostname,
                `Missing raw leaf certificate for ${hostname}`,
            );
        }

        if (this._pins === undefined) {
            if (this._isOnPrem) {
                this._rememberCert(hostname, cert.raw);
                return undefined;
            }
            return new TlsPinningError(
                'ERR_TLS_PINS_NOT_INITIALIZED',
                hostname,
                `TLS connection to ${hostname} refused: SPKI certificate pins not loaded`,
            );
        }

        const pinErr = this._verifySpkiOnly(hostname, cert.raw, this._pins);
        if (pinErr !== undefined) {
            return pinErr;
        }

        this._rememberCert(hostname, cert.raw);
        return undefined;
    }

    private _verifySpkiOnly(
        hostname: string,
        certDer: Buffer,
        pins: readonly DomainCertificatePin[],
    ): Error | undefined {
        for (const pin of pins) {
            if (!domainMatchesPin(hostname, pin)) {
                continue;
            }
            const actualSha256 = computeSpkiSha256(certDer);
            if (spkiMatchesAny(actualSha256, pin.spkis)) {
                return undefined;
            }
            return new TlsPinningError(
                'ERR_TLS_SPKI_PIN_MISMATCH',
                hostname,
                `SPKI SHA-256 fingerprint ${actualSha256.toString('base64')} did not match pins for ${pin.fqdn} (${hostname})`,
            );
        }
        return undefined;
    }

    private _rememberCert(hostname: string, certRaw: Buffer): void {
        const key = hostname.toLowerCase().replace(/\.$/, '');
        if (!this._certStore.has(key) && this._certStore.size >= this._maxCachedCerts) {
            const oldest = this._certStore.keys().next().value;
            if (oldest !== undefined) {
                this._certStore.delete(oldest);
            }
        }
        this._certStore.set(key, Buffer.from(certRaw));
    }
}

export interface InstalledPinnedNetwork {
    readonly getAgent: () => Agent;
    readonly restore: () => void;
    readonly close: () => Promise<void>;
}

export interface InstallPinnedNetworkOptions {
    /** Optional extra CA bundle (strictly for tests or private CA; never disables CA verification). */
    readonly ca?: string | Buffer | readonly (string | Buffer)[];
}

/**
 * Installs a fail-closed pinned undici Agent for both global `fetch` and global `WebSocket`.
 * Rotating pins destroys idle pooled sockets so cached TLS sessions cannot outlive a pin update.
 */
export function installPinnedNetwork(
    verifier: TlsPinVerifier,
    options: InstallPinnedNetworkOptions = {},
): InstalledPinnedNetwork {
    const createAgent = (): Agent =>
        new Agent({
            connect: {
                rejectUnauthorized: true,
                ...(options.ca !== undefined ? { ca: options.ca as string | Buffer | Array<string | Buffer> } : {}),
                checkServerIdentity: (hostname: string, cert: tls.PeerCertificate) =>
                    verifier.checkServerIdentity(hostname, cert),
            },
        });

    let activeAgent = createAgent();
    setGlobalDispatcher(activeAgent);

    verifier.setOnPinsUpdated(() => {
        const previous = activeAgent;
        activeAgent = createAgent();
        setGlobalDispatcher(activeAgent);
        void previous.destroy().catch(() => undefined);
    });

    const originalFetch = globalThis.fetch;
    const originalFormData = globalThis.FormData;
    const originalWebSocket = globalThis.WebSocket;

    const normalizeFetchBody = (body: unknown): unknown => {
        if (
            body &&
            typeof body === 'object' &&
            !(body instanceof UndiciFormData) &&
            Object.prototype.toString.call(body) === '[object FormData]' &&
            typeof (body as FormData).forEach === 'function'
        ) {
            const converted = new UndiciFormData();
            (body as FormData).forEach((value, key) => {
                if (typeof value === 'string') {
                    converted.append(key, value);
                } else if (typeof (value as File).name === 'string') {
                    converted.append(key, value, (value as File).name);
                } else {
                    converted.append(key, value);
                }
            });
            return converted;
        }
        return body;
    };

    const pinnedFetch = ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) => {
        const normalizedInit =
            init && 'body' in init
                ? {
                      ...init,
                      body: normalizeFetchBody(init.body) as NonNullable<Parameters<typeof undiciFetch>[1]>['body'],
                      dispatcher: activeAgent as Dispatcher,
                  }
                : {
                      ...init,
                      dispatcher: activeAgent as Dispatcher,
                  };
        return undiciFetch(input, normalizedInit);
    }) as unknown as typeof globalThis.fetch;

    class PinnedWebSocket extends UndiciWebSocket {
        public constructor(url: string | URL, protocolsOrOptions?: string | string[] | Record<string, unknown>) {
            let wsOptions: Record<string, unknown>;
            if (protocolsOrOptions === undefined) {
                wsOptions = { dispatcher: activeAgent };
            } else if (typeof protocolsOrOptions === 'string' || Array.isArray(protocolsOrOptions)) {
                wsOptions = { protocols: protocolsOrOptions, dispatcher: activeAgent };
            } else {
                wsOptions = { ...protocolsOrOptions, dispatcher: activeAgent };
            }
            super(url, wsOptions as ConstructorParameters<typeof UndiciWebSocket>[1]);
        }
    }

    globalThis.fetch = pinnedFetch;
    globalThis.FormData = UndiciFormData as unknown as typeof globalThis.FormData;
    globalThis.WebSocket = PinnedWebSocket as unknown as typeof globalThis.WebSocket;

    return {
        getAgent: () => activeAgent,
        restore: () => {
            verifier.setOnPinsUpdated(undefined);
            globalThis.fetch = originalFetch;
            globalThis.FormData = originalFormData;
            globalThis.WebSocket = originalWebSocket;
        },
        close: async () => {
            verifier.setOnPinsUpdated(undefined);
            globalThis.fetch = originalFetch;
            globalThis.FormData = originalFormData;
            globalThis.WebSocket = originalWebSocket;
            await activeAgent.close();
        },
    };
}
