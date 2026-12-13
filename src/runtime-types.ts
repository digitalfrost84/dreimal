export interface RuntimeStatus {
    readonly state: 'starting' | 'connecting' | 'ready' | 'degraded' | 'stopped';
    readonly connected: boolean;
    readonly ready: boolean;
    readonly pinsLoaded: boolean;
    readonly pinCount: number;
    readonly identity?: string;
    readonly d2mDeviceId?: string;
    readonly cspDeviceId?: string;
}

export type LastMessageKind = 'text' | 'file' | 'poll' | 'deleted' | 'status';

export interface LastMessageSummary {
    readonly kind: LastMessageKind;
    readonly text?: string;
    readonly fileType?: 'audio' | 'file' | 'image' | 'video' | string;
    readonly fileName?: string;
    readonly renderingType?: 'regular' | 'sticker';
    readonly pollTitle?: string;
    readonly statusType?: string;
}

export interface ConversationSummary {
    readonly chatId: string;
    readonly type: 'contact' | 'group' | 'distribution-list';
    readonly identity?: string;
    readonly displayName: string;
    readonly initials?: string;
    readonly color?: string;
    readonly hasAvatar?: boolean;
    readonly verificationLevel?: string;
    readonly isLeft?: boolean;
    readonly isDisabled?: boolean;
    readonly memberCount?: number;
    readonly unreadCount: number;
    readonly firstUnreadMessageId?: string;
    readonly totalMessageCount: number;
    readonly pinned: boolean;
    readonly archived: boolean;
    readonly isTyping: boolean;
    readonly lastMessagePreview?: string;
    readonly lastMessage?: LastMessageSummary;
    readonly lastMessageDirection?: 'inbound' | 'outbound' | 'status';
    readonly lastMessageStatus?: 'pending' | 'sent' | 'delivered' | 'read' | 'error';
    readonly lastActivityAt?: string;
}

export interface NotificationPolicyInfo {
    readonly type: string;
    readonly isMuted?: boolean;
    readonly expiresAt?: string;
}

export interface ConversationMemberInfo {
    readonly type: 'self' | 'contact';
    readonly chatId?: string;
    readonly identity?: string;
    readonly displayName: string;
    readonly firstName?: string;
    readonly lastName?: string;
    readonly nickname?: string;
    readonly initials?: string;
    readonly color?: string;
    readonly hasAvatar?: boolean;
    readonly verificationLevel?: string;
    readonly isCreator?: boolean;
    readonly isSelf?: boolean;
    readonly isBlocked?: boolean;
    readonly isInactive?: boolean;
    readonly isInvalid?: boolean;
}

export interface ContactConversationDetails {
    readonly chatId: string;
    readonly type: 'contact';
    readonly displayName: string;
    readonly identity?: string;
    readonly firstName?: string;
    readonly lastName?: string;
    readonly nickname?: string;
    readonly initials?: string;
    readonly color?: string;
    readonly hasAvatar?: boolean;
    readonly verificationLevel?: string;
    readonly verificationType?: string;
    readonly publicKeyHex?: string;
    readonly badge?: string;
    readonly acquaintanceLevel?: string;
    readonly isBlocked?: boolean;
    readonly isInactive?: boolean;
    readonly isInvalid?: boolean;
    readonly isDisabled?: boolean;
    readonly notificationPolicy?: NotificationPolicyInfo;
    readonly readReceiptPolicy?: string;
    readonly typingIndicatorPolicy?: string;
    readonly workAvailabilityStatus?: {
        readonly category?: string;
        readonly description?: string;
    };
    readonly pinned: boolean;
    readonly archived: boolean;
    readonly totalMessageCount: number;
    readonly unreadCount: number;
    readonly lastActivityAt?: string;
}

export interface GroupConversationDetails {
    readonly chatId: string;
    readonly type: 'group';
    readonly displayName: string;
    readonly initials?: string;
    readonly color?: string;
    readonly hasAvatar?: boolean;
    readonly isLeft?: boolean;
    readonly isDisabled?: boolean;
    readonly creator?: ConversationMemberInfo;
    readonly members: readonly ConversationMemberInfo[];
    readonly memberCount: number;
    readonly notificationPolicy?: NotificationPolicyInfo;
    readonly pinned: boolean;
    readonly archived: boolean;
    readonly totalMessageCount: number;
    readonly unreadCount: number;
    readonly lastActivityAt?: string;
}

export type ConversationDetails = ContactConversationDetails | GroupConversationDetails;

export interface MessageSender {
    readonly type: 'self' | 'contact' | 'system';
    readonly identity?: string;
    readonly name: string;
    readonly color?: string;
    readonly initials?: string;
}

export interface MessageStatusTimestamps {
    readonly createdAt: string;
    readonly receivedAt?: string;
    readonly sentAt?: string;
    readonly deliveredAt?: string;
    readonly readAt?: string;
    readonly editedAt?: string;
    readonly deletedAt?: string;
    readonly errorAt?: string;
}

