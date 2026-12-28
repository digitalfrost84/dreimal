// Minimal Node 24 globals shim BEFORE importing Backend
if (typeof (globalThis as Record<string, unknown>).self === 'undefined') {
    (globalThis as Record<string, unknown>).self = globalThis;
}
if (typeof globalThis.navigator === 'undefined' || !String(globalThis.navigator.userAgent || '').includes('Electron')) {
    Object.defineProperty(globalThis, 'navigator', {
        value: {
            userAgent:
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Electron/34.0.0 Chrome/132.0.0.0 Safari/537.36',
            onLine: true,
            language: 'de-DE',
            languages: ['de-DE', 'de', 'en'],
        },
        configurable: true,
        writable: true,
    });
}

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as process from 'node:process';

import initLibthreema, * as libthreema from '@threema/libthreema-wasm';
import {ResolvablePromise} from '@threema/ts-utils/promise/resolvable-promise';
import QRCode from 'qrcode';

import {EMOJI_LIST} from '~/app/ui/linking/emoji-list';
import {STATIC_CONFIG} from '~/common/config';
import type {DbReceiverLookup, RawDatabaseKey, ServicesForDatabaseFactory} from '~/common/db';
import {
    Backend,
    type BackendHandle,
    type BackendInit,
    type CertificatePinRecoveryHandle,
    type DeviceLinkingSetup,
    type FactoriesForBackend,
    type LinkingState,
    type LoadingState,
    type LoadingStateSetup,
    type OppfFetchConfig,
} from '~/common/dom/backend';
import {createEndpointService} from '~/common/dom/utils/endpoint';
import type {SystemInfo} from '~/common/electron-ipc';
import type {IFrontendElectronService} from '~/common/electron-service';
import {ConversationVisibility, ReceiverType} from '~/common/enum';
import type {ServicesForFileStorageFactory} from '~/common/file-storage';
import {TRANSFER_HANDLER} from '~/common/index';
import type {ServicesForKeyStorageFactory} from '~/common/key-storage';
import {CONSOLE_LOGGER, type Logger, type LoggerFactory, TagLogger} from '~/common/logging';
import type {IFrontendMediaService} from '~/common/media';
import {ZlibCompressor} from '~/common/node/compressor';
import type {DbMigrationSupplements} from '~/common/node/db/migrations';
import {SqliteDatabaseBackend} from '~/common/node/db/sqlite';
import {FileSystemFileStorage} from '~/common/node/file-storage/system-file-storage';
import {TempFileSystemFileStorage} from '~/common/node/file-storage/temp-system-file-storage';
import {directoryModeInternalObjectIfPosix} from '~/common/node/fs';
import {FileSystemKeyStorage} from '~/common/node/key-storage';
import {getIsAnyKeyStorageFilePresent, getKeyStoragePath} from '~/common/node/key-storage/helpers';
import type {NotificationCreator} from '~/common/notification';
import type {SystemDialogService} from '~/common/system-dialog';
import {ensureSpkiValue, type DomainCertificatePin} from '~/common/types';
import {assert, setAssertFailLogger} from '~/common/utils/assert';
import {PROXY_HANDLER} from '~/common/utils/endpoint';
import {ReusablePromise} from '~/common/utils/promise';
import {WritableStore} from '~/common/utils/store';
import type {WebRtcService} from '~/common/webrtc';

export interface AdapterOptions {
    readonly profileDir: string;
    readonly password: string;
    readonly wasmPath: string;
    readonly onUpdatePublicKeyPins: (pins: readonly DomainCertificatePin[] | undefined) => boolean;
    readonly getPinStatus: () => {readonly pinsLoaded: boolean; readonly pinCount: number};
    readonly logLevel?: 'debug' | 'info' | 'warn' | 'error';
    readonly readyTimeoutMs?: number;
}

interface IndexedConversation {
    chatId: string;
    lookup: DbReceiverLookup;
    summary: Record<string, unknown>;
    lastSeenMsgId?: string;
    lastSeenMsgStatus?: string;
    unsubItem?: () => void;
    unsubLastMsg?: () => void;
    subscribedLastMsgId?: string;
    subscribedLastMsgBundle?: any;
}

interface CachedConversationHandle {
    chatId: string;
    bundle: any;
    unsubVm?: () => void;
    unsubMsgs?: () => void;
    unsubMsgDelta?: () => void;
    msgUnsubs: Map<any, () => void>;
    initialHydrationDone: boolean;
    closed: boolean;
    lastUsedAt: number;
}

let wasmInitialized = false;

function makeStubProxy<T extends object>(name: string, overrides: Partial<T> = {}): T {
    const base: Record<string | symbol, unknown> = {
        [TRANSFER_HANDLER]: PROXY_HANDLER,
        ...overrides,
    };
    return new Proxy(base, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (prop === 'then') return undefined;
            return (..._callArgs: unknown[]) => undefined;
        },
    }) as unknown as T;
}

function detectImageMediaType(bytes: Uint8Array): string {
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg';
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
    ) {
        return 'image/webp';
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
        return 'image/gif';
    }
    return 'image/jpeg';
}

function toIso(d: unknown): string | undefined {
    if (d instanceof Date && !Number.isNaN(d.getTime())) {
        return d.toISOString();
    }
    return undefined;
}

function bytesToHex(raw: unknown): string | undefined {
    if (typeof raw === 'string' && raw.length > 0) {
        return raw.toLowerCase();
    }
    if (raw instanceof Uint8Array && raw.length > 0) {
        return Buffer.from(raw).toString('hex');
    }
    if (ArrayBuffer.isView(raw) && raw.byteLength > 0) {
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('hex');
    }
    return undefined;
}

function normalizeNotificationPolicy(raw: any): {type: string; isMuted?: boolean; expiresAt?: string} | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const type = typeof raw.type === 'string' ? raw.type : 'default';
    const expiresAt = toIso(raw.expiresAt);
    return {
        type,
        ...(typeof raw.isMuted === 'boolean' ? {isMuted: raw.isMuted} : {}),
        ...(expiresAt ? {expiresAt} : {}),
    };
}

function deriveChatId(itemVm: any): string {
    const receiver = itemVm?.receiver;
    if (receiver?.type === 'contact' && typeof receiver.identity === 'string') {
        return `contact:${receiver.identity}`;
    }
    if (receiver?.type === 'group' && receiver?.lookup?.uid !== undefined) {
        return `group:uid:${String(receiver.lookup.uid)}`;
    }
    return `conv:${String(itemVm?.id ?? 0)}`;
}

type OutboundDeliveryStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'error';

function deriveOutboundStatus(st: any): OutboundDeliveryStatus {
    if (st?.error?.at) return 'error';
    if (st?.read?.at) return 'read';
    if (st?.delivered?.at) return 'delivered';
    if (st?.sent?.at) return 'sent';
    return 'pending';
}

type AdapterLastMessageSummary = {
    kind: 'text' | 'file' | 'poll' | 'deleted' | 'status';
    text?: string;
    fileType?: string;
    fileName?: string;
    renderingType?: 'regular' | 'sticker';
    pollTitle?: string;
    statusType?: string;
};

function fallbackPreviewText(summary: AdapterLastMessageSummary): string {
    switch (summary.kind) {
        case 'text':
            return summary.text ?? '';
        case 'deleted':
            return 'Nachricht gelöscht';
        case 'poll':
            return summary.pollTitle ? `Umfrage: ${summary.pollTitle}` : 'Umfrage';
        case 'file': {
            if (summary.fileType === 'image') {
                return summary.renderingType === 'sticker' ? 'Sticker' : 'Bild';
            }
            if (summary.fileType === 'audio') return 'Sprachnachricht';
            if (summary.fileType === 'video') return 'Video';
            return summary.fileName ? `Datei: ${summary.fileName}` : 'Datei';
        }
        case 'status':
            return 'Status-Update';
    }
}

function previewFromMessageVm(mvm: any): {
    preview?: string;
    lastMessage?: AdapterLastMessageSummary;
    direction?: 'inbound' | 'outbound' | 'status';
    status?: OutboundDeliveryStatus;
    id?: string;
} {
    if (!mvm) return {};
    const id = mvm.id !== undefined ? String(mvm.id) : undefined;
    if (mvm.type === 'regular-message') {
        const direction = mvm.direction === 'outbound' ? 'outbound' : 'inbound';
        const status = direction === 'outbound' ? deriveOutboundStatus(mvm.status) : undefined;
        if (typeof mvm.text?.raw === 'string' && mvm.text.raw.length > 0) {
            const text = mvm.text.raw.slice(0, 140);
            const lastMessage: AdapterLastMessageSummary = {kind: 'text', text};
            return {preview: text, lastMessage, direction, status, id};
        }
        if (mvm.file) {
            const fileType = typeof mvm.file.type === 'string' ? mvm.file.type : 'file';
            const fileName = mvm.file.name?.raw || mvm.file.name?.default || undefined;
            const renderingType = mvm.file.imageRenderingType === 'sticker' ? 'sticker' : undefined;
            const lastMessage: AdapterLastMessageSummary = {
                kind: 'file',
                fileType,
                ...(fileName ? {fileName: String(fileName)} : {}),
                ...(renderingType ? {renderingType} : {}),
            };
            return {preview: fallbackPreviewText(lastMessage), lastMessage, direction, status, id};
        }
        if (mvm.pollData) {
            const pollTitle = typeof mvm.pollData.description === 'string' ? mvm.pollData.description.slice(0, 140) : undefined;
            const lastMessage: AdapterLastMessageSummary = {
                kind: 'poll',
                ...(pollTitle ? {pollTitle} : {}),
            };
            return {preview: fallbackPreviewText(lastMessage), lastMessage, direction, status, id};
        }
        return {preview: '', direction, status, id};
    }
    if (mvm.type === 'deleted-message') {
        const lastMessage: AdapterLastMessageSummary = {kind: 'deleted'};
        return {
            preview: fallbackPreviewText(lastMessage),
            lastMessage,
            direction: mvm.direction === 'outbound' ? 'outbound' : 'inbound',
            id,
        };
    }
    if (mvm.type === 'status-message') {
        const statusType = String(mvm.status?.type ?? 'update');
        const lastMessage: AdapterLastMessageSummary = {kind: 'status', statusType};
        return {preview: fallbackPreviewText(lastMessage), lastMessage, direction: 'status', id};
    }
    return {id};
}

function normalizeReactions(rawList: unknown): Record<string, unknown>[] | undefined {
    if (!Array.isArray(rawList) || rawList.length === 0) return undefined;
    const grouped = new Map<
        string,
        {
            emoji: string;
            count: number;
            byMe: boolean;
            senders: {identity?: string; name: string; at?: string; isSelf?: boolean}[];
        }
    >();

    for (const r of rawList as any[]) {
        if (!r || typeof r !== 'object') continue;
        const emoji = String(r.emoji ?? '').trim();
        if (!emoji) continue;

        let entry = grouped.get(emoji);
        if (!entry) {
            entry = {emoji, count: 0, byMe: false, senders: []};
            grouped.set(emoji, entry);
        }

        // Threema 2.0 ViewModel emits one item per reaction event:
        // { emoji, direction: 'outbound'|'inbound', sender: { type, identity, name, nickname }, at: Date }
        if (r.direction === 'outbound' || r.direction === 'inbound' || r.sender) {
            const isSelf = r.direction === 'outbound' || r.sender?.type === 'self';
            const name = isSelf
                ? String(r.sender?.name || r.sender?.nickname || 'Du')
                : String(r.sender?.name || r.sender?.nickname || r.sender?.identity || 'Unbekannt');
            const identity = typeof r.sender?.identity === 'string' ? r.sender.identity : undefined;
            const at = toIso(r.at);
            entry.count += 1;
            if (isSelf) entry.byMe = true;
            entry.senders.push({
                ...(identity ? {identity} : {}),
                name,
                ...(at ? {at} : {}),
                ...(isSelf ? {isSelf: true} : {}),
            });
        } else {
            // Fallback for already-aggregated fixtures
            entry.count += Number(r.count ?? 1);
            if (Boolean(r.byMe ?? r.isUserReacted)) entry.byMe = true;
        }
    }

    if (grouped.size === 0) return undefined;
    return Array.from(grouped.values()).map((g) => ({
        emoji: g.emoji,
        count: g.count,
        byMe: g.byMe,
        ...(g.senders.length > 0 ? {senders: g.senders} : {}),
    }));
}

async function normalizeQuote(rawQuote: any): Promise<Record<string, unknown> | undefined> {
    if (!rawQuote) return undefined;
    if (rawQuote === 'not-found') {
        return {notFound: true};
    }
    try {
        const vmStore = await rawQuote.viewModelStore;
        const qvm = vmStore ? await vmStore.get() : null;
        if (!qvm) return {notFound: true};
        if (qvm.type === 'deleted-message') {
            return {
                id: qvm.id !== undefined ? String(qvm.id) : undefined,
                deleted: true,
            };
        }
        if (qvm.type === 'regular-message') {
            const sender = qvm.sender;
            const senderName =
                sender?.type === 'self'
                    ? String(sender.name || sender.nickname || 'Du')
                    : String(sender?.name || sender?.nickname || sender?.identity || 'Unbekannt');
            const senderIdentity = typeof sender?.identity === 'string' ? sender.identity : undefined;
            const text = typeof qvm.text?.raw === 'string' && qvm.text.raw.length > 0 ? qvm.text.raw.slice(0, 240) : undefined;
            const fileType = qvm.file?.type;
            const fileName = qvm.file?.name?.raw || qvm.file?.name?.default;
            return {
                id: qvm.id !== undefined ? String(qvm.id) : undefined,
                senderName,
                ...(senderIdentity ? {senderIdentity} : {}),
                ...(text ? {text} : {}),
                ...(fileType ? {fileType} : {}),
                ...(fileName ? {fileName} : {}),
            };
        }
    } catch {
        return {notFound: true};
    }
    return undefined;
}

function normalizeEditHistory(rawHistory: unknown): Record<string, unknown>[] | undefined {
    if (!Array.isArray(rawHistory) || rawHistory.length === 0) return undefined;
    const out: Record<string, unknown>[] = [];
    for (const h of rawHistory as any[]) {
        if (!h || typeof h !== 'object') continue;
        const text = typeof h.text === 'string' ? h.text : typeof h.raw === 'string' ? h.raw : undefined;
        if (text === undefined) continue;
        const editedAt = toIso(h.editedAt ?? h.at ?? h.timestamp ?? h.createdAt);
        out.push({
            text,
            ...(editedAt ? {editedAt} : {}),
        });
    }
    return out.length > 0 ? out : undefined;
}

function normalizeMentions(rawMentions: unknown): Record<string, unknown>[] | undefined {
    if (!Array.isArray(rawMentions) || rawMentions.length === 0) return undefined;
    const out: Record<string, unknown>[] = [];
    for (const m of rawMentions as any[]) {
        if (!m || typeof m !== 'object' || typeof m.identity !== 'string') continue;
        out.push({
            type: m.type === 'everyone' ? 'everyone' : m.type === 'self' ? 'self' : 'contact',
            identity: m.identity,
            ...(typeof m.name === 'string' && m.name
                ? {name: m.name}
                : typeof m.nickname === 'string' && m.nickname
                  ? {name: m.nickname}
                  : {}),
        });
    }
    return out.length > 0 ? out : undefined;
}