export interface MessageFileMeta {
    readonly type: 'audio' | 'file' | 'image' | 'video';
    readonly name: string;
    readonly mediaType: string;
    readonly sizeInBytes: number;
    readonly syncState: string;
    readonly duration?: number;
    readonly renderingType?: 'regular' | 'sticker';
}

export interface MessageReactionSender {
    readonly identity?: string;
    readonly name: string;
    readonly at?: string;
    readonly isSelf?: boolean;
}

export interface MessageReactionSummary {
    readonly emoji: string;
    readonly count: number;
    readonly byMe: boolean;
    readonly senders?: readonly MessageReactionSender[];
}

export interface MessageQuotePreview {
    readonly id?: string;
    readonly senderName?: string;
    readonly senderIdentity?: string;
    readonly text?: string;
    readonly fileType?: 'audio' | 'file' | 'image' | 'video';
    readonly fileName?: string;
    readonly deleted?: boolean;
    readonly notFound?: boolean;
}

export interface MessageEditHistoryEntry {
    readonly text: string;
    readonly editedAt?: string;
}

export interface MessageMention {
    readonly type: 'self' | 'contact' | 'everyone';
    readonly identity: string;
    readonly name?: string;
}

export interface MessagePollChoice {
    readonly choiceId: number;
    readonly description: string;
    readonly voteCount: number;
    readonly votedByMe: boolean;
    readonly voters?: readonly { readonly identity?: string; readonly name: string }[];
}

export interface MessagePollData {
    readonly pollId: string;
    readonly creatorIdentity: string;
    readonly isCreator: boolean;
    readonly description: string;
    readonly state: 'open' | 'closed';
    readonly answerType: 'single' | 'multiple';
    readonly announceType: 'on-close' | 'on-every-vote';
    readonly numberOfParticipants: number;
    readonly choices: readonly MessagePollChoice[];
}

export interface MessageRecord {
    readonly id: string;
    readonly chatId: string;
    readonly ordinal: number;
    readonly kind: 'regular' | 'status' | 'deleted';
    readonly direction: 'inbound' | 'outbound' | 'status';
    readonly sender: MessageSender;
    readonly text?: string;
    readonly status: MessageStatusTimestamps;
    readonly file?: MessageFileMeta;
    readonly reactions?: readonly MessageReactionSummary[];
    readonly quotedMessageId?: string;
    readonly quote?: MessageQuotePreview;
    readonly history?: readonly MessageEditHistoryEntry[];
    readonly mentions?: readonly MessageMention[];
    readonly poll?: MessagePollData;
}

export interface MediaPayload {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
    readonly fileName?: string;
}

export interface RuntimeEvent {
    readonly type:
        | 'message.received'
        | 'message.sent'
        | 'message.status'
        | 'message.updated'
        | 'message.deleted'
        | 'conversation.updated'
        | 'connection.state';
    readonly chatId?: string | null;
    readonly dedupeKey?: string;
    readonly payload: Record<string, unknown>;
}

export interface SendFileInput {
    readonly bytes: Uint8Array;
    readonly fileName: string;
    readonly mediaType: string;
    readonly caption?: string;
    readonly sendAsFile?: boolean;
    readonly dimensions?: { readonly width: number; readonly height: number };
    readonly thumbnailBytes?: Uint8Array;
    readonly thumbnailMediaType?: string;
    readonly duration?: number;
}

export interface RetryPendingResult {
    readonly ok: boolean;
    readonly alreadySent?: boolean;
    readonly reason?: string;
}

export interface ToggleReactionResult {
    readonly ok: boolean;
    readonly applied: boolean;
    readonly emoji: string;
    readonly reason?: string;
}

export interface MessageMutationResult {
    readonly ok: boolean;
    readonly reason?: string;
}

export interface ForwardMessageResult {
    readonly ok: boolean;
    readonly forwardedTo: readonly string[];
    readonly reason?: string;
}

export interface CreatePollInput {
    readonly description: string;
    readonly choices: readonly string[];
    readonly answerType: 'single' | 'multiple';
    readonly announceType: 'on-close' | 'on-every-vote';
}

export interface MessageSearchHit {
    readonly chatId: string;
    readonly chatName: string;
    readonly messageId: string;
    readonly senderName: string;
    readonly text: string;
    readonly createdAt: string;
}

export interface ContactLookupResult {
    readonly identity: string;
    readonly status: 'new' | 'exists-direct' | 'exists-in-group' | 'invalid' | 'me';
    readonly chatId?: string;
}

export interface ThreemaAccountSettings {
    readonly identity?: string;
    readonly deviceName?: string;
    readonly d2mDeviceId?: string;
    readonly cspDeviceId?: string;
    readonly nickname?: string;
    readonly sendReadReceipts?: boolean;
    readonly sendTypingIndicator?: boolean;
    readonly blockUnknown?: boolean;
    readonly blockedIdentities: readonly string[];
}