function normalizePollData(pollData: any): Record<string, unknown> | undefined {
    if (!pollData || typeof pollData !== 'object') return undefined;
    const selfIdentity = typeof pollData.selfReceiverData?.identity === 'string' ? pollData.selfReceiverData.identity : undefined;
    const creatorIdentity = String(pollData.pollCreatorIdentity ?? '');
    const rawChoices = Array.isArray(pollData.choices) ? pollData.choices : [];
    const choices = rawChoices.map((ch: any) => {
        const votes = Array.isArray(ch.votes) ? ch.votes : Array.isArray(ch.participantVotes) ? ch.participantVotes : [];
        let votedByMe = false;
        const voters: {identity?: string; name: string}[] = [];
        for (const v of votes) {
            const vid = typeof v?.senderIdentity === 'string' ? v.senderIdentity : typeof v?.identity === 'string' ? v.identity : undefined;
            if (selfIdentity && vid === selfIdentity) votedByMe = true;
            const vname = String(v?.sender?.name || v?.name || vid || 'Teilnehmer');
            voters.push({...(vid ? {identity: vid} : {}), name: vname});
        }
        return {
            choiceId: Number(ch.choiceId ?? 0),
            description: String(ch.description ?? ''),
            voteCount: votes.length,
            votedByMe,
            ...(voters.length > 0 ? {voters} : {}),
        };
    });
    const stateRaw = String(pollData.pollState ?? '').toLowerCase();
    const answerRaw = String(pollData.answerType ?? '').toLowerCase();
    const announceRaw = String(pollData.announceType ?? '').toLowerCase();
    return {
        pollId: String(pollData.pollId ?? ''),
        creatorIdentity,
        isCreator: Boolean(selfIdentity && creatorIdentity && selfIdentity === creatorIdentity),
        description: String(pollData.description ?? ''),
        state: stateRaw.includes('close') || pollData.pollState === 1 ? 'closed' : 'open',
        answerType: answerRaw.includes('multi') || pollData.answerType === 1 ? 'multiple' : 'single',
        announceType: announceRaw.includes('every') || pollData.announceType === 1 ? 'on-every-vote' : 'on-close',
        numberOfParticipants: Number(pollData.numberOfParticipants ?? 0),
        choices,
    };
}

interface MessageMutationSnapshot {
    readonly id: string;
    readonly kind: 'regular' | 'deleted' | 'status';
    readonly status?: OutboundDeliveryStatus;
    readonly reactionsSig: string;
    readonly editSig: string;
    readonly pollSig: string;
    readonly contentSig: string;
}

type MessageMutationKind = 'deleted-everyone' | 'reaction' | 'edit' | 'poll' | 'update';

function computeMessageMutationSnapshot(mvm: any): MessageMutationSnapshot | null {
    if (!mvm || mvm.id === undefined || mvm.id === null) return null;
    const id = String(mvm.id);

    if (mvm.type === 'deleted-message') {
        const deletedAt = toIso(mvm.status?.deleted?.at) ?? '';
        return {
            id,
            kind: 'deleted',
            reactionsSig: '',
            editSig: '',
            pollSig: '',
            contentSig: `deleted\x1f${deletedAt}`,
        };
    }

    if (mvm.type === 'regular-message') {
        const status = mvm.direction === 'outbound' ? deriveOutboundStatus(mvm.status) : undefined;
        const reactions = normalizeReactions(mvm.emojiReactions);
        const reactionsSig = reactions
            ? [...reactions]
                  .sort((a, b) => {
                      const ea = String(a.emoji ?? '');
                      const eb = String(b.emoji ?? '');
                      return ea < eb ? -1 : ea > eb ? 1 : 0;
                  })
                  .map((r) => {
                      const senders = Array.isArray(r.senders)
                          ? (r.senders as Array<{identity?: string; name?: string; isSelf?: boolean}>)
                                .map((s) => s.identity || (s.isSelf ? 'self' : String(s.name ?? '')))
                                .sort()
                                .join(',')
                          : '';
                      return `${String(r.emoji ?? '')}=${Number(r.count ?? 0)}:${r.byMe ? 1 : 0}:${senders}`;
                  })
                  .join('|')
            : '';

        const editedAt = toIso(mvm.status?.edited?.at) ?? '';
        const historyLen = Array.isArray(mvm.history) ? mvm.history.length : 0;
        const textRaw = typeof mvm.text?.raw === 'string' ? mvm.text.raw : '';
        const editSig = `${editedAt}\x1e${historyLen}\x1e${textRaw}`;

        const poll = normalizePollData(mvm.pollData);
        const pollSig = poll
            ? `${String(poll.state ?? '')}|${Number(poll.numberOfParticipants ?? 0)}|${(
                  (poll.choices as Array<Record<string, unknown>>) ?? []
              )
                  .map((c) => {
                      const voters = Array.isArray(c.voters)
                          ? (c.voters as Array<{identity?: string; name?: string}>)
                                .map((v) => v.identity || String(v.name ?? ''))
                                .sort()
                                .join(',')
                          : '';
                      return `${Number(c.choiceId ?? 0)}=${Number(c.voteCount ?? 0)}:${c.votedByMe ? 1 : 0}:${voters}`;
                  })
                  .join(';')}`
            : '';

        const fileSyncSig = mvm.file ? `${String(mvm.file.type ?? '')}:${String(mvm.file.sync?.state ?? '')}` : '';
        const contentSig = `regular\x1f${reactionsSig}\x1f${editSig}\x1f${pollSig}\x1f${fileSyncSig}`;

        return {
            id,
            kind: 'regular',
            ...(status ? {status} : {}),
            reactionsSig,
            editSig,
            pollSig,
            contentSig,
        };
    }

    const stType = String(mvm.status?.type ?? 'update');
    return {
        id,
        kind: 'status',
        reactionsSig: '',
        editSig: '',
        pollSig: '',
        contentSig: `status\x1f${stType}`,
    };
}

function classifyMessageMutation(
    prev: MessageMutationSnapshot,
    next: MessageMutationSnapshot,
): MessageMutationKind | null {
    if (prev.contentSig === next.contentSig) return null;
    if (next.kind === 'deleted' && prev.kind !== 'deleted') return 'deleted-everyone';
    if (prev.reactionsSig !== next.reactionsSig) return 'reaction';
    if (prev.editSig !== next.editSig) return 'edit';
    if (prev.pollSig !== next.pollSig) return 'poll';
    return 'update';
}

function createMessageMutationTracker(
    emitEvent: (ev: Record<string, unknown>) => void,
    isHydrated: () => boolean,
    maxSnapshots = 4096,
) {
    const snapshots = new Map<string, MessageMutationSnapshot>();
    let mutationEpoch = 0;

    const remember = (chatId: string, snap: MessageMutationSnapshot): MessageMutationSnapshot | undefined => {
        const key = `${chatId}\x1f${snap.id}`;
        const prev = snapshots.get(key);
        if (prev) {
            snapshots.delete(key);
        } else if (snapshots.size >= maxSnapshots) {
            const oldestKey = snapshots.keys().next().value;
            if (oldestKey !== undefined) {
                snapshots.delete(oldestKey);
            }
        }
        snapshots.set(key, snap);
        return prev;
    };

    const observe = (
        chatId: string,
        mvm: any,
        allowEmit = isHydrated(),
    ): {emittedStatus: boolean; emittedUpdate: boolean} => {
        const next = computeMessageMutationSnapshot(mvm);
        if (!next) return {emittedStatus: false, emittedUpdate: false};
        const prev = remember(chatId, next);
        if (!prev || !allowEmit) return {emittedStatus: false, emittedUpdate: false};

        let emittedUpdate = false;
        let emittedStatus = false;

        const mutationKind = classifyMessageMutation(prev, next);
        if (mutationKind !== null) {
            mutationEpoch += 1;
            emitEvent({
                type: 'message.updated',
                chatId,
                dedupeKey: `mupd:${chatId}:${next.id}:${mutationKind}:${mutationEpoch}:${Date.now()}`,
                payload: {
                    chatId,
                    messageId: next.id,
                    kind: mutationKind,
                },
            });
            emittedUpdate = true;
        }

        if (next.status && next.status !== prev.status) {
            emitEvent({
                type: 'message.status',
                chatId,
                dedupeKey: `st:${chatId}:${next.id}:${next.status}`,
                payload: {
                    chatId,
                    messageId: next.id,
                    status: next.status,
                },
            });
            emittedStatus = true;
        }

        return {emittedStatus, emittedUpdate};
    };

    const clearChat = (chatId: string) => {
        const prefix = `${chatId}\x1f`;
        for (const key of Array.from(snapshots.keys())) {
            if (key.startsWith(prefix)) {
                snapshots.delete(key);
            }
        }
    };

    const clearAll = () => {
        snapshots.clear();
    };

    return {observe, clearChat, clearAll};
}

function createConversationMessageWatcher(
    entry: CachedConversationHandle,
    observe: (chatId: string, mvm: any, allowEmit?: boolean) => void,
    isHydrated: () => boolean,
) {
    const unwatchBundle = (mb: any) => {
        const unsub = entry.msgUnsubs.get(mb);
        if (!unsub) return;
        entry.msgUnsubs.delete(mb);
        try {
            unsub();
        } catch {
            // ignore unsubscribe failure
        }
    };

    const watchBundle = async (mb: any, allowInitialEmit: boolean) => {
        if (entry.closed || !mb || entry.msgUnsubs.has(mb)) return;
        entry.msgUnsubs.set(mb, () => undefined);
        try {
            const mvmStore = await mb.viewModelStore;
            if (entry.closed || !entry.msgUnsubs.has(mb)) return;
            if (typeof mvmStore?.subscribe === 'function') {
                let isInitial = true;
                const unsub = mvmStore.subscribe((mvm: any) => {
                    const allowEmit = isInitial ? allowInitialEmit && isHydrated() : isHydrated();
                    isInitial = false;
                    observe(entry.chatId, mvm, allowEmit);
                });
                if (entry.closed || !entry.msgUnsubs.has(mb)) {
                    try {
                        unsub();
                    } catch {
                        // ignore
                    }
                    return;
                }
                entry.msgUnsubs.set(mb, unsub);
            } else {
                entry.msgUnsubs.delete(mb);
            }
        } catch {
            if (entry.msgUnsubs.has(mb)) {
                entry.msgUnsubs.delete(mb);
            }
        }
    };

    const attach = async (msgSetStore: any) => {
        if (!msgSetStore || entry.closed) return;
        if (typeof msgSetStore.delta?.subscribe === 'function') {
            try {
                entry.unsubMsgDelta = msgSetStore.delta.subscribe((ev: any) => {
                    if (entry.closed || !Array.isArray(ev)) return;
                    const deltaType = ev[0];
                    const items = Array.isArray(ev[1]) ? ev[1] : [];
                    if (deltaType === 0 /* DeltaUpdateType.ADDED */) {
                        const allowInitialEmit = entry.initialHydrationDone;
                        for (const mb of items) {
                            void watchBundle(mb, allowInitialEmit);
                        }
                    } else if (deltaType === 1 /* DeltaUpdateType.DELETED */) {
                        for (const mb of items) {
                            unwatchBundle(mb);
                        }
                    } else if (deltaType === 2 /* DeltaUpdateType.CLEARED */) {
                        for (const mb of Array.from(entry.msgUnsubs.keys())) {
                            unwatchBundle(mb);
                        }
                    }
                });
            } catch {
                // ignore delta subscribe failure
            }
        }
        if (typeof msgSetStore.get === 'function') {
            try {
                const initialBundles = Array.from((await msgSetStore.get()) as Iterable<any>);
                for (const mb of initialBundles) {
                    void watchBundle(mb, false);
                }
            } catch {
                // ignore initial get failure
            }
        }
    };

    const cleanup = () => {
        entry.closed = true;
        try {
            entry.unsubMsgDelta?.();
        } catch {
            // ignore
        }
        entry.unsubMsgDelta = undefined;
        try {
            entry.unsubMsgs?.();
        } catch {
            // ignore
        }
        entry.unsubMsgs = undefined;
        try {
            entry.unsubVm?.();
        } catch {
            // ignore
        }
        entry.unsubVm = undefined;
        for (const mb of Array.from(entry.msgUnsubs.keys())) {
            unwatchBundle(mb);
        }
    };

    return {attach, watchBundle, unwatchBundle, cleanup};
}

async function normalizeMessageVm(chatId: string, mvm: any): Promise<Record<string, unknown>> {
    if (mvm.type === 'regular-message') {
        const sender = mvm.sender;
        const normalizedSender =
            sender?.type === 'self'
                ? {
                      type: 'self',
                      identity: sender.identity,
                      name: sender.name || sender.nickname || 'Me',
                      color: sender.color,
                      initials: sender.initials,
                  }
                : {
                      type: 'contact',
                      identity: sender?.identity,
                      name: sender?.name || sender?.identity || 'Unknown',
                      color: sender?.color,
                      initials: sender?.initials,
                  };

        const st = mvm.status || {};
        const status: Record<string, string> = {
            createdAt: toIso(st.created?.at) ?? new Date(0).toISOString(),
        };
        if (st.received?.at) status.receivedAt = toIso(st.received.at)!;
        if (st.sent?.at) status.sentAt = toIso(st.sent.at)!;
        if (st.delivered?.at) status.deliveredAt = toIso(st.delivered.at)!;
        if (st.read?.at) status.readAt = toIso(st.read.at)!;
        if (st.edited?.at) status.editedAt = toIso(st.edited.at)!;
        if (st.deleted?.at) status.deletedAt = toIso(st.deleted.at)!;
        if (st.error?.at) status.errorAt = toIso(st.error.at)!;

        const file = mvm.file
            ? {
                  type: mvm.file.type,
                  name: mvm.file.name?.raw || mvm.file.name?.default || 'file',
                  mediaType: mvm.file.mediaType || 'application/octet-stream',
                  sizeInBytes: Number(mvm.file.sizeInBytes ?? 0),
                  syncState: String(mvm.file.sync?.state ?? 'unknown'),
                  ...(mvm.file.duration !== undefined ? {duration: Number(mvm.file.duration)} : {}),
                  ...(mvm.file.imageRenderingType === 'sticker' ? {renderingType: 'sticker'} : {}),
              }
            : undefined;

        const reactions = normalizeReactions(mvm.emojiReactions);
        const quote = await normalizeQuote(mvm.quote);
        const history = normalizeEditHistory(mvm.history);
        const mentions = normalizeMentions(mvm.text?.mentions);
        const poll = normalizePollData(mvm.pollData);

        return {
            id: String(mvm.id),
            chatId,
            ordinal: Number(mvm.ordinal ?? 0),
            kind: 'regular',
            direction: mvm.direction === 'outbound' ? 'outbound' : 'inbound',
            sender: normalizedSender,
            ...(typeof mvm.text?.raw === 'string' ? {text: mvm.text.raw} : {}),
            status,
            ...(file ? {file} : {}),
            ...(reactions ? {reactions} : {}),
            ...(quote ? {quote, ...(typeof quote.id === 'string' ? {quotedMessageId: quote.id} : {})} : {}),
            ...(history ? {history} : {}),
            ...(mentions ? {mentions} : {}),
            ...(poll ? {poll} : {}),
        };
    }

    if (mvm.type === 'deleted-message') {
        return {
            id: String(mvm.id),
            chatId,
            ordinal: Number(mvm.ordinal ?? 0),
            kind: 'deleted',
            direction: mvm.direction === 'outbound' ? 'outbound' : 'inbound',
            sender: {type: 'system', name: 'Deleted'},
            status: {
                createdAt: toIso(mvm.status?.created?.at) ?? new Date(0).toISOString(),
                ...(mvm.status?.deleted?.at ? {deletedAt: toIso(mvm.status.deleted.at)!} : {}),
            },
        };
    }

    return {
        id: String(mvm.id),
        chatId,
        ordinal: Number(mvm.ordinal ?? 0),
        kind: 'status',
        direction: 'status',
        sender: {type: 'system', name: 'System'},
        text: `[Status] ${String(mvm.status?.type ?? 'update')}`,
        status: {createdAt: toIso(mvm.created?.at) ?? new Date(0).toISOString()},
    };
}

function rphBytesToEmojis(rph: Uint8Array): string[] {
    return Array.from(rph.slice(0, 3)).map((b) => {
        const cps = EMOJI_LIST[b % EMOJI_LIST.length]!;
        return String.fromCodePoint(...cps.map((hex) => parseInt(hex, 16)));
    });
}

function writePairStateAtomic(appPath: string, state: Record<string, unknown>): void {
    const tmp = path.join(appPath, 'pair-state.json.tmp');
    const dst = path.join(appPath, 'pair-state.json');
    fs.writeFileSync(tmp, JSON.stringify({...state, updatedAt: new Date().toISOString()}, null, 2), {mode: 0o600});
    fs.renameSync(tmp, dst);
}

export interface PairProfileOptions extends AdapterOptions {
    readonly settleMs?: number;
}

export async function pairThreemaProfile(options: PairProfileOptions): Promise<{
    readonly d2mDeviceId: string;
    readonly cspDeviceId: string;
    readonly profileDir: string;
}> {
    const appPath = path.resolve(options.profileDir);
    const wasmPath = path.resolve(options.wasmPath);
    fs.mkdirSync(appPath, {recursive: true, mode: 0o700});

    setAssertFailLogger((err) => console.error('[threema-adapter ASSERT]', err));
    const logging: LoggerFactory = TagLogger.unstyled(CONSOLE_LOGGER, 'dreimal');
    const log = logging.logger('pair');

    if (!wasmInitialized) {
        const wasmBytes = fs.readFileSync(wasmPath);
        await initLibthreema({module_or_path: wasmBytes});
        const libLog = logging.logger('libthreema');
        libthreema.init(
            {handle: (info: string) => libLog.error('PANIC!', info)},
            {
                debug: libLog.debug.bind(libLog),
                info: libLog.info.bind(libLog),
                warn: libLog.warn.bind(libLog),
                error: libLog.error.bind(libLog),
            },
            options.logLevel ?? 'warn',
        );
        wasmInitialized = true;
    }

    const factories: FactoriesForBackend = {
        hasIdentity: () => getIsAnyKeyStorageFilePresent(appPath),
        logging: (rootTag: string) => TagLogger.unstyled(CONSOLE_LOGGER, rootTag),
        keyStorage: (services: ServicesForKeyStorageFactory, logger: Logger) => {
            const ksPath = getKeyStoragePath(appPath);
            fs.mkdirSync(path.dirname(ksPath), {recursive: true, ...directoryModeInternalObjectIfPosix()});
            return new FileSystemKeyStorage(services, logger, appPath);
        },
        fileStorage: (services: ServicesForFileStorageFactory, logger: Logger) => {
            const p = path.join(appPath, ...STATIC_CONFIG.FILE_STORAGE_PATH);
            fs.mkdirSync(p, {recursive: true, ...directoryModeInternalObjectIfPosix()});
            return new FileSystemFileStorage(services, logger, p);
        },
        tempFileStorage: (logger: Logger) => {
            const p = path.join(appPath, 'temp');
            fs.mkdirSync(p, {recursive: true, ...directoryModeInternalObjectIfPosix()});
            return new TempFileSystemFileStorage(logger, p);
        },
        compressor: () => new ZlibCompressor(),
        db: (
            services: ServicesForDatabaseFactory,
            logger: Logger,
            migrationSupplementaryInformation: DbMigrationSupplements,
            key: RawDatabaseKey,
            shouldExist: boolean,
        ) => {
            const dbPath = path.join(appPath, ...services.config.DATABASE_PATH);
            fs.mkdirSync(path.dirname(dbPath), {recursive: true, mode: 0o700});
            if (!shouldExist) {
                fs.rmSync(dbPath, {force: true});
            }
            const backend = SqliteDatabaseBackend.create(logger, migrationSupplementaryInformation, dbPath, key);
            backend.runMigrations();
            backend.checkIntegrity();
            return backend;
        },
    };

    assert(!factories.hasIdentity(), `Profile already paired in profileDir=${appPath}`);

    if (import.meta.env.BUILD_ENVIRONMENT !== 'onprem') {
        const rawPins = import.meta.env.TLS_CERTIFICATE_PINS;
        assert(Array.isArray(rawPins) && rawPins.length > 0, 'Build-time TLS_CERTIFICATE_PINS missing');
        const staticPins: DomainCertificatePin[] = rawPins.map(({fqdn, matchMode, spkis}) => ({
            fqdn,
            matchMode,
            spkis: spkis.map(({algorithm, value}) => ({
                algorithm,
                value: ensureSpkiValue(new Uint8Array(Buffer.from(value, 'base64'))),
            })),
        }));
        options.onUpdatePublicKeyPins(staticPins);
    }

    const endpoint = createEndpointService({logging});
    const electronImpl = makeStubProxy<IFrontendElectronService>('electron', {
        updatePublicKeyPins: async (pins) => options.onUpdatePublicKeyPins(pins),
        getRemoteSecretLaunchParameter: () => undefined,
        remoteSecretSystemSuspensionRestartParameter: () => false,
        logToFile: async () => undefined,
        beforeRestart: async () => undefined,
        signalRestartReady: async () => undefined,
        setScreenshotProtection: () => undefined,
        removeOldProfiles: () => undefined,
    });
    const mediaImpl = makeStubProxy<IFrontendMediaService>('media');
    const notificationImpl = makeStubProxy<NotificationCreator>('notification');
    const systemDialogImpl = makeStubProxy<SystemDialogService>('systemDialog');
    const webRtcImpl = makeStubProxy<WebRtcService>('webRtc');

    const epElectron = endpoint.createEndpointPair<IFrontendElectronService>();
    endpoint.exposeProxy(electronImpl, epElectron.local, logging.logger('com.electron'));
    const epMedia = endpoint.createEndpointPair<IFrontendMediaService>();
    endpoint.exposeProxy(mediaImpl, epMedia.local, logging.logger('com.media'));
    const epNotif = endpoint.createEndpointPair<NotificationCreator>();
    endpoint.exposeProxy(notificationImpl, epNotif.local, logging.logger('com.notif'));
    const epDialog = endpoint.createEndpointPair<SystemDialogService>();
    endpoint.exposeProxy(systemDialogImpl, epDialog.local, logging.logger('com.dialog'));
    const epWebRtc = endpoint.createEndpointPair<WebRtcService>();
    endpoint.exposeProxy(webRtcImpl, epWebRtc.local, logging.logger('com.webrtc'));

    const backendInit: BackendInit = {
        electronEndpoint: epElectron.remote,
        mediaEndpoint: epMedia.remote,
        notificationEndpoint: epNotif.remote,
        systemDialogEndpoint: epDialog.remote,
        webRtcEndpoint: epWebRtc.remote,
        systemInfo: {
            os: 'linux',
            arch: process.arch,
            osVersion: os.version(),
            osRelease: os.release(),
            locale: 'de_DE.UTF-8',
            isSafeStorageAvailable: false,
        },
    };

    const linkingStore = new WritableStore<LinkingState>({state: 'initializing'});
    const userPassword = new ResolvablePromise<string>({uncaught: 'default'});
    const oldProfilePassword = new ReusablePromise<string | undefined>();
    const continueWithoutRestoring = new ResolvablePromise<void>({uncaught: 'default'});
    const oppfConfig = new ResolvablePromise<OppfFetchConfig>({uncaught: 'default'});

    const setupObj: DeviceLinkingSetup = {
        [TRANSFER_HANDLER]: PROXY_HANDLER,
        linkingState: {
            [TRANSFER_HANDLER]: PROXY_HANDLER,
            store: linkingStore,
            updateState: (st: LinkingState) => {
                linkingStore.set(st);
                if (st.state === 'waiting-for-handshake') {
                    QRCode.toString(st.joinUri, {
                        type: 'svg',
                        margin: 2,
                        width: 320,
                        errorCorrectionLevel: 'M',
                    })
                        .then((svg) => {
                            const svgPath = path.join(appPath, 'join-qr.svg');
                            fs.writeFileSync(svgPath, svg, {mode: 0o600});
                            writePairStateAtomic(appPath, {phase: 'waiting-for-handshake', svgPath});
                            console.info(`PAIRING_QR_READY svg=${svgPath}`);
                        })
                        .catch((err) => log.error('QR generation failed:', err));
                } else if (st.state === 'nominated') {
                    const emojis = rphBytesToEmojis(st.rph);
                    writePairStateAtomic(appPath, {phase: 'nominated', emojis});
                    console.info(`PAIRING_NOMINATED emojis=${emojis.join(' ')}`);
                } else if (st.state === 'waiting-for-password') {
                    writePairStateAtomic(appPath, {phase: 'waiting-for-password'});
                    console.info('PAIRING_PASSWORD_RESOLVING');
                    userPassword.resolve(options.password);
                } else {
                    writePairStateAtomic(appPath, {phase: st.state});
                    console.info(`PAIRING_STATE state=${st.state}`);
                }
            },
        },
        userPassword,
        oldProfilePassword,
        continueWithoutRestoring,
        oppfConfig,
    };

    const epLinking = endpoint.createEndpointPair<DeviceLinkingSetup>();
    endpoint.exposeProxy(setupObj, epLinking.local, logging.logger('com.linking'));

    const handleEndpoint = await Backend.createFromDeviceJoin(
        backendInit,
        factories,
        {endpoint, logging},
        epLinking.remote,
        false,
    );
    const handle: any = endpoint.wrap<BackendHandle>(handleEndpoint, logging.logger('com.backend'));
    const deviceIds = await handle.deviceIds;
    const d2mDeviceId = String(deviceIds.d2mDeviceId);
    const cspDeviceId = String(deviceIds.cspDeviceId);
    writePairStateAtomic(appPath, {phase: 'paired', d2mDeviceId, cspDeviceId});
    console.info(`PAIRING_COMPLETE d2m=${d2mDeviceId} csp=${cspDeviceId}`);

    // Allow initial contact/group reflection queue to settle cleanly before exiting
    await new Promise((r) => setTimeout(r, options.settleMs ?? 5000));
    try {
        fs.rmSync(path.join(appPath, 'join-qr.svg'), {force: true});
    } catch {
        // ignore
    }
    return {d2mDeviceId, cspDeviceId, profileDir: appPath};
}