export interface ThreemaAccountSettingsPatch {
    readonly nickname?: string;
    readonly deviceName?: string;
    readonly sendReadReceipts?: boolean;
    readonly sendTypingIndicator?: boolean;
    readonly blockUnknown?: boolean;
    readonly blockedIdentities?: readonly string[];
}

export interface ThreemaRuntime {
    getStatus(): RuntimeStatus;
    listConversations(): Promise<ConversationSummary[]>;
    getConversation(chatId: string): Promise<ConversationSummary | null>;
    getConversationDetails?(chatId: string): Promise<ConversationDetails | null>;
    getMessages(chatId: string, options: { readonly before?: string; readonly limit: number }): Promise<MessageRecord[]>;
    getMessagesAround?(chatId: string, messageId: string, limit?: number): Promise<MessageRecord[]>;
    sendTextMessage(
        chatId: string,
        input: { readonly text: string; readonly quoteMessageId?: string },
    ): Promise<{ readonly threemaMsgId: string }>;
    sendFileMessage(chatId: string, input: SendFileInput): Promise<{ readonly threemaMsgId: string }>;
    sendFilesMessage?(chatId: string, files: readonly SendFileInput[]): Promise<{ readonly threemaMsgId: string }>;
    createPoll?(chatId: string, input: CreatePollInput): Promise<{ readonly threemaMsgId: string }>;
    votePoll?(chatId: string, messageId: string, selectedChoiceIds: readonly number[]): Promise<MessageMutationResult>;
    closePoll?(chatId: string, messageId: string): Promise<MessageMutationResult>;
    setConversationPinned?(chatId: string, pinned: boolean): Promise<MessageMutationResult>;
    setConversationArchived?(chatId: string, archived: boolean): Promise<MessageMutationResult>;
    clearConversation?(chatId: string): Promise<MessageMutationResult>;
    deleteConversation?(chatId: string): Promise<MessageMutationResult>;
    sendTyping?(chatId: string, isTyping: boolean): Promise<void>;
    searchMessages?(query: string, limit?: number): Promise<MessageSearchHit[]>;
    lookupContact?(identity: string): Promise<ContactLookupResult>;
    createContact?(input: {
        readonly identity: string;
        readonly firstName?: string;
        readonly lastName?: string;
    }): Promise<{ readonly ok: boolean; readonly chatId?: string; readonly reason?: string }>;
    editContact?(
        chatId: string,
        input: { readonly firstName?: string; readonly lastName?: string },
    ): Promise<MessageMutationResult>;
    createGroup?(input: {
        readonly name: string;
        readonly memberIdentities: readonly string[];
    }): Promise<{ readonly ok: boolean; readonly chatId?: string; readonly reason?: string }>;
    updateGroup?(
        chatId: string,
        input: {
            readonly name?: string;
            readonly memberIdentities?: readonly string[];
            readonly removeMemberIdentity?: string;
        },
    ): Promise<MessageMutationResult>;
    leaveGroup?(chatId: string, deleteAfter?: boolean): Promise<MessageMutationResult>;
    disbandGroup?(chatId: string, deleteAfter?: boolean): Promise<MessageMutationResult>;
    deleteLeftGroup?(chatId: string): Promise<MessageMutationResult>;
    getAccountSettings?(): Promise<ThreemaAccountSettings>;
    updateAccountSettings?(patch: ThreemaAccountSettingsPatch): Promise<ThreemaAccountSettings>;
    retryPendingMessage?(chatId: string, messageId: string): Promise<RetryPendingResult>;
    toggleReaction?(
        chatId: string,
        messageId: string,
        emoji: string,
        action?: 'toggle' | 'add' | 'remove',
    ): Promise<ToggleReactionResult>;
    editMessage?(chatId: string, messageId: string, text: string): Promise<MessageMutationResult>;
    deleteMessage?(
        chatId: string,
        messageId: string,
        scope: 'everyone' | 'local',
    ): Promise<MessageMutationResult & { readonly scope?: 'everyone' | 'local' }>;
    forwardMessage?(
        fromChatId: string,
        messageId: string,
        targetChatIds: readonly string[],
    ): Promise<ForwardMessageResult>;
    markRead(chatId: string): Promise<void>;
    getMedia(chatId: string, messageId: string): Promise<MediaPayload | null>;
    getAvatar?(chatId: string): Promise<MediaPayload | null>;
    onEvent(listener: (event: RuntimeEvent) => void): () => void;
    close(): Promise<void>;
}

const CHAT_ID_PATTERN = /^(contact:[A-Z0-9*]{8}|group:[A-Z0-9*]{8}:[0-9a-f]{16}|group:uid:[0-9]+|conv:[0-9]+)$/;
const MESSAGE_ID_PATTERN = /^[0-9a-zA-Z_-]{1,64}$/;

export function isValidChatId(chatId: string): boolean {
    return CHAT_ID_PATTERN.test(chatId);
}

export function isValidMessageId(messageId: string): boolean {
    return MESSAGE_ID_PATTERN.test(messageId);
}