export async function createThreemaBackendAdapter(options: AdapterOptions) {
    const appPath = path.resolve(options.profileDir);
    const wasmPath = path.resolve(options.wasmPath);
    fs.mkdirSync(appPath, {recursive: true, mode: 0o700});

    setAssertFailLogger((err) => console.error('[threema-adapter ASSERT]', err));

    const logging: LoggerFactory = TagLogger.unstyled(CONSOLE_LOGGER, 'dreimal');
    const log = logging.logger('adapter');

    if (!wasmInitialized) {
        const wasmBytes = fs.readFileSync(wasmPath);
        await initLibthreema({module_or_path: wasmBytes});
        const libLog = logging.logger('libthreema');
        libthreema.init(
            {handle: (info: string) => libLog.error('PANIC!', info)},
            {
                debug: libLog.debug.bind(libLog),
                info: libLog.info.bind(libLog),
                warn: libLog.warn.bind(libLog),
                error: libLog.error.bind(libLog),
            },
            options.logLevel ?? 'warn',
        );
        wasmInitialized = true;
    }

    const factories: FactoriesForBackend = {
        hasIdentity: () => getIsAnyKeyStorageFilePresent(appPath),
        logging: (rootTag: string) => TagLogger.unstyled(CONSOLE_LOGGER, rootTag),
        keyStorage: (services: ServicesForKeyStorageFactory, logger: Logger) => {
            const ksPath = getKeyStoragePath(appPath);
            fs.mkdirSync(path.dirname(ksPath), {
                recursive: true,
                ...directoryModeInternalObjectIfPosix(),
            });
            return new FileSystemKeyStorage(services, logger, appPath);
        },
        fileStorage: (services: ServicesForFileStorageFactory, logger: Logger) => {
            const p = path.join(appPath, ...STATIC_CONFIG.FILE_STORAGE_PATH);
            fs.mkdirSync(p, {recursive: true, ...directoryModeInternalObjectIfPosix()});
            return new FileSystemFileStorage(services, logger, p);
        },
        tempFileStorage: (logger: Logger) => {
            const p = path.join(appPath, 'temp');
            fs.mkdirSync(p, {recursive: true, ...directoryModeInternalObjectIfPosix()});
            return new TempFileSystemFileStorage(logger, p);
        },
        compressor: () => new ZlibCompressor(),
        db: (
            services: ServicesForDatabaseFactory,
            logger: Logger,
            migrationSupplementaryInformation: DbMigrationSupplements,
            key: RawDatabaseKey,
            shouldExist: boolean,
        ) => {
            const dbPath = path.join(appPath, ...services.config.DATABASE_PATH);
            fs.mkdirSync(path.dirname(dbPath), {recursive: true, mode: 0o700});
            if (!shouldExist) {
                fs.rmSync(dbPath, {force: true});
            }
            const backend = SqliteDatabaseBackend.create(
                logger,
                migrationSupplementaryInformation,
                dbPath,
                key,
            );
            backend.runMigrations();
            backend.checkIntegrity();
            return backend;
        },
    };

    assert(factories.hasIdentity(), `No keystorage.bin found in profileDir=${appPath}`);

    // Load official build-time consumer SPKI pins BEFORE Backend creates any network sockets
    if (import.meta.env.BUILD_ENVIRONMENT !== 'onprem') {
        const rawPins = import.meta.env.TLS_CERTIFICATE_PINS;
        assert(
            Array.isArray(rawPins) && rawPins.length > 0,
            'Build-time TLS_CERTIFICATE_PINS missing in consumer build',
        );
        const staticPins: DomainCertificatePin[] = rawPins.map(({fqdn, matchMode, spkis}) => ({
            fqdn,
            matchMode,
            spkis: spkis.map(({algorithm, value}) => ({
                algorithm,
                value: ensureSpkiValue(new Uint8Array(Buffer.from(value, 'base64'))),
            })),
        }));
        const pinsOk = options.onUpdatePublicKeyPins(staticPins);
        log.info(`Loaded ${staticPins.length} build-time consumer SPKI pin groups (cachedValid=${pinsOk})`);
    }

    const listeners = new Set<(ev: Record<string, unknown>) => void>();
    const emit = (ev: Record<string, unknown>) => {
        for (const fn of listeners) {
            try {
                fn(ev);
            } catch (err) {
                log.error('Event listener threw:', err);
            }
        }
    };

    let runtimeState: 'starting' | 'connecting' | 'ready' | 'degraded' | 'stopped' = 'starting';
    let readyResolve: (() => void) | undefined;
    const readyPromise = new Promise<void>((resolve) => {
        readyResolve = resolve;
    });

    const endpoint = createEndpointService({logging});

    const electronImpl = makeStubProxy<IFrontendElectronService>('electron', {
        updatePublicKeyPins: async (pins) => {
            const valid = options.onUpdatePublicKeyPins(pins);
            log.info(`SPKI pins updated: groups=${pins?.length ?? 0} cachedValid=${valid}`);
            return valid;
        },
        getRemoteSecretLaunchParameter: () => undefined,
        remoteSecretSystemSuspensionRestartParameter: () => false,
        logToFile: async () => undefined,
        registerInvalidCertificatePins: () => {
            log.error('INVALID CERTIFICATE PINS SIGNALLED!');
            runtimeState = 'degraded';
            emit({type: 'connection.state', chatId: null, payload: {state: 'degraded', reason: 'invalid_certificate_pins'}});
        },
        beforeRestart: async () => undefined,
        signalRestartReady: async () => undefined,
        setScreenshotProtection: () => undefined,
        removeOldProfiles: () => undefined,
    });

    const mediaImpl = makeStubProxy<IFrontendMediaService>('media');
    // Conversation list ViewModel subscriptions are the single authoritative source
    // for message.received / conversation.updated events (avoids duplicate events with notifications).
    const notificationImpl = makeStubProxy<NotificationCreator>('notification', {
        create: () => undefined,
        update: () => undefined,
    });
    const systemDialogImpl = makeStubProxy<SystemDialogService>('systemDialog');
    const webRtcImpl = makeStubProxy<WebRtcService>('webRtc');

    const epElectron = endpoint.createEndpointPair<IFrontendElectronService>();
    endpoint.exposeProxy(electronImpl, epElectron.local, logging.logger('com.electron'));
    const epMedia = endpoint.createEndpointPair<IFrontendMediaService>();
    endpoint.exposeProxy(mediaImpl, epMedia.local, logging.logger('com.media'));
    const epNotif = endpoint.createEndpointPair<NotificationCreator>();
    endpoint.exposeProxy(notificationImpl, epNotif.local, logging.logger('com.notif'));
    const epDialog = endpoint.createEndpointPair<SystemDialogService>();
    endpoint.exposeProxy(systemDialogImpl, epDialog.local, logging.logger('com.dialog'));
    const epWebRtc = endpoint.createEndpointPair<WebRtcService>();
    endpoint.exposeProxy(webRtcImpl, epWebRtc.local, logging.logger('com.webrtc'));

    const systemInfo: SystemInfo = {
        os: 'linux',
        arch: process.arch,
        osVersion: os.version(),
        osRelease: os.release(),
        locale: 'de_DE.UTF-8',
        isSafeStorageAvailable: false,
    };

    const backendInit: BackendInit = {
        electronEndpoint: epElectron.remote,
        mediaEndpoint: epMedia.remote,
        notificationEndpoint: epNotif.remote,
        systemDialogEndpoint: epDialog.remote,
        webRtcEndpoint: epWebRtc.remote,
        systemInfo,
    };

    const loadingStore = new WritableStore<LoadingState>({state: 'pending'});
    const loadingSetup: LoadingStateSetup = {
        [TRANSFER_HANDLER]: PROXY_HANDLER,
        loadingState: {
            [TRANSFER_HANDLER]: PROXY_HANDLER,
            store: loadingStore,
            updateState: (st: LoadingState) => {
                loadingStore.set(st);
                if (st.state === 'ready') {
                    runtimeState = 'ready';
                    readyResolve?.();
                    emit({type: 'connection.state', chatId: null, payload: {state: 'ready'}});
                } else if (st.state === 'pending') {
                    runtimeState = 'connecting';
                } else {
                    runtimeState = 'degraded';
                    emit({type: 'connection.state', chatId: null, payload: {state: 'degraded', loadingState: st}});
                }
            },
        },
    };
    const epLoading = endpoint.createEndpointPair<LoadingStateSetup>();
    endpoint.exposeProxy(loadingSetup, epLoading.local, logging.logger('com.loading'));

    const epRecovery = endpoint.createEndpointPair<CertificatePinRecoveryHandle>();
    const handleEndpoint = await Backend.createFromKeyStorage(
        backendInit,
        factories,
        {endpoint, logging},
        options.password,
        epLoading.remote,
        epRecovery.remote,
    );
    const handle: any = endpoint.wrap<BackendHandle>(handleEndpoint, logging.logger('com.backend'));

    // Wait for initial Backend ready signal (with bounded timeout)
    const readyTimeoutMs = options.readyTimeoutMs ?? 45_000;
    await Promise.race([
        readyPromise,
        new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error(`Threema backend did not become ready within ${readyTimeoutMs}ms`)), readyTimeoutMs),
        ),
    ]);

    const deviceIds = await handle.deviceIds;
    const d2mDeviceId = String(deviceIds.d2mDeviceId);
    const cspDeviceId = String(deviceIds.cspDeviceId);

    // Live conversation index backed by active ViewModel subscriptions
    const convIndex = new Map<string, IndexedConversation>();
    const openConversations = new Map<string, CachedConversationHandle>();
    const openingConversations = new Map<string, Promise<CachedConversationHandle | null>>();
    const avatarCache = new Map<string, {bytes: Uint8Array | null; mediaType: string; fetchedAt: number}>();
    const AVATAR_CACHE_TTL_MS = 5 * 60 * 1000;
    const MAX_OPEN_CONVERSATIONS = 32;
    let hydrated = false;
    let convListDirty = true;
    let sortedConversationsCache: Array<Record<string, unknown>> = [];
    const mutationTracker = createMessageMutationTracker(emit, () => hydrated);
    const cleanupOpenConversation = (entry: CachedConversationHandle | undefined) => {
        if (!entry) return;
        createConversationMessageWatcher(entry, mutationTracker.observe, () => hydrated).cleanup();
    };

    const waitForStoreCondition = async (
        store: any,
        predicate: (val: any) => boolean,
        timeoutMs: number,
    ): Promise<void> => {
        if (!store || typeof store.get !== 'function') return;
        try {
            const cur = await store.get();
            if (predicate(cur)) return;
        } catch {
            // fall through to subscription wait
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let unsub: (() => void) | undefined;

        const cleanup = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            const fn = unsub;
            unsub = undefined;
            try {
                fn?.();
            } catch {
                // ignore unsubscribe error
            }
        };

        await new Promise<void>((resolve) => {
            const done = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            };

            if (typeof store.subscribe === 'function') {
                try {
                    unsub = store.subscribe((val: any) => {
                        try {
                            if (predicate(val)) done();
                        } catch {
                            // ignore predicate error
                        }
                    });
                } catch {
                    // ignore subscribe error
                }
            }

            if (settled) {
                cleanup();
                return;
            }

            timer = setTimeout(done, timeoutMs);
        });
    };

    const startWatchingSetAdded = (msgSetStore: any) => {
        let added = false;
        let waiter: (() => void) | undefined;
        let unsub: (() => void) | undefined;

        const cleanup = () => {
            const fn = unsub;
            unsub = undefined;
            try {
                fn?.();
            } catch {
                // ignore
            }
        };

        const markAdded = () => {
            if (added) return;
            added = true;
            const w = waiter;
            waiter = undefined;
            w?.();
        };

        if (typeof msgSetStore?.delta?.subscribe === 'function') {
            try {
                unsub = msgSetStore.delta.subscribe((ev: any) => {
                    // DeltaUpdateType.ADDED === 0
                    if (Array.isArray(ev) && ev[0] === 0 && Array.isArray(ev[1]) && ev[1].length > 0) {
                        markAdded();
                    }
                });
            } catch {
                // ignore
            }
        } else if (typeof msgSetStore?.subscribe === 'function') {
            let initialCall = true;
            try {
                unsub = msgSetStore.subscribe(() => {
                    if (initialCall) return;
                    markAdded();
                });
            } catch {
                // ignore
            }
            initialCall = false;
        }

        const wait = async (timeoutMs: number): Promise<void> => {
            try {
                if (added) return;
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(() => {
                        waiter = undefined;
                        resolve();
                    }, timeoutMs);
                    waiter = () => {
                        clearTimeout(timer);
                        waiter = undefined;
                        resolve();
                    };
                });
            } finally {
                cleanup();
            }
        };

        return {wait, cancel: cleanup};
    };

    const startWatchingNewLastMessageId = (vmStore: any, prevLastId: string | undefined) => {
        let resolvedId: string | undefined;
        let waiter: ((id: string) => void) | undefined;
        let unsub: (() => void) | undefined;

        const cleanup = () => {
            const fn = unsub;
            unsub = undefined;
            try {
                fn?.();
            } catch {
                // ignore
            }
        };

        const checkVm = (vm: any) => {
            const curId = vm?.lastMessage?.id !== undefined ? String(vm.lastMessage.id) : undefined;
            if (curId && curId !== prevLastId && !resolvedId) {
                resolvedId = curId;
                const w = waiter;
                waiter = undefined;
                w?.(curId);
            }
        };

        if (typeof vmStore?.subscribe === 'function') {
            try {
                unsub = vmStore.subscribe((vm: any) => checkVm(vm));
            } catch {
                // ignore subscribe error
            }
        }

        const wait = async (timeoutMs: number): Promise<string | undefined> => {
            try {
                if (resolvedId) return resolvedId;
                checkVm(await vmStore.get());
                if (resolvedId) return resolvedId;

                return await new Promise<string | undefined>((resolve) => {
                    const timer = setTimeout(() => {
                        waiter = undefined;
                        resolve(resolvedId);
                    }, timeoutMs);
                    waiter = (id: string) => {
                        clearTimeout(timer);
                        waiter = undefined;
                        resolve(id);
                    };
                });
            } finally {
                cleanup();
            }
        };

        return {wait, cancel: cleanup};
    };

    const loadAvatarForLookup = async (
        chatId: string,
        lookup: DbReceiverLookup,
    ): Promise<{bytes: Uint8Array; mediaType: string} | null> => {
        const cached = avatarCache.get(chatId);
        if (cached && Date.now() - cached.fetchedAt < AVATAR_CACHE_TTL_MS) {
            return cached.bytes ? {bytes: cached.bytes, mediaType: cached.mediaType} : null;
        }
        try {
            let ppStore: any;
            if (lookup.type === ReceiverType.CONTACT) {
                const contactStore = await handle.model.contacts.getByUid(lookup.uid);
                if (contactStore !== undefined) {
                    const contactVal = await contactStore.get();
                    ppStore = await contactVal?.controller?.profilePicture;
                }
            } else if (lookup.type === ReceiverType.GROUP) {
                ppStore = await handle.model.groups.getProfilePicture(lookup.uid);
            }
            if (!ppStore) {
                avatarCache.set(chatId, {bytes: null, mediaType: 'image/jpeg', fetchedAt: Date.now()});
                return null;
            }
            const ppVal = await ppStore.get();
            const pic = ppVal?.view?.picture as Uint8Array | undefined;
            if (!pic || pic.length === 0) {
                avatarCache.set(chatId, {bytes: null, mediaType: 'image/jpeg', fetchedAt: Date.now()});
                return null;
            }
            const bytes = Uint8Array.from(pic);
            const mediaType = detectImageMediaType(bytes);
            avatarCache.set(chatId, {bytes, mediaType, fetchedAt: Date.now()});
            return {bytes, mediaType};
        } catch {
            avatarCache.set(chatId, {bytes: null, mediaType: 'image/jpeg', fetchedAt: Date.now()});
            return null;
        }
    };

    const buildSummary = async (itemVm: any): Promise<Record<string, unknown>> => {
        const chatId = deriveChatId(itemVm);
        const receiver = itemVm.receiver;
        const [av, mvm] = await Promise.all([
            receiver?.lookup ? loadAvatarForLookup(chatId, receiver.lookup) : Promise.resolve(null),
            itemVm.lastMessage
                ? Promise.resolve(itemVm.lastMessage.viewModelStore.get()).catch(() => undefined)
                : Promise.resolve(undefined),
        ]);
        const hasAvatar = av !== null;
        let lastPreview: string | undefined;
        let lastMessage: AdapterLastMessageSummary | undefined;
        let lastDir: 'inbound' | 'outbound' | 'status' | undefined;
        let lastStatus: OutboundDeliveryStatus | undefined;
        let lastMsgId: string | undefined;
        if (mvm) {
            const p = previewFromMessageVm(mvm);
            lastPreview = p.preview;
            lastMessage = p.lastMessage;
            lastDir = p.direction;
            lastStatus = p.status;
            lastMsgId = p.id;
        }
        let firstUnreadMessageId: string | undefined;
        const unreadCount = Number(itemVm.unreadMessageCount ?? 0);
        if (unreadCount > 0 && receiver?.lookup) {
            try {
                const convStore = await handle.model.conversations.getForReceiver(receiver.lookup);
                const convVal = convStore ? await convStore.get() : undefined;
                const firstUnread = convVal?.controller ? await convVal.controller.getFirstUnreadMessageId() : undefined;
                if (firstUnread !== undefined) firstUnreadMessageId = String(firstUnread);
            } catch {
                // ignore
            }
        }
        const isGroup = receiver?.type === 'group';
        let memberCount: number | undefined;
        if (isGroup && Array.isArray(receiver.members)) {
            const seen = new Set<string>();
            for (const m of receiver.members) {
                const key = typeof m?.identity === 'string' && m.identity ? m.identity : String(m?.id ?? '');
                if (key) seen.add(key);
            }
            if (receiver.creator && !receiver.isLeft) {
                const ck =
                    typeof receiver.creator.identity === 'string' && receiver.creator.identity
                        ? receiver.creator.identity
                        : String(receiver.creator.id ?? '');
                if (ck) seen.add(ck);
            }
            memberCount = seen.size > 0 ? seen.size : receiver.members.length;
        }
        return {
            chatId,
            type: isGroup ? 'group' : receiver?.type === 'distribution-list' ? 'distribution-list' : 'contact',
            ...(receiver?.type === 'contact' && receiver.identity ? {identity: receiver.identity} : {}),
            displayName: String(receiver?.name || receiver?.identity || chatId),
            ...(receiver?.initials ? {initials: String(receiver.initials)} : {}),
            ...(receiver?.color ? {color: String(receiver.color)} : {}),
            hasAvatar,
            ...(receiver?.verification?.level !== undefined ? {verificationLevel: String(receiver.verification.level)} : {}),
            ...(isGroup ? {isLeft: Boolean(receiver.isLeft)} : {}),
            ...(receiver?.isDisabled !== undefined ? {isDisabled: Boolean(receiver.isDisabled)} : {}),
            ...(memberCount !== undefined ? {memberCount} : {}),
            unreadCount,
            ...(firstUnreadMessageId ? {firstUnreadMessageId} : {}),
            totalMessageCount: Number(itemVm.totalMessageCount ?? 0),
            pinned: itemVm.visibility === ConversationVisibility.PINNED,
            archived: itemVm.visibility === ConversationVisibility.ARCHIVED,
            isTyping: Boolean(itemVm.isTyping),
            ...(lastPreview !== undefined ? {lastMessagePreview: lastPreview} : {}),
            ...(lastMessage !== undefined ? {lastMessage} : {}),
            ...(lastDir !== undefined ? {lastMessageDirection: lastDir} : {}),
            ...(lastStatus !== undefined ? {lastMessageStatus: lastStatus} : {}),
            ...(itemVm.lastUpdate ? {lastActivityAt: toIso(itemVm.lastUpdate)} : {}),
            _lastMsgId: lastMsgId,
            _lastMvm: mvm,
        };
    };

    const syncLastMessageSub = async (entry: IndexedConversation, itemBundle: any, itemVm: any, lastMsgId?: string) => {
        if (!itemVm?.lastMessage || !lastMsgId) {
            entry.unsubLastMsg?.();
            entry.unsubLastMsg = undefined;
            entry.subscribedLastMsgId = undefined;
            entry.subscribedLastMsgBundle = undefined;
            return;
        }
        if (
            entry.subscribedLastMsgId === lastMsgId &&
            entry.subscribedLastMsgBundle === itemVm.lastMessage &&
            entry.unsubLastMsg
        ) {
            return;
        }
        entry.unsubLastMsg?.();
        entry.unsubLastMsg = undefined;
        entry.subscribedLastMsgId = lastMsgId;
        entry.subscribedLastMsgBundle = itemVm.lastMessage;
        try {
            const msgVmStore = await itemVm.lastMessage.viewModelStore;
            if (typeof msgVmStore?.subscribe === 'function') {
                entry.unsubLastMsg = msgVmStore.subscribe((updatedMvm: any) => {
                    const p = previewFromMessageVm(updatedMvm);
                    if (p.id && p.id === entry.lastSeenMsgId) {
                        const nextStatus = p.status;
                        const prevLastMsg = entry.summary.lastMessage as AdapterLastMessageSummary | undefined;
                        const previewChanged =
                            (p.preview !== undefined && p.preview !== entry.summary.lastMessagePreview) ||
                            p.lastMessage?.kind !== prevLastMsg?.kind;
                        if (previewChanged) {
                            entry.summary = {
                                ...entry.summary,
                                ...(p.preview !== undefined ? {lastMessagePreview: p.preview} : {}),
                                ...(p.lastMessage !== undefined ? {lastMessage: p.lastMessage} : {}),
                            };
                            convListDirty = true;
                        }
                        if (nextStatus && nextStatus !== entry.lastSeenMsgStatus) {
                            entry.lastSeenMsgStatus = nextStatus;
                            entry.summary = {
                                ...entry.summary,
                                lastMessageStatus: nextStatus,
                            };
                            convListDirty = true;
                        }
                    }
                    mutationTracker.observe(entry.chatId, updatedMvm, hydrated);
                });
            }
        } catch {
            // ignore transient store subscribe error
        }
    };

    const upsertItem = async (itemBundle: any, itemVm: any) => {
        if (!itemVm || !itemVm.receiver?.lookup) return;
        const chatId = deriveChatId(itemVm);
        const rawSummary = await buildSummary(itemVm);
        const lastMsgId = rawSummary._lastMsgId as string | undefined;
        const lastMvm = rawSummary._lastMvm;
        delete rawSummary._lastMsgId;
        delete rawSummary._lastMvm;
        const lastMsgStatus = rawSummary.lastMessageStatus as string | undefined;

        const prev = convIndex.get(chatId);
        const isNewConvWithMsg = hydrated && prev === undefined && lastMsgId !== undefined;
        const changedMsg =
            isNewConvWithMsg ||
            (hydrated && lastMsgId !== undefined && prev !== undefined && prev.lastSeenMsgId !== lastMsgId);
        const changedStatus =
            hydrated &&
            !changedMsg &&
            lastMsgId !== undefined &&
            prev !== undefined &&
            prev.lastSeenMsgId === lastMsgId &&
            lastMsgStatus !== undefined &&
            prev.lastSeenMsgStatus !== lastMsgStatus;
        const changedMeta =
            hydrated &&
            !changedMsg &&
            !changedStatus &&
            prev !== undefined &&
            (Boolean(prev.summary.isTyping) !== Boolean(rawSummary.isTyping) ||
                Boolean(prev.summary.pinned) !== Boolean(rawSummary.pinned) ||
                Boolean(prev.summary.archived) !== Boolean(rawSummary.archived) ||
                Number(prev.summary.unreadCount ?? 0) !== Number(rawSummary.unreadCount ?? 0));

        let entry: IndexedConversation;
        if (prev) {
            prev.lookup = itemVm.receiver.lookup;
            prev.summary = rawSummary;
            prev.lastSeenMsgId = lastMsgId;
            prev.lastSeenMsgStatus = lastMsgStatus;
            entry = prev;
        } else {
            entry = {
                chatId,
                lookup: itemVm.receiver.lookup,
                summary: rawSummary,
                lastSeenMsgId: lastMsgId,
                lastSeenMsgStatus: lastMsgStatus,
            };
            convIndex.set(chatId, entry);
            // Subscribe to individual item updates so new messages/unread counts emit immediately
            try {
                const vmStore = await itemBundle.viewModelStore;
                if (typeof vmStore?.subscribe === 'function') {
                    entry.unsubItem = vmStore.subscribe((updatedVm: any) => {
                        void upsertItem(itemBundle, updatedVm).catch(() => undefined);
                    });
                }
            } catch {
                // ignore
            }
        }
        convListDirty = true;

        const observed = lastMvm
            ? mutationTracker.observe(chatId, lastMvm, hydrated && !changedMsg)
            : {emittedStatus: false, emittedUpdate: false};

        await syncLastMessageSub(entry, itemBundle, itemVm, lastMsgId);

        if (changedMsg) {
            const direction = rawSummary.lastMessageDirection;
            emit({
                type: direction === 'inbound' ? 'message.received' : 'conversation.updated',
                chatId,
                dedupeKey: `vm:${chatId}:${lastMsgId}`,
                payload: {
                    chatId,
                    messageId: lastMsgId,
                    direction,
                    status: lastMsgStatus,
                    preview: rawSummary.lastMessagePreview ?? '',
                    ...(rawSummary.lastMessage !== undefined ? {lastMessage: rawSummary.lastMessage} : {}),
                    unreadCount: rawSummary.unreadCount,
                    lastActivityAt: rawSummary.lastActivityAt,
                },
            });
        } else if (changedStatus && !observed.emittedStatus) {
            emit({
                type: 'message.status',
                chatId,
                dedupeKey: `st:${chatId}:${lastMsgId}:${lastMsgStatus}`,
                payload: {
                    chatId,
                    messageId: lastMsgId,
                    status: lastMsgStatus,
                },
            });
        } else if (changedMeta) {
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `meta:${chatId}:${rawSummary.isTyping ? 1 : 0}:${rawSummary.pinned ? 1 : 0}:${rawSummary.archived ? 1 : 0}:${rawSummary.unreadCount}:${Date.now()}`,
                payload: {
                    chatId,
                    isTyping: Boolean(rawSummary.isTyping),
                    pinned: Boolean(rawSummary.pinned),
                    archived: Boolean(rawSummary.archived),
                    unreadCount: Number(rawSummary.unreadCount ?? 0),
                },
            });
        }
    };

    const convListBundle = await handle.viewModel.conversationList();
    const convListVm = await convListBundle.viewModelStore.get();
    const listItemSetStore = await convListVm.listItemSetStore;

    const refreshListSet = async (items: Iterable<any>) => {
        const list = Array.from(items);
        const CONCURRENCY = 8;
        let idx = 0;
        const worker = async () => {
            while (idx < list.length) {
                const itemBundle = list[idx++];
                try {
                    const itemVm = await itemBundle.viewModelStore.get();
                    await upsertItem(itemBundle, itemVm);
                } catch {
                    // ignore individual item failure
                }
            }
        };
        const workerCount = Math.min(CONCURRENCY, list.length);
        await Promise.all(Array.from({length: workerCount}, () => worker()));
    };

    const initialItems = await listItemSetStore.get();
    await refreshListSet(initialItems);
    hydrated = true;

    let unsubListSet: (() => void) | undefined;
    if (typeof listItemSetStore.subscribe === 'function') {
        unsubListSet = listItemSetStore.subscribe((items: Iterable<any>) => {
            void refreshListSet(items).catch(() => undefined);
        });
    }

    const getOrOpenConversation = async (chatId: string): Promise<CachedConversationHandle | null> => {
        const cached = openConversations.get(chatId);
        if (cached) {
            cached.lastUsedAt = Date.now();
            return cached;
        }
        const inFlight = openingConversations.get(chatId);
        if (inFlight) {
            return inFlight;
        }
        const indexed = convIndex.get(chatId);
        if (!indexed) {
            return null;
        }

        const openPromise = (async (): Promise<CachedConversationHandle | null> => {
            // Evict LRU if over cap
            if (openConversations.size >= MAX_OPEN_CONVERSATIONS) {
                let oldestKey: string | undefined;
                let oldestTs = Infinity;
                for (const [k, v] of openConversations) {
                    if (v.lastUsedAt < oldestTs) {
                        oldestTs = v.lastUsedAt;
                        oldestKey = k;
                    }
                }
                if (oldestKey) {
                    const evicted = openConversations.get(oldestKey);
                    cleanupOpenConversation(evicted);
                    openConversations.delete(oldestKey);
                }
            }

            const bundle = await handle.viewModel.conversation(indexed.lookup);
            if (!bundle) {
                return null;
            }
            const entry: CachedConversationHandle = {
                chatId,
                bundle,
                msgUnsubs: new Map(),
                initialHydrationDone: false,
                closed: false,
                lastUsedAt: Date.now(),
            };

            // Activate lazy ConversationViewModelStore & messageSetStore and watch individual
            // message ViewModels so remote/synced reactions, edits, deletes, poll updates, and
            // delivery statuses on any message in the active window emit live events.
            const vmStore = await bundle.viewModelStore;
            if (typeof vmStore?.subscribe === 'function') {
                entry.unsubVm = vmStore.subscribe(() => undefined);
            }
            const vm = await vmStore.get();
            const msgSetStore = await vm?.messageSetStore;
            if (typeof msgSetStore?.subscribe === 'function') {
                entry.unsubMsgs = msgSetStore.subscribe(() => undefined);
            }
            const watcher = createConversationMessageWatcher(entry, mutationTracker.observe, () => hydrated);
            await watcher.attach(msgSetStore);

            openConversations.set(chatId, entry);

            // Event-driven readiness wait: resolves immediately (0ms) when messages are already
            // hydrated or chat is empty, instead of sleeping a hardcoded 80ms on every cold open.
            const expectedCount = Number(indexed.summary.totalMessageCount ?? 0);
            if (msgSetStore && expectedCount > 0) {
                await waitForStoreCondition(
                    msgSetStore,
                    (setVal) => Boolean(setVal && (setVal.size > 0 || setVal.length > 0)),
                    80,
                );
            }
            entry.initialHydrationDone = true;
            return entry;
        })();

        openingConversations.set(chatId, openPromise);
        try {
            return await openPromise;
        } finally {
            openingConversations.delete(chatId);
        }
    };

    const adapter = {
        getStatus() {
            const pins = options.getPinStatus();
            return {
                state: runtimeState,
                connected: runtimeState === 'ready',
                ready: runtimeState === 'ready',
                pinsLoaded: pins.pinsLoaded,
                pinCount: pins.pinCount,
                d2mDeviceId,
                cspDeviceId,
            };
        },

        async listConversations() {
            if (!convListDirty) {
                return sortedConversationsCache;
            }
            const entries = Array.from(convIndex.values()).map((c) => ({
                summary: c.summary,
                pinned: Boolean(c.summary.pinned),
                ts: typeof c.summary.lastActivityAt === 'string' ? Date.parse(c.summary.lastActivityAt) : 0,
            }));
            entries.sort((a, b) => {
                if (a.pinned !== b.pinned) {
                    return a.pinned ? -1 : 1;
                }
                return b.ts - a.ts;
            });
            sortedConversationsCache = entries.map((e) => e.summary);
            convListDirty = false;
            return sortedConversationsCache;
        },

        async getConversation(chatId: string) {
            return convIndex.get(chatId)?.summary ?? null;
        },

        async getConversationDetails(chatId: string) {
            const indexed = convIndex.get(chatId);
            if (!indexed) return null;
            const summary = indexed.summary;
            const lookup = indexed.lookup;

            const toMemberInfo = (raw: any, creatorIdentity?: string, selfIdentity?: string): Record<string, unknown> => {
                const identity = typeof raw?.identity === 'string' && raw.identity ? raw.identity : undefined;
                const isSelf = raw?.type === 'self' || (Boolean(identity) && Boolean(selfIdentity) && identity === selfIdentity);
                const memberChatId = !isSelf && identity ? `contact:${identity}` : undefined;
                const indexedMember = memberChatId ? convIndex.get(memberChatId) : undefined;
                const hasAvatar = indexedMember ? Boolean(indexedMember.summary.hasAvatar) : false;
                return {
                    type: isSelf ? 'self' : 'contact',
                    ...(memberChatId && indexedMember ? {chatId: memberChatId} : {}),
                    ...(identity ? {identity} : {}),
                    displayName: String(raw?.name || raw?.nickname || identity || 'Unbekannt'),
                    ...(typeof raw?.firstName === 'string' && raw.firstName ? {firstName: raw.firstName} : {}),
                    ...(typeof raw?.lastName === 'string' && raw.lastName ? {lastName: raw.lastName} : {}),
                    ...(typeof raw?.nickname === 'string' && raw.nickname ? {nickname: raw.nickname} : {}),
                    ...(raw?.initials ? {initials: String(raw.initials)} : {}),
                    ...(raw?.color ? {color: String(raw.color)} : {}),
                    hasAvatar,
                    ...(raw?.verification?.level !== undefined ? {verificationLevel: String(raw.verification.level)} : {}),
                    ...(Boolean(identity) && Boolean(creatorIdentity) && identity === creatorIdentity ? {isCreator: true} : {}),
                    ...(isSelf ? {isSelf: true} : {}),
                    ...(raw?.isBlocked !== undefined ? {isBlocked: Boolean(raw.isBlocked)} : {}),
                    ...(raw?.isInactive !== undefined ? {isInactive: Boolean(raw.isInactive)} : {}),
                    ...(raw?.isInvalid !== undefined ? {isInvalid: Boolean(raw.isInvalid)} : {}),
                };
            };

            if (lookup.type === ReceiverType.CONTACT) {
                const detailBundle = await handle.viewModel.contactDetail(lookup);
                const detailVm = detailBundle ? await detailBundle.viewModelStore.get() : null;
                const r = detailVm?.receiver;
                const publicKeyHex = bytesToHex(r?.publicKey);
                const notificationPolicy = normalizeNotificationPolicy(r?.notificationPolicy);
                const workStatus =
                    r?.workAvailabilityStatus &&
                    (r.workAvailabilityStatus.category || r.workAvailabilityStatus.description)
                        ? {
                              ...(r.workAvailabilityStatus.category !== undefined
                                  ? {category: String(r.workAvailabilityStatus.category)}
                                  : {}),
                              ...(typeof r.workAvailabilityStatus.description === 'string' &&
                              r.workAvailabilityStatus.description.length > 0
                                  ? {description: r.workAvailabilityStatus.description}
                                  : {}),
                          }
                        : undefined;
                return {
                    chatId,
                    type: 'contact',
                    displayName: String(r?.name || summary.displayName || chatId),
                    ...(typeof r?.identity === 'string' ? {identity: r.identity} : summary.identity ? {identity: summary.identity} : {}),
                    ...(typeof r?.firstName === 'string' && r.firstName ? {firstName: r.firstName} : {}),
                    ...(typeof r?.lastName === 'string' && r.lastName ? {lastName: r.lastName} : {}),
                    ...(typeof r?.nickname === 'string' && r.nickname ? {nickname: r.nickname} : {}),
                    ...(r?.initials ? {initials: String(r.initials)} : summary.initials ? {initials: summary.initials} : {}),
                    ...(r?.color ? {color: String(r.color)} : summary.color ? {color: summary.color} : {}),
                    hasAvatar: Boolean(summary.hasAvatar),
                    ...(r?.verification?.level !== undefined
                        ? {verificationLevel: String(r.verification.level)}
                        : summary.verificationLevel !== undefined
                          ? {verificationLevel: summary.verificationLevel}
                          : {}),
                    ...(r?.verification?.type !== undefined ? {verificationType: String(r.verification.type)} : {}),
                    ...(publicKeyHex ? {publicKeyHex} : {}),
                    ...(typeof r?.badge === 'string' && r.badge ? {badge: r.badge} : {}),
                    ...(typeof r?.acquaintanceLevel === 'string' ? {acquaintanceLevel: r.acquaintanceLevel} : {}),
                    ...(r?.isBlocked !== undefined ? {isBlocked: Boolean(r.isBlocked)} : {}),
                    ...(r?.isInactive !== undefined ? {isInactive: Boolean(r.isInactive)} : {}),
                    ...(r?.isInvalid !== undefined ? {isInvalid: Boolean(r.isInvalid)} : {}),
                    ...(r?.isDisabled !== undefined ? {isDisabled: Boolean(r.isDisabled)} : {}),
                    ...(notificationPolicy ? {notificationPolicy} : {}),
                    ...(typeof r?.readReceiptPolicy === 'string' ? {readReceiptPolicy: r.readReceiptPolicy} : {}),
                    ...(typeof r?.typingIndicatorPolicy === 'string' ? {typingIndicatorPolicy: r.typingIndicatorPolicy} : {}),
                    ...(workStatus ? {workAvailabilityStatus: workStatus} : {}),
                    pinned: Boolean(summary.pinned),
                    archived: Boolean(summary.archived),
                    totalMessageCount: Number(summary.totalMessageCount ?? 0),
                    unreadCount: Number(summary.unreadCount ?? 0),
                    ...(summary.lastActivityAt ? {lastActivityAt: summary.lastActivityAt} : {}),
                };
            }

            if (lookup.type === ReceiverType.GROUP) {
                const detailBundle = await handle.viewModel.groupDetail(lookup);
                const detailVm = detailBundle ? await detailBundle.viewModelStore.get() : null;
                const r = detailVm?.receiver;
                const selfIdentity = typeof detailVm?.user?.identity === 'string' ? detailVm.user.identity : undefined;
                const creatorRaw = r?.creator;
                const creatorIdentity = typeof creatorRaw?.identity === 'string' ? creatorRaw.identity : undefined;
                const isLeft = Boolean(r?.isLeft ?? summary.isLeft ?? false);
                const creator = creatorRaw ? toMemberInfo(creatorRaw, creatorIdentity, selfIdentity) : undefined;

                const memberMap = new Map<string, Record<string, unknown>>();
                const rawMembers = Array.isArray(r?.members) ? r.members : [];
                for (const m of rawMembers) {
                    const info = toMemberInfo(m, creatorIdentity, selfIdentity);
                    const key = String(info.identity || info.displayName);
                    if (!memberMap.has(key)) {
                        memberMap.set(key, info);
                    }
                }
                if (creator && !isLeft) {
                    const cKey = String(creator.identity || creator.displayName);
                    if (!memberMap.has(cKey)) {
                        memberMap.set(cKey, creator);
                    }
                }
                const members = Array.from(memberMap.values()).sort((a, b) => {
                    if (Boolean(a.isSelf) !== Boolean(b.isSelf)) return a.isSelf ? -1 : 1;
                    if (Boolean(a.isCreator) !== Boolean(b.isCreator)) return a.isCreator ? -1 : 1;
                    return String(a.displayName ?? '').localeCompare(String(b.displayName ?? ''), 'de');
                });
                const notificationPolicy = normalizeNotificationPolicy(r?.notificationPolicy);
                return {
                    chatId,
                    type: 'group',
                    displayName: String(r?.name || summary.displayName || chatId),
                    ...(r?.initials ? {initials: String(r.initials)} : summary.initials ? {initials: summary.initials} : {}),
                    ...(r?.color ? {color: String(r.color)} : summary.color ? {color: summary.color} : {}),
                    hasAvatar: Boolean(summary.hasAvatar),
                    isLeft,
                    ...(r?.isDisabled !== undefined ? {isDisabled: Boolean(r.isDisabled)} : {}),
                    ...(creator ? {creator} : {}),
                    members,
                    memberCount: members.length,
                    ...(notificationPolicy ? {notificationPolicy} : {}),
                    pinned: Boolean(summary.pinned),
                    archived: Boolean(summary.archived),
                    totalMessageCount: Number(summary.totalMessageCount ?? 0),
                    unreadCount: Number(summary.unreadCount ?? 0),
                    ...(summary.lastActivityAt ? {lastActivityAt: summary.lastActivityAt} : {}),
                };
            }

            return null;
        },

        async getMessages(chatId: string, opts: {before?: string; limit: number}) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return [];

            const vmStore = await open.bundle.viewModelStore;
            const vm = await vmStore.get();
            if (!vm) return [];
            const msgSetStore = await vm.messageSetStore;

            if (opts.before) {
                const watcher = startWatchingSetAdded(msgSetStore);
                try {
                    const convCtrl = await open.bundle.viewModelController;
                    await convCtrl.setCurrentViewportMessages(new Set([BigInt(opts.before)]));
                    // Event-driven wait for expanded message window (max 120ms safety ceiling)
                    await watcher.wait(120);
                } catch {
                    watcher.cancel();
                    // ignore non-bigint before cursors
                }
            }

            const msgBundles = Array.from((await msgSetStore.get()) as Iterable<any>);
            const resolved = await Promise.all(
                msgBundles.map(async (mb) => {
                    try {
                        const mvm = await mb.viewModelStore.get();
                        return mvm ? await normalizeMessageVm(chatId, mvm) : null;
                    } catch {
                        return null;
                    }
                }),
            );
            const records = resolved.filter((r): r is Record<string, unknown> => r !== null);
            records.sort((a, b) => Number(a.ordinal) - Number(b.ordinal));

            let filtered = records;
            if (opts.before) {
                const idx = filtered.findIndex((r) => String(r.id) === opts.before);
                if (idx >= 0) {
                    filtered = filtered.slice(0, idx);
                }
            }
            return filtered.slice(-opts.limit);
        },

        async sendTextMessage(chatId: string, input: {text: string; quoteMessageId?: string}) {
            const open = await getOrOpenConversation(chatId);
            if (!open) {
                throw new Error(`Conversation not found: ${chatId}`);
            }
            const vmStore = await open.bundle.viewModelStore;
            const prevVm = await vmStore.get();
            const prevLastId = prevVm?.lastMessage?.id !== undefined ? String(prevVm.lastMessage.id) : undefined;
            const watcher = startWatchingNewLastMessageId(vmStore, prevLastId);

            try {
                const convCtrl = await open.bundle.viewModelController;
                await convCtrl.sendMessage({
                    type: 'text',
                    text: input.text,
                    ...(input.quoteMessageId ? {quotedMessageId: BigInt(input.quoteMessageId)} : {}),
                });
            } catch (err) {
                watcher.cancel();
                throw err;
            }

            const curId = await watcher.wait(2000);
            return {threemaMsgId: curId ?? `sent-${Date.now()}`};
        },

        async sendFileMessage(
            chatId: string,
            input: {
                bytes: Uint8Array;
                fileName: string;
                mediaType: string;
                caption?: string;
                sendAsFile?: boolean;
                dimensions?: {width: number; height: number};
                thumbnailBytes?: Uint8Array;
                thumbnailMediaType?: string;
                duration?: number;
            },
        ) {
            const open = await getOrOpenConversation(chatId);
            if (!open) {
                throw new Error(`Conversation not found: ${chatId}`);
            }
            const vmStore = await open.bundle.viewModelStore;
            const prevVm = await vmStore.get();
            const prevLastId = prevVm?.lastMessage?.id !== undefined ? String(prevVm.lastMessage.id) : undefined;
            const watcher = startWatchingNewLastMessageId(vmStore, prevLastId);

            const bytesCopy = Uint8Array.from(input.bytes);
            const thumbCopy = input.thumbnailBytes ? Uint8Array.from(input.thumbnailBytes) : undefined;

            try {
                const convCtrl = await open.bundle.viewModelController;
                await convCtrl.sendMessage({
                    type: 'files',
                    files: [
                        {
                            bytes: bytesCopy,
                            fileName: input.fileName,
                            fileSize: bytesCopy.length,
                            mediaType: input.mediaType,
                            sendAsFile: Boolean(input.sendAsFile),
                            ...(input.caption ? {caption: input.caption} : {}),
                            ...(input.dimensions ? {dimensions: input.dimensions} : {}),
                            ...(thumbCopy ? {thumbnailBytes: thumbCopy} : {}),
                            ...(input.thumbnailMediaType ? {thumbnailMediaType: input.thumbnailMediaType} : {}),
                            ...(typeof input.duration === 'number' && Number.isFinite(input.duration)
                                ? {duration: input.duration}
                                : {}),
                        },
                    ],
                });
            } catch (err) {
                watcher.cancel();
                throw err;
            }

            const curId = await watcher.wait(3000);
            return {threemaMsgId: curId ?? `sent-file-${Date.now()}`};
        },

        async sendFilesMessage(
            chatId: string,
            files: readonly {
                bytes: Uint8Array;
                fileName: string;
                mediaType: string;
                caption?: string;
                sendAsFile?: boolean;
                dimensions?: {width: number; height: number};
                thumbnailBytes?: Uint8Array;
                thumbnailMediaType?: string;
                duration?: number;
            }[],
        ) {
            const open = await getOrOpenConversation(chatId);
            if (!open) {
                throw new Error(`Conversation not found: ${chatId}`);
            }
            const vmStore = await open.bundle.viewModelStore;
            const prevVm = await vmStore.get();
            const prevLastId = prevVm?.lastMessage?.id !== undefined ? String(prevVm.lastMessage.id) : undefined;
            const watcher = startWatchingNewLastMessageId(vmStore, prevLastId);

            const prepared = files.map((input) => {
                const bytesCopy = Uint8Array.from(input.bytes);
                const thumbCopy = input.thumbnailBytes ? Uint8Array.from(input.thumbnailBytes) : undefined;
                return {
                    bytes: bytesCopy,
                    fileName: input.fileName,
                    fileSize: bytesCopy.length,
                    mediaType: input.mediaType,
                    sendAsFile: Boolean(input.sendAsFile),
                    ...(input.caption ? {caption: input.caption} : {}),
                    ...(input.dimensions ? {dimensions: input.dimensions} : {}),
                    ...(thumbCopy ? {thumbnailBytes: thumbCopy} : {}),
                    ...(input.thumbnailMediaType ? {thumbnailMediaType: input.thumbnailMediaType} : {}),
                    ...(typeof input.duration === 'number' && Number.isFinite(input.duration)
                        ? {duration: input.duration}
                        : {}),
                };
            });

            try {
                const convCtrl = await open.bundle.viewModelController;
                await convCtrl.sendMessage({
                    type: 'files',
                    files: prepared,
                });
            } catch (err) {
                watcher.cancel();
                throw err;
            }

            const curId = await watcher.wait(4000);
            return {threemaMsgId: curId ?? `sent-files-${Date.now()}`};
        },

        async createPoll(
            chatId: string,
            input: {
                description: string;
                choices: readonly string[];
                answerType: 'single' | 'multiple';
                announceType: 'on-close' | 'on-every-vote';
            },
        ) {
            const open = await getOrOpenConversation(chatId);
            if (!open) {
                throw new Error(`Conversation not found: ${chatId}`);
            }
            const vmStore = await open.bundle.viewModelStore;
            const prevVm = await vmStore.get();
            const prevLastId = prevVm?.lastMessage?.id !== undefined ? String(prevVm.lastMessage.id) : undefined;
            const watcher = startWatchingNewLastMessageId(vmStore, prevLastId);

            try {
                const convCtrl = await open.bundle.viewModelController;
                await convCtrl.sendMessage({
                    type: 'poll',
                    description: input.description,
                    announceType: input.announceType === 'on-close' ? 0 : 1,
                    answerType: input.answerType === 'multiple' ? 1 : 0,
                    displayMode: 0,
                    pollState: 0,
                    choices: input.choices.map((desc, idx) => ({choiceId: idx, description: desc})),
                });
            } catch (err) {
                watcher.cancel();
                throw err;
            }

            const curId = await watcher.wait(3000);
            return {threemaMsgId: curId ?? `sent-poll-${Date.now()}`};
        },

        async votePoll(chatId: string, messageId: string, selectedChoiceIds: readonly number[]) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};

            const findPoll = async () => {
                const vm = await (await open.bundle.viewModelStore).get();
                if (!vm) return null;
                const msgBundles = Array.from((await (await vm.messageSetStore).get()) as Iterable<any>);
                const entries = await Promise.all(
                    msgBundles.map(async (mb) => {
                        try {
                            const mvm = await mb.viewModelStore.get();
                            return {mb, mvm};
                        } catch {
                            return {mb, mvm: null};
                        }
                    }),
                );
                return entries.find((e) => e.mvm && String(e.mvm.id) === messageId && e.mvm.pollData) ?? null;
            };

            let hit = await findPoll();
            if (!hit && /^\d{1,24}$/.test(messageId)) {
                try {
                    const vm = await (await open.bundle.viewModelStore).get();
                    const msgSetStore = await vm?.messageSetStore;
                    const watcher = msgSetStore ? startWatchingSetAdded(msgSetStore) : null;
                    const convCtrl = await open.bundle.viewModelController;
                    await convCtrl.setCurrentViewportMessages(new Set([BigInt(messageId)]));
                    await watcher?.wait(150);
                    hit = await findPoll();
                } catch {
                    // ignore
                }
            }
            if (!hit) return {ok: false, reason: 'poll_not_found'};

            const pd = hit.mvm.pollData;
            if (pd.pollState === 1 || String(pd.pollState).toLowerCase().includes('close')) {
                return {ok: false, reason: 'poll_closed'};
            }
            const selectedSet = new Set(selectedChoiceIds);
            const rawChoices = Array.isArray(pd.choices) ? pd.choices : [];
            const voteChoices = rawChoices.map((ch: any) => ({
                choiceId: Number(ch.choiceId),
                selected: selectedSet.has(Number(ch.choiceId)),
            }));
            const ctrl = await hit.mb.viewModelController;
            await ctrl.pollVote({
                creatorIdentity: pd.pollCreatorIdentity,
                pollId: pd.pollId,
                choices: voteChoices,
            });
            emit({
                type: 'message.updated',
                chatId,
                dedupeKey: `poll-vote:${chatId}:${messageId}:${Date.now()}`,
                payload: {chatId, messageId, kind: 'poll-vote'},
            });
            return {ok: true};
        },

        async closePoll(chatId: string, messageId: string) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};

            const vm = await (await open.bundle.viewModelStore).get();
            if (!vm) return {ok: false, reason: 'conversation_not_found'};
            const msgBundles = Array.from((await (await vm.messageSetStore).get()) as Iterable<any>);
            const entries = await Promise.all(
                msgBundles.map(async (mb) => {
                    try {
                        const mvm = await mb.viewModelStore.get();
                        return {mb, mvm};
                    } catch {
                        return {mb, mvm: null};
                    }
                }),
            );
            const hit = entries.find((e) => e.mvm && String(e.mvm.id) === messageId && e.mvm.pollData);
            if (!hit) return {ok: false, reason: 'poll_not_found'};

            const pd = hit.mvm.pollData;
            const selfIdentity = pd.selfReceiverData?.identity;
            if (selfIdentity && pd.pollCreatorIdentity !== selfIdentity) {
                return {ok: false, reason: 'not_poll_creator'};
            }
            const convCtrl = await open.bundle.viewModelController;
            await convCtrl.sendPollCloseMessage({
                pollCreatorIdentity: pd.pollCreatorIdentity,
                pollId: pd.pollId,
            });
            emit({
                type: 'message.updated',
                chatId,
                dedupeKey: `poll-close:${chatId}:${messageId}:${Date.now()}`,
                payload: {chatId, messageId, kind: 'poll-close'},
            });
            return {ok: true};
        },

        async toggleReaction(
            chatId: string,
            messageId: string,
            emoji: string,
            action: 'toggle' | 'add' | 'remove' = 'toggle',
        ) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, applied: false, emoji, reason: 'conversation_not_found'};

            const findInViewport = async () => {
                const vm = await (await open.bundle.viewModelStore).get();
                if (!vm) return null;
                const msgBundles = Array.from((await (await vm.messageSetStore).get()) as Iterable<any>);
                const entries = await Promise.all(
                    msgBundles.map(async (mb) => {
                        try {
                            const mvm = await mb.viewModelStore.get();
                            return {mb, mvm};
                        } catch {
                            return {mb, mvm: null};
                        }
                    }),
                );
                return entries.find((e) => e.mvm && String(e.mvm.id) === messageId && e.mvm.type === 'regular-message') ?? null;
            };

            let hit = await findInViewport();
            if (!hit && /^\d{1,24}$/.test(messageId)) {
                try {
                    const vm = await (await open.bundle.viewModelStore).get();
                    const msgSetStore = await vm?.messageSetStore;
                    const watcher = msgSetStore ? startWatchingSetAdded(msgSetStore) : null;
                    const convCtrl = await open.bundle.viewModelController;
                    await convCtrl.setCurrentViewportMessages(new Set([BigInt(messageId)]));
                    await watcher?.wait(150);
                    hit = await findInViewport();
                } catch {
                    // ignore
                }
            }
            if (!hit) return {ok: false, applied: false, emoji, reason: 'message_not_found'};

            const normalizedReactions = normalizeReactions(hit.mvm.emojiReactions) ?? [];
            const alreadyByMe = normalizedReactions.some((r) => r.emoji === emoji && Boolean(r.byMe));
            const shouldApply = action === 'add' ? true : action === 'remove' ? false : !alreadyByMe;

            const ctrl = await hit.mb.viewModelController;
            if (shouldApply) {
                await ctrl.applyEmojiReaction(emoji);
            } else {
                await ctrl.withdrawEmojiReaction(emoji);
            }
            emit({
                type: 'message.updated',
                chatId,
                dedupeKey: `rx:${chatId}:${messageId}:${emoji}:${shouldApply ? 'add' : 'rem'}:${Date.now()}`,
                payload: {chatId, messageId, kind: 'reaction', emoji, applied: shouldApply},
            });
            return {ok: true, applied: shouldApply, emoji};
        },

        async editMessage(chatId: string, messageId: string, text: string) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};

            const findInViewport = async () => {
                const vm = await (await open.bundle.viewModelStore).get();
                if (!vm) return null;
                const msgBundles = Array.from((await (await vm.messageSetStore).get()) as Iterable<any>);
                const entries = await Promise.all(
                    msgBundles.map(async (mb) => {
                        try {
                            const mvm = await mb.viewModelStore.get();
                            return {mb, mvm};
                        } catch {
                            return {mb, mvm: null};
                        }
                    }),
                );
                return entries.find((e) => e.mvm && String(e.mvm.id) === messageId && e.mvm.type === 'regular-message') ?? null;
            };

            let hit = await findInViewport();
            if (!hit && /^\d{1,24}$/.test(messageId)) {
                try {
                    const vm = await (await open.bundle.viewModelStore).get();
                    const msgSetStore = await vm?.messageSetStore;
                    const watcher = msgSetStore ? startWatchingSetAdded(msgSetStore) : null;
                    const convCtrl = await open.bundle.viewModelController;
                    await convCtrl.setCurrentViewportMessages(new Set([BigInt(messageId)]));
                    await watcher?.wait(150);
                    hit = await findInViewport();
                } catch {
                    // ignore
                }
            }
            if (!hit) return {ok: false, reason: 'message_not_found'};
            if (hit.mvm.direction !== 'outbound') {
                return {ok: false, reason: 'not_outbound'};
            }
            if (hit.mvm.pollData) {
                return {ok: false, reason: 'poll_not_editable'};
            }

            const ctrl = await hit.mb.viewModelController;
            await ctrl.edit(text, new Date());
            emit({
                type: 'message.updated',
                chatId,
                dedupeKey: `edit:${chatId}:${messageId}:${Date.now()}`,
                payload: {chatId, messageId, kind: 'edit'},
            });
            return {ok: true};
        },

        async deleteMessage(chatId: string, messageId: string, scope: 'everyone' | 'local') {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};
            if (!/^\d{1,24}$/.test(messageId)) return {ok: false, reason: 'invalid_message_id'};

            const bigId = BigInt(messageId);
            const convCtrl = await open.bundle.viewModelController;

            if (scope === 'everyone') {
                // Verify message is outbound & regular before calling markMessageAsDeleted (which asserts outbound)
                const indexed = convIndex.get(chatId);
                if (!indexed) return {ok: false, reason: 'conversation_not_found'};
                const convStore = await handle.model.conversations.getForReceiver(indexed.lookup);
                const convVal = convStore ? await convStore.get() : undefined;
                const msgStore = convVal?.controller ? await convVal.controller.getMessage(bigId) : undefined;
                if (!msgStore) return {ok: false, reason: 'message_not_found'};
                const msgModel = await msgStore.get();
                if (msgModel?.type === 'deleted') {
                    return {ok: true, scope: 'everyone'};
                }
                if (msgModel?.view?.direction !== 1 /* OUTBOUND */) {
                    return {ok: false, reason: 'not_outbound'};
                }
                await convCtrl.markMessageAsDeleted(bigId);
                emit({
                    type: 'message.updated',
                    chatId,
                    dedupeKey: `del-all:${chatId}:${messageId}:${Date.now()}`,
                    payload: {chatId, messageId, kind: 'deleted-everyone'},
                });
                return {ok: true, scope: 'everyone'};
            }

            // Local removal (regular, deleted, or status message)
            const removed = await convCtrl.removeMessage(bigId);
            if (!removed) {
                try {
                    await convCtrl.removeStatusMessage(bigId);
                } catch {
                    // ignore if not a status message
                }
            }
            emit({
                type: 'message.deleted',
                chatId,
                dedupeKey: `del-local:${chatId}:${messageId}:${Date.now()}`,
                payload: {chatId, messageId, scope: 'local'},
            });
            return {ok: true, scope: 'local'};
        },

        async forwardMessage(fromChatId: string, messageId: string, targetChatIds: readonly string[]) {
            const sourceIndexed = convIndex.get(fromChatId);
            if (!sourceIndexed) {
                return {ok: false, forwardedTo: [], reason: 'conversation_not_found'};
            }
            if (!/^\d{1,24}$/.test(messageId)) {
                return {ok: false, forwardedTo: [], reason: 'invalid_message_id'};
            }
            const targetLookups: {chatId: string; lookup: DbReceiverLookup}[] = [];
            for (const tid of targetChatIds) {
                const entry = convIndex.get(tid);
                if (!entry) continue;
                targetLookups.push({chatId: tid, lookup: entry.lookup});
            }
            if (targetLookups.length === 0) {
                return {ok: false, forwardedTo: [], reason: 'no_valid_targets'};
            }

            // Verify source message exists and is forwardable (not deleted or poll)
            const convStore = await handle.model.conversations.getForReceiver(sourceIndexed.lookup);
            const convVal = convStore ? await convStore.get() : undefined;
            const msgStore = convVal?.controller ? await convVal.controller.getMessage(BigInt(messageId)) : undefined;
            if (!msgStore) {
                return {ok: false, forwardedTo: [], reason: 'message_not_found'};
            }
            const msgModel = await msgStore.get();
            if (msgModel?.type === 'deleted' || msgModel?.type === 'poll') {
                return {ok: false, forwardedTo: [], reason: 'message_not_forwardable'};
            }

            const receiverListBundle = await handle.viewModel.receiverList();
            const receiverCtrl = await receiverListBundle.viewModelController;
            await receiverCtrl.forwardMessage(
                {lookup: sourceIndexed.lookup, messageId: BigInt(messageId)},
                targetLookups.map((t) => t.lookup),
            );
            const forwardedTo = targetLookups.map((t) => t.chatId);
            for (const tid of forwardedTo) {
                emit({
                    type: 'conversation.updated',
                    chatId: tid,
                    dedupeKey: `fwd:${fromChatId}:${messageId}:${tid}:${Date.now()}`,
                    payload: {chatId: tid, forwardedFrom: fromChatId, sourceMessageId: messageId},
                });
            }
            return {ok: true, forwardedTo};
        },

        async getMessagesAround(chatId: string, messageId: string, limit = 40) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return [];
            const vmStore = await open.bundle.viewModelStore;
            const vm = await vmStore.get();
            if (!vm) return [];
            const msgSetStore = await vm.messageSetStore;

            const collectNormalized = async (): Promise<Record<string, unknown>[]> => {
                const msgBundles = Array.from((await msgSetStore.get()) as Iterable<any>);
                const resolved = await Promise.all(
                    msgBundles.map(async (mb) => {
                        try {
                            const mvm = await mb.viewModelStore.get();
                            return mvm ? await normalizeMessageVm(chatId, mvm) : null;
                        } catch {
                            return null;
                        }
                    }),
                );
                const records = resolved.filter((r): r is Record<string, unknown> => r !== null);
                records.sort((a, b) => Number(a.ordinal) - Number(b.ordinal));
                return records;
            };

            let records = await collectNormalized();
            let idx = records.findIndex((r) => String(r.id) === messageId);

            if (idx < 0 && /^\d{1,24}$/.test(messageId)) {
                try {
                    const convCtrl = await open.bundle.viewModelController;
                    for (let attempt = 0; attempt < 2 && idx < 0; attempt++) {
                        const watcher = startWatchingSetAdded(msgSetStore);
                        try {
                            await convCtrl.setCurrentViewportMessages(new Set([BigInt(messageId)]));
                            await watcher.wait(attempt === 0 ? 250 : 350);
                        } catch {
                            watcher.cancel();
                            break;
                        }
                        records = await collectNormalized();
                        idx = records.findIndex((r) => String(r.id) === messageId);
                    }
                } catch {
                    // ignore viewport lookup failure
                }
            }

            if (idx < 0) return [];
            const half = Math.max(1, Math.floor(limit / 2));
            const start = Math.max(0, idx - half);
            return records.slice(start, start + limit);
        },

        async setConversationPinned(chatId: string, pinned: boolean) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};
            const convCtrl = await open.bundle.viewModelController;
            if (pinned) {
                await convCtrl.pin();
            } else {
                await convCtrl.unpin();
            }
            const indexed = convIndex.get(chatId);
            if (indexed) {
                indexed.summary = {...indexed.summary, pinned, ...(pinned ? {archived: false} : {})};
                convListDirty = true;
            }
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `pin:${chatId}:${pinned ? 1 : 0}:${Date.now()}`,
                payload: {chatId, pinned},
            });
            return {ok: true};
        },

        async setConversationArchived(chatId: string, archived: boolean) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};
            const convCtrl = await open.bundle.viewModelController;
            if (archived) {
                await convCtrl.archive();
            } else {
                await convCtrl.unarchive();
            }
            const indexed = convIndex.get(chatId);
            if (indexed) {
                indexed.summary = {...indexed.summary, archived, ...(archived ? {pinned: false} : {})};
                convListDirty = true;
            }
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `arch:${chatId}:${archived ? 1 : 0}:${Date.now()}`,
                payload: {chatId, archived},
            });
            return {ok: true};
        },

        async clearConversation(chatId: string) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};
            const convCtrl = await open.bundle.viewModelController;
            await convCtrl.clear();
            mutationTracker.clearChat(chatId);
            const indexed = convIndex.get(chatId);
            if (indexed) {
                indexed.summary = {
                    ...indexed.summary,
                    unreadCount: 0,
                    totalMessageCount: 0,
                    lastMessagePreview: '',
                    lastMessage: undefined,
                };
                convListDirty = true;
            }
            emit({
                type: 'message.deleted',
                chatId,
                dedupeKey: `clear:${chatId}:${Date.now()}`,
                payload: {chatId, cleared: true},
            });
            return {ok: true};
        },

        async deleteConversation(chatId: string) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return {ok: false, reason: 'conversation_not_found'};
            const convCtrl = await open.bundle.viewModelController;
            await convCtrl.delete();
            cleanupOpenConversation(open);
            openConversations.delete(chatId);
            mutationTracker.clearChat(chatId);
            const indexed = convIndex.get(chatId);
            if (indexed) {
                indexed.summary = {
                    ...indexed.summary,
                    unreadCount: 0,
                    totalMessageCount: 0,
                    lastMessagePreview: '',
                    lastMessage: undefined,
                };
                convListDirty = true;
            }
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `del-conv:${chatId}:${Date.now()}`,
                payload: {chatId, deleted: true},
            });
            return {ok: true};
        },

        async sendTyping(chatId: string, isTyping: boolean) {
            const open = await getOrOpenConversation(chatId);
            if (!open) return;
            const convCtrl = await open.bundle.viewModelController;
            await convCtrl.sendIsTyping(Boolean(isTyping));
        },

        async searchMessages(query: string, limit = 40) {
            const q = String(query ?? '').trim();
            if (q.length < 2) return [];
            const capped = Math.max(1, Math.min(80, Math.floor(limit)));
            const searchBundle = await handle.viewModel.search();
            const searchCtrl = await searchBundle.viewModelController;
            const searchVmStore = await searchBundle.viewModelStore;
            const results: Record<string, unknown>[] = [];
            let unsubSearch: (() => void) | undefined;
            try {
                // searchVmStore is a lazy DerivedStore transferred over the endpoint;
                // subscribe before updating searchParams so the backend computes and pushes results.
                const nextVm = await new Promise<any>((resolve) => {
                    let initialDone = false;
                    let settled = false;
                    let latestVm: any;
                    const done = (val: any) => {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timer);
                        resolve(val);
                    };
                    const timer = setTimeout(() => done(latestVm), 1500);
                    unsubSearch = searchVmStore.subscribe((val: any) => {
                        latestVm = val;
                        if (!initialDone) return;
                        done(val);
                    });
                    initialDone = true;
                    void Promise.resolve(
                        searchCtrl.setSearchParams({
                            term: q,
                            limits: {conversations: 0, messages: capped},
                        }),
                    ).catch(() => done(latestVm));
                });

                const searchVm = nextVm ?? (await Promise.resolve(searchVmStore.get()));
                const msgResultsStore = await searchVm?.messageSearchResults;
                const hits = msgResultsStore ? Array.from((await Promise.resolve(msgResultsStore.get())) as Iterable<any>) : [];
                for (const hit of hits) {
                    try {
                        const [convObj, msgBundle] = await Promise.all([hit?.conversation, hit?.message]);
                        const receiver = convObj?.receiver;
                        if (!msgBundle) continue;
                        const mvmStore = await msgBundle.viewModelStore;
                        const mvm = await Promise.resolve(mvmStore.get());
                        if (!mvm) continue;
                        const chatId = deriveChatId({receiver});
                        const indexed = convIndex.get(chatId);
                        const chatName = String(
                            indexed?.summary?.displayName || receiver?.name || receiver?.identity || chatId,
                        );
                        const text =
                            typeof mvm.text?.raw === 'string' && mvm.text.raw.length > 0
                                ? mvm.text.raw
                                : typeof mvm.text?.text === 'string' && mvm.text.text.length > 0
                                  ? mvm.text.text
                                  : typeof mvm.pollData?.description === 'string' && mvm.pollData.description.length > 0
                                    ? mvm.pollData.description
                                    : typeof mvm.file?.name?.raw === 'string' && mvm.file.name.raw.length > 0
                                      ? mvm.file.name.raw
                                      : '';
                        if (!text) continue;
                        const senderName =
                            mvm.direction === 'outbound'
                                ? 'Du'
                                : String(mvm.sender?.name || mvm.sender?.identity || chatName);
                        results.push({
                            chatId,
                            chatName,
                            messageId: String(mvm.id ?? ''),
                            senderName,
                            text: text.slice(0, 220),
                            createdAt: toIso(mvm.createdAt) ?? new Date(0).toISOString(),
                        });
                    } catch {
                        // skip individual malformed result
                    }
                }
            } finally {
                try {
                    unsubSearch?.();
                } catch {
                    // ignore
                }
                try {
                    await searchCtrl.setSearchParams(undefined);
                } catch {
                    // ignore cleanup failure
                }
            }
            return results;
        },

        async lookupContact(identity: string) {
            const norm = String(identity ?? '').trim().toUpperCase();
            if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(norm)) {
                return {identity: norm, status: 'invalid' as const};
            }
            const rlBundle = await handle.viewModel.receiverList();
            const rlCtrl = await rlBundle.viewModelController;
            const resList = await rlCtrl.lookupContact([norm]);
            const first = Array.isArray(resList) ? resList[0] : undefined;
            if (!first || first.type === 'invalid') {
                return {identity: norm, status: 'invalid' as const};
            }
            if (first.type === 'me') {
                return {identity: norm, status: 'me' as const};
            }
            if (first.type === 'exists-direct') {
                return {identity: norm, status: 'exists-direct' as const, chatId: `contact:${norm}`};
            }
            if (first.type === 'exists-in-group') {
                return {identity: norm, status: 'exists-in-group' as const, chatId: `contact:${norm}`};
            }
            return {identity: norm, status: 'new' as const};
        },

        async createContact(input: {identity: string; firstName?: string; lastName?: string}) {
            const norm = String(input.identity ?? '').trim().toUpperCase();
            if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(norm)) {
                return {ok: false, reason: 'invalid_identity'};
            }
            const rlBundle = await handle.viewModel.receiverList();
            const rlCtrl = await rlBundle.viewModelController;
            const resList = await rlCtrl.lookupContact([norm]);
            const first = Array.isArray(resList) ? resList[0] : undefined;
            if (!first || first.type === 'invalid' || first.type === 'me') {
                return {ok: false, reason: first?.type ?? 'invalid'};
            }
            const firstName = input.firstName?.trim() || undefined;
            const lastName = input.lastName?.trim() || undefined;
            if (first.type === 'exists-direct') {
                return {ok: true, chatId: `contact:${norm}`};
            }
            if (first.type === 'exists-in-group' && first.uid !== undefined) {
                await rlCtrl.updateAcquaintanceLevelAndName(first.uid, {firstName, lastName});
                return {ok: true, chatId: `contact:${norm}`};
            }
            if (first.type === 'new' && first.contactInit) {
                await rlCtrl.createContact({
                    ...first.contactInit,
                    ...(firstName ? {firstName} : {}),
                    ...(lastName ? {lastName} : {}),
                });
                return {ok: true, chatId: `contact:${norm}`};
            }
            return {ok: false, reason: 'create_failed'};
        },

        async editContact(chatId: string, input: {firstName?: string; lastName?: string}) {
            const indexed = convIndex.get(chatId);
            if (!indexed || indexed.lookup.type !== ReceiverType.CONTACT) {
                return {ok: false, reason: 'contact_not_found'};
            }
            const bundle = await handle.viewModel.contactDetail(indexed.lookup);
            if (!bundle) return {ok: false, reason: 'contact_not_found'};
            const ctrl = await bundle.viewModelController;
            await ctrl.edit({
                type: 'contact',
                firstName: input.firstName?.trim() || undefined,
                lastName: input.lastName?.trim() || undefined,
            });
            convListDirty = true;
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `edit-contact:${chatId}:${Date.now()}`,
                payload: {chatId},
            });
            return {ok: true};
        },

        async createGroup(input: {name: string; memberIdentities: readonly string[]}) {
            const name = String(input.name ?? '').trim();
            if (!name) return {ok: false, reason: 'invalid_name'};
            const memberUids: any[] = [];
            for (const rawId of input.memberIdentities) {
                const id = String(rawId).trim().toUpperCase();
                const contactStore = await handle.model.contacts.getByIdentity(id);
                if (contactStore !== undefined) {
                    const contactModel = await contactStore.get();
                    if (contactModel?.ctx !== undefined) memberUids.push(contactModel.ctx);
                }
            }
            const rlBundle = await handle.viewModel.receiverList();
            const rlCtrl = await rlBundle.viewModelController;
            const groupUid = await rlCtrl.createGroup({name}, memberUids, undefined);
            if (groupUid === undefined) {
                return {ok: false, reason: 'create_group_failed'};
            }
            const chatId = `group:uid:${String(groupUid)}`;
            convListDirty = true;
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `create-group:${chatId}:${Date.now()}`,
                payload: {chatId},
            });
            return {ok: true, chatId};
        },

        async updateGroup(
            chatId: string,
            input: {name?: string; memberIdentities?: readonly string[]; removeMemberIdentity?: string},
        ) {
            const indexed = convIndex.get(chatId);
            if (!indexed || indexed.lookup.type !== ReceiverType.GROUP) {
                return {ok: false, reason: 'group_not_found'};
            }
            const detailBundle = await handle.viewModel.groupDetail(indexed.lookup);
            if (!detailBundle) return {ok: false, reason: 'group_not_found'};
            const detailCtrl = await detailBundle.viewModelController;

            if (typeof input.name === 'string' && input.name.trim().length > 0) {
                await detailCtrl.edit({type: 'group', name: input.name.trim()});
            }
            if (typeof input.removeMemberIdentity === 'string' && input.removeMemberIdentity.trim().length > 0) {
                const contactStore = await handle.model.contacts.getByIdentity(input.removeMemberIdentity.trim().toUpperCase());
                if (contactStore !== undefined) {
                    const contactModel = await contactStore.get();
                    if (contactModel?.ctx !== undefined) {
                        await detailCtrl.removeMember({type: ReceiverType.CONTACT, uid: contactModel.ctx});
                    }
                }
            }
            if (Array.isArray(input.memberIdentities)) {
                const editBundle = await handle.viewModel.groupEdit(indexed.lookup);
                if (editBundle) {
                    const editCtrl = await editBundle.viewModelController;
                    const uidSet = new Set<any>();
                    for (const rawId of input.memberIdentities) {
                        const contactStore = await handle.model.contacts.getByIdentity(String(rawId).trim().toUpperCase());
                        if (contactStore !== undefined) {
                            const contactModel = await contactStore.get();
                            if (contactModel?.ctx !== undefined) uidSet.add(contactModel.ctx);
                        }
                    }
                    await editCtrl.setMembers(uidSet);
                }
            }
            convListDirty = true;
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `upd-group:${chatId}:${Date.now()}`,
                payload: {chatId},
            });
            return {ok: true};
        },

        async leaveGroup(chatId: string, deleteAfter = false) {
            const indexed = convIndex.get(chatId);
            if (!indexed || indexed.lookup.type !== ReceiverType.GROUP) {
                return {ok: false, reason: 'group_not_found'};
            }
            const detailBundle = await handle.viewModel.groupDetail(indexed.lookup);
            if (!detailBundle) return {ok: false, reason: 'group_not_found'};
            const detailCtrl = await detailBundle.viewModelController;
            const ok = await detailCtrl.leave(deleteAfter ? 'leave-and-delete' : 'leave');
            if (!ok) return {ok: false, reason: 'leave_rejected'};
            convListDirty = true;
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `leave-group:${chatId}:${Date.now()}`,
                payload: {chatId, left: true},
            });
            return {ok: true};
        },

        async disbandGroup(chatId: string, deleteAfter = false) {
            const indexed = convIndex.get(chatId);
            if (!indexed || indexed.lookup.type !== ReceiverType.GROUP) {
                return {ok: false, reason: 'group_not_found'};
            }
            const detailBundle = await handle.viewModel.groupDetail(indexed.lookup);
            if (!detailBundle) return {ok: false, reason: 'group_not_found'};
            const detailCtrl = await detailBundle.viewModelController;
            const ok = await detailCtrl.disband(deleteAfter ? 'disband-and-delete' : 'disband');
            if (!ok) return {ok: false, reason: 'disband_rejected'};
            convListDirty = true;
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `disband-group:${chatId}:${Date.now()}`,
                payload: {chatId, disbanded: true},
            });
            return {ok: true};
        },

        async deleteLeftGroup(chatId: string) {
            const indexed = convIndex.get(chatId);
            if (!indexed || indexed.lookup.type !== ReceiverType.GROUP) {
                return {ok: false, reason: 'group_not_found'};
            }
            const detailBundle = await handle.viewModel.groupDetail(indexed.lookup);
            if (!detailBundle) return {ok: false, reason: 'group_not_found'};
            const detailCtrl = await detailBundle.viewModelController;
            await detailCtrl.delete();
            convIndex.delete(chatId);
            convListDirty = true;
            emit({
                type: 'conversation.updated',
                chatId,
                dedupeKey: `del-group:${chatId}:${Date.now()}`,
                payload: {chatId, deleted: true},
            });
            return {ok: true};
        },

        async getAccountSettings() {
            const [settingsBundle, userStore] = await Promise.all([
                handle.viewModel.settings(),
                Promise.resolve(handle.viewModel.user()).catch(() => undefined),
            ]);
            const settingsVmStore = await settingsBundle.viewModelStore;
            const [vm, userVm] = await Promise.all([
                Promise.resolve(settingsVmStore.get()),
                userStore ? Promise.resolve(userStore.get()).catch(() => undefined) : Promise.resolve(undefined),
            ]);
            const privacy = vm?.privacy ?? {};
            const profile = vm?.profile ?? {};
            const devices = vm?.devices ?? {};
            const selfId = typeof userVm?.identity === 'string' ? userVm.identity : undefined;
            const blockedRaw = privacy?.blockedIdentities?.identities;
            const blockedIdentities = Array.isArray(blockedRaw) ? blockedRaw.map((x: unknown) => String(x)) : [];
            return {
                ...(selfId ? {identity: selfId} : {}),
                ...(typeof devices.deviceName === 'string' ? {deviceName: devices.deviceName} : {}),
                ...(d2mDeviceId ? {d2mDeviceId} : {}),
                ...(cspDeviceId ? {cspDeviceId} : {}),
                ...(typeof profile.nickname === 'string' ? {nickname: profile.nickname} : {}),
                // ReadReceiptPolicy: SEND_READ_RECEIPT = 0, DONT_SEND_READ_RECEIPT = 1
                sendReadReceipts:
                    privacy.readReceiptPolicy === 0 ||
                    privacy.readReceiptPolicy === 'send' ||
                    privacy.readReceiptPolicy === undefined,
                // TypingIndicatorPolicy: SEND_TYPING_INDICATOR = 0, DONT_SEND_TYPING_INDICATOR = 1
                sendTypingIndicator:
                    privacy.typingIndicatorPolicy === 0 ||
                    privacy.typingIndicatorPolicy === 'send' ||
                    privacy.typingIndicatorPolicy === undefined,
                // UnknownContactPolicy: ALLOW_UNKNOWN = 0, BLOCK_UNKNOWN = 1
                blockUnknown: privacy.unknownContactPolicy === 1 || privacy.unknownContactPolicy === 'block-unknown',
                blockedIdentities,
            };
        },

        async updateAccountSettings(patch: {
            nickname?: string;
            deviceName?: string;
            sendReadReceipts?: boolean;
            sendTypingIndicator?: boolean;
            blockUnknown?: boolean;
            blockedIdentities?: readonly string[];
        }) {
            const settingsBundle = await handle.viewModel.settings();
            const ctrl = await settingsBundle.viewModelController;
            if (typeof patch.nickname === 'string') {
                await ctrl.update({type: 'profile', update: {nickname: patch.nickname.trim()}});
            }
            if (typeof patch.deviceName === 'string' && patch.deviceName.trim().length > 0) {
                await ctrl.update({type: 'devices', update: {deviceName: patch.deviceName.trim()}});
            }
            const privacyPatch: Record<string, unknown> = {};
            if (typeof patch.sendReadReceipts === 'boolean') {
                privacyPatch.readReceiptPolicy = patch.sendReadReceipts ? 0 : 1;
            }
            if (typeof patch.sendTypingIndicator === 'boolean') {
                privacyPatch.typingIndicatorPolicy = patch.sendTypingIndicator ? 0 : 1;
            }
            if (typeof patch.blockUnknown === 'boolean') {
                privacyPatch.unknownContactPolicy = patch.blockUnknown ? 1 : 0;
            }
            if (Array.isArray(patch.blockedIdentities)) {
                privacyPatch.blockedIdentities = {
                    identities: Array.from(new Set(patch.blockedIdentities.map((id) => String(id).trim().toUpperCase()))),
                };
            }
            if (Object.keys(privacyPatch).length > 0) {
                await ctrl.update({type: 'privacy', update: privacyPatch});
            }
            return await adapter.getAccountSettings();
        },

        async markRead(chatId: string) {
            const open = await getOrOpenConversation(chatId);
            if (!open) {
                throw new Error(`Conversation not found: ${chatId}`);
            }
            const convCtrl = await open.bundle.viewModelController;
            await convCtrl.markAllMessagesAsRead();
        },

        async retryPendingMessage(chatId: string, messageId: string) {
            const indexed = convIndex.get(chatId);
            if (!indexed) {
                return {ok: false, reason: 'conversation_not_found'};
            }
            const convStore = await handle.model.conversations.getForReceiver(indexed.lookup);
            if (!convStore) {
                return {ok: false, reason: 'conversation_not_found'};
            }
            const convVal = await convStore.get();
            const retryApi = convVal?.controller?.retryMessage;
            if (!retryApi || typeof retryApi.fromLocal !== 'function') {
                return {ok: false, reason: 'retry_unsupported'};
            }
            const result = await retryApi.fromLocal(BigInt(messageId));
            if (result?.ok) {
                emit({
                    type: 'message.status',
                    chatId,
                    dedupeKey: `retry:${chatId}:${messageId}:${Date.now()}`,
                    payload: {chatId, messageId, status: 'sent'},
                });
            }
            return result;
        },

        async getMedia(chatId: string, messageId: string) {
            if (!convIndex.has(chatId)) {
                await getOrOpenConversation(chatId);
            }
            // 1. Direct O(1) SQLite/Model lookup by messageId — works for messages of any age
            //    (including IndexedDB-hydrated history after daemon restarts) and avoids
            //    clobbering _currentViewportMessagesStore when multiple media items load in parallel.
            if (/^\d{1,24}$/.test(messageId)) {
                const indexed = convIndex.get(chatId);
                if (indexed) {
                    try {
                        const convStore = await handle.model.conversations.getForReceiver(indexed.lookup);
                        const convVal = convStore ? await convStore.get() : undefined;
                        const msgStore = convVal?.controller
                            ? await convVal.controller.getMessage(BigInt(messageId))
                            : undefined;
                        if (
                            msgStore &&
                            msgStore.type !== 'deleted' &&
                            msgStore.type !== 'text' &&
                            msgStore.type !== 'poll'
                        ) {
                            const msgModel = await msgStore.get();
                            if (typeof msgModel?.controller?.blob === 'function') {
                                const blob = await msgModel.controller.blob();
                                if (blob?.bytes) {
                                    const view = msgModel.view || {};
                                    const rawFileName =
                                        typeof view.fileName === 'string' && view.fileName.length > 0
                                            ? view.fileName
                                            : undefined;
                                    return {
                                        bytes: blob.bytes,
                                        mediaType: blob.mediaType || view.mediaType || 'application/octet-stream',
                                        ...(rawFileName ? {fileName: rawFileName} : {}),
                                    };
                                }
                            }
                        }
                    } catch {
                        // Fall through to viewModel fallback
                    }
                }
            }

            // 2. Fallback: ViewModel lookup
            const open = await getOrOpenConversation(chatId);
            if (!open) return null;
            const findMedia = async () => {
                const vm = await (await open.bundle.viewModelStore).get();
                if (!vm) return null;
                const msgBundles = Array.from((await (await vm.messageSetStore).get()) as Iterable<any>);
                const entries = await Promise.all(
                    msgBundles.map(async (mb) => {
                        try {
                            const mvm = await mb.viewModelStore.get();
                            return {mb, mvm};
                        } catch {
                            return {mb, mvm: null};
                        }
                    }),
                );
                return entries.find((e) => e.mvm && String(e.mvm.id) === messageId && e.mvm.type === 'regular-message') ?? null;
            };
            let hit = await findMedia();
            if (!hit && /^\d{1,24}$/.test(messageId)) {
                try {
                    const vm = await (await open.bundle.viewModelStore).get();
                    const msgSetStore = await vm?.messageSetStore;
                    const watcher = msgSetStore ? startWatchingSetAdded(msgSetStore) : null;
                    const convCtrl = await open.bundle.viewModelController;
                    await convCtrl.setCurrentViewportMessages(new Set([BigInt(messageId)]));
                    await watcher?.wait(300);
                    hit = await findMedia();
                } catch {
                    // ignore
                }
            }
            if (!hit) return null;
            const ctrl = await hit.mb.viewModelController;
            const blob = await ctrl.getBlob();
            if (!blob) return null;
            return {
                bytes: blob.bytes,
                mediaType: blob.mediaType || hit.mvm.file?.mediaType || 'application/octet-stream',
                fileName: hit.mvm.file?.name?.raw || hit.mvm.file?.name?.default,
            };
        },

        async getAvatar(chatId: string) {
            const indexed = convIndex.get(chatId);
            if (!indexed) return null;
            return await loadAvatarForLookup(chatId, indexed.lookup);
        },

        onEvent(listener: (ev: Record<string, unknown>) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },

        async close() {
            if (bootRecoveryTimer) {
                clearTimeout(bootRecoveryTimer);
                bootRecoveryTimer = undefined;
            }
            runtimeState = 'stopped';
            unsubListSet?.();
            for (const entry of convIndex.values()) {
                entry.unsubItem?.();
                entry.unsubLastMsg?.();
            }
            for (const open of openConversations.values()) {
                cleanupOpenConversation(open);
            }
            openConversations.clear();
            mutationTracker.clearAll();
            listeners.clear();
        },
    };

    const FRESH_PENDING_MAX_AGE_MS = 5 * 60 * 1000;
    let bootRecoveryTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        bootRecoveryTimer = undefined;
        void (async () => {
            const now = Date.now();
            for (const entry of convIndex.values()) {
                if (entry.summary.lastMessageDirection !== 'outbound' || entry.summary.lastMessageStatus !== 'pending') {
                    continue;
                }
                const lastAct = typeof entry.summary.lastActivityAt === 'string' ? Date.parse(entry.summary.lastActivityAt) : 0;
                if (!lastAct || now - lastAct > FRESH_PENDING_MAX_AGE_MS) continue;
                try {
                    const msgs = await adapter.getMessages(entry.chatId, {limit: 20});
                    for (const m of msgs) {
                        if (m.kind !== 'regular' || m.direction !== 'outbound') continue;
                        const st = m.status as Record<string, string> | undefined;
                        if (st?.sentAt) continue;
                        const created = st?.createdAt ? Date.parse(st.createdAt) : 0;
                        if (!created || now - created > FRESH_PENDING_MAX_AGE_MS) continue;
                        log.info(`Boot recovery: retrying fresh pending message ${String(m.id)} in ${entry.chatId}`);
                        await adapter.retryPendingMessage(entry.chatId, String(m.id)).catch((err) => {
                            log.warn(`Boot recovery retry failed for ${String(m.id)}:`, err);
                        });
                    }
                } catch {
                    // ignore per-chat boot recovery failure
                }
            }
        })();
    }, 2000);
    bootRecoveryTimer.unref?.();

    return adapter;
}
