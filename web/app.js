import {
  createBrowserNotificationsController,
  createChatActionsController,
  createFullTextSearchController,
  createTypingController,
  isDesktopAppHost,
} from './chat-actions.js?v=6';
import { DictationController } from './dictation.js?v=11';
import { EMOJI_SHORTCODES } from './emojis.js?v=8';
import { analyzeEmojiOnly, appendEmojifiedText, setEmojifiedText } from './emoji-render.js?v=15';
import { createManageDialogsController } from './manage-dialogs.js?v=5';
import {
  appendTextWithMentions,
  buildInlineMediaElement,
  buildPollElement,
  createMentionAutocomplete,
  createPollCreatorController,
  createVoiceNoteRecorder,
  revokeInlineMediaBlobs,
} from './media-composer.js?v=7';
import { createMessageActionsController } from './message-actions.js?v=8';
import {
  DELETED_MESSAGE_LABEL,
  STATUS_MESSAGE_FALLBACK,
  formatConversationPreview,
  formatNotificationPreview,
} from './message-preview.js?v=1';
import { appendFormattedThreemaText, stripThreemaFormatting } from './text-format.js?v=1';
import { cleanLinksInText } from './clean-links.js?v=1';
import {
  DEFAULT_LINK_PREVIEW_SEND_GRACE_MS,
  LinkPreviewClient,
  isValidLinkPreviewPayload,
  normalizeLinkPreviewUrl,
} from './link-preview-client.js?v=1';
import {
  SHARE_STORAGE_KEY,
  extractIncomingShareFromLocation,
  mergeSharedTextIntoDraft,
} from './share-target.js?v=1';
import {
  createSessionBootController,
  describeTransientReason,
  submitLoginToken,
} from './session-boot.js?v=1';
import {
  INITIAL_RENDER_COUNT,
  MessageHistoryStore,
  PREFETCH_PAGE_SIZE,
  PREFETCH_TARGET_BUFFER,
  PREPEND_BATCH_SIZE,
  TRIM_TAIL_KEEP_COUNT,
} from './message-history.js?v=3';
import { normalizeReplyBackend, normalizeSensitivity, WordPredictController } from './word-predict.js?v=15';

// Classic v1-style Threema WebGUI — zero innerHTML, strict CSP + Trusted Types compliant.

const EMOJI_ENTRIES = Object.entries(EMOJI_SHORTCODES);

function isCoarsePointer() {
  return window.matchMedia?.('(pointer: coarse)').matches === true;
}

function isStandalonePwa() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    window.navigator.standalone === true
  );
}

// Strict Trusted Types policy for Service Worker registration (only allows our own /sw.js).
const swUrlPolicy = window.trustedTypes?.createPolicy('threema-sw', {
  createScriptURL(url) {
    if (url === '/sw.js' || /^\/sw\.js\?v=[a-zA-Z0-9._-]+$/.test(url)) {
      return url;
    }
    throw new TypeError(`Blocked untrusted service worker URL: ${url}`);
  },
});

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const rawUrl = '/sw.js?v=34';
  const scriptUrl = swUrlPolicy ? swUrlPolicy.createScriptURL(rawUrl) : rawUrl;
  void navigator.serviceWorker
    .register(scriptUrl, { scope: '/', updateViaCache: 'none' })
    .catch(() => undefined);
}

const NAV_SESSION_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
let navLastDepth = 0;
// Coordinates programmatic history unwinds so Back from any chat ALWAYS lands on the chat list
// (never bouncing into a previous chat after deep-links, notifications, or group-member jumps).
let pendingNavSync = null;
let suppressChatInfoHistoryPop = false;
let suppressMediaHistoryPop = false;

function getListUrl() {
  return `${location.pathname || '/'}${location.search || ''}`;
}

function makeListHistoryState() {
  return { view: 'list', navSession: NAV_SESSION_ID, navDepth: 0 };
}

function makeChatHistoryState(chatId) {
  return { view: 'chat', chatId, navSession: NAV_SESSION_ID, navDepth: 1 };
}

const state = {
  authenticated: false,
  displayName: 'Threema',
  conversations: [],
  activeTab: 'chats',
  showArchived: false,
  unreadDividerMsgId: null,
  searchQuery: '',
  activeChatId: null,
  fetchGen: 0,
  chatInfoReqId: 0,
  chatInfoChatId: null,
  chatInfoEditing: false,
  chatInfoNavigatingToMember: false,
  chatDetailsCache: new Map(),
  hasNewMessagesBelow: false,
  draftsByChat: new Map(),
  starredByKey: new Map(),
  starredList: [],
  lastEventSeq: 0,
  ws: null,
  wsHasConnected: false,
  wsRetryMs: 1000,
  wsReconnectTimer: null,
  sending: false,
  pendingAttachment: null,
  pendingAttachments: [],
  pendingShare: null,
  sendAttachmentAsFile: false,
  linkPreviewEnabled: true,
  cleanLinksOnPaste: true,
  wordPredictEnabled: false,
  wordPredictSensitivity: 'balanced',
  wordPredictReplyBackend: 'local',
  linkPreviewGen: 0,
  pendingLinkPreview: null,
  dismissedLinkPreviewUrl: null,
  lastPastedLinkPreview: null,
  emojiMenu: {
    open: false,
    start: -1,
    end: -1,
    matches: [],
    selectedIndex: 0,
  },
};

const els = {
  bootView: document.getElementById('boot-view'),
  bootProgress: document.getElementById('boot-progress'),
  bootStatusText: document.getElementById('boot-status-text'),
  bootDetailText: document.getElementById('boot-detail-text'),
  bootRetryBtn: document.getElementById('boot-retry-btn'),
  bootLoginBtn: document.getElementById('boot-login-btn'),
  loginView: document.getElementById('login-view'),
  loginForm: document.getElementById('login-form'),
  tokenInput: document.getElementById('token-input'),
  loginError: document.getElementById('login-error'),
  loginSubmit: document.getElementById('login-submit'),
  appView: document.getElementById('app-view'),
  sidebarHeader: document.querySelector('.sidebar-header'),
  archiveBackBtn: document.getElementById('archive-back-btn'),
  headerDisplayName: document.getElementById('header-display-name'),
  connBadge: document.getElementById('conn-badge'),
  connLabel: document.getElementById('conn-label'),
  newChatBtn: document.getElementById('new-chat-btn'),
  starredBtn: document.getElementById('starred-btn'),
  starredDialog: document.getElementById('starred-dialog'),
  starredClose: document.getElementById('starred-close'),
  starredSearch: document.getElementById('starred-search'),
  starredList: document.getElementById('starred-list'),
  settingsBtn: document.getElementById('settings-btn'),
  settingsDialog: document.getElementById('settings-dialog'),
  settingsBack: document.getElementById('settings-back'),
  settingsTitle: document.getElementById('settings-title'),
  settingsClose: document.getElementById('settings-close'),
  settingsDiscardBar: document.getElementById('settings-discard-bar'),
  settingsDiscardConfirm: document.getElementById('settings-discard-confirm'),
  settingsDiscardCancel: document.getElementById('settings-discard-cancel'),
  settingsNav: document.getElementById('settings-nav'),
  settingsNavLogout: document.getElementById('settings-nav-logout'),
  settingsDetail: document.getElementById('settings-detail'),
  settingsAccountDirtyDot: document.getElementById('settings-account-dirty-dot'),
  settingsSubAppearance: document.getElementById('settings-sub-appearance'),
  settingsSubInput: document.getElementById('settings-sub-input'),
  settingsSubAccount: document.getElementById('settings-sub-account'),
  settingsSubApp: document.getElementById('settings-sub-app'),
  appearanceTabs: document.getElementById('appearance-tabs'),
  appearanceTabThemes: document.getElementById('appearance-tab-themes'),
  appearanceTabFonts: document.getElementById('appearance-tab-fonts'),
  appearanceThemesCount: document.getElementById('appearance-themes-count'),
  appearanceFontsCount: document.getElementById('appearance-fonts-count'),
  appearancePanelThemes: document.getElementById('appearance-panel-themes'),
  appearancePanelFonts: document.getElementById('appearance-panel-fonts'),
  schemeSegmented: document.getElementById('scheme-segmented'),
  schemeSystemLabel: document.getElementById('scheme-system-label'),
  themeGrid: document.getElementById('theme-grid'),
  fontGrid: document.getElementById('font-grid'),
  scaleSegmented: document.getElementById('scale-segmented'),
  linkPreviewSegmented: document.getElementById('link-preview-segmented'),
  cleanLinksSegmented: document.getElementById('clean-links-segmented'),
  wordPredictSegmented: document.getElementById('word-predict-segmented'),
  wordPredictStatusHint: document.getElementById('word-predict-status-hint'),
  wordPredictSensitivitySegmented: document.getElementById('word-predict-sensitivity-segmented'),
  wordPredictReplyBackendSegmented: document.getElementById('word-predict-reply-backend-segmented'),
  wordPredictKpiRow: document.getElementById('word-predict-kpi-row'),
  wordPredictKpi: document.getElementById('word-predict-kpi'),
  wordPredictKpiReset: document.getElementById('word-predict-kpi-reset'),
  settingsSyncBadge: document.getElementById('settings-sync-badge'),
  dictationSettingsBadge: document.getElementById('dictation-settings-badge'),
  dictationProviderRow: document.getElementById('dictation-provider-row'),
  dictationProviderSelect: document.getElementById('dictation-provider-select'),
  dictationProviderSegmented: document.getElementById('dictation-provider-segmented'),
  dictationSubcontrols: document.getElementById('dictation-subcontrols'),
  dictationLangSegmented: document.getElementById('dictation-lang-segmented'),
  dictationCleanupSegmented: document.getElementById('dictation-cleanup-segmented'),
  dictationManageDetails: document.getElementById('dictation-manage-details'),
  dictationCatalogList: document.getElementById('dictation-catalog-list'),
  dictationProviderForm: document.getElementById('dictation-provider-form'),
  sttFormTitle: document.getElementById('stt-form-title'),
  sttFormHint: document.getElementById('stt-form-hint'),
  sttFormApiKey: document.getElementById('stt-form-apikey'),
  sttFormModel: document.getElementById('stt-form-model'),
  sttFormBaseUrlGroup: document.getElementById('stt-form-baseurl-group'),
  sttFormBaseUrl: document.getElementById('stt-form-baseurl'),
  sttFormFeedback: document.getElementById('stt-form-feedback'),
  sttFormSave: document.getElementById('stt-form-save'),
  sttFormRemove: document.getElementById('stt-form-remove'),
  sttFormCancel: document.getElementById('stt-form-cancel'),
  installBtn: document.getElementById('install-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  sidebarTabBar: document.getElementById('sidebar-tab-bar'),
  tabChats: document.getElementById('tab-chats'),
  tabContacts: document.getElementById('tab-contacts'),
  searchToggle: document.getElementById('search-toggle'),
  searchBox: document.getElementById('search-box'),
  searchInput: document.getElementById('search-input'),
  shareTargetBanner: document.getElementById('share-target-banner'),
  shareTargetPreview: document.getElementById('share-target-preview'),
  shareTargetCancel: document.getElementById('share-target-cancel'),
  chatListScroll: document.getElementById('chat-list-scroll'),
  chatList: document.getElementById('chat-list'),
  archiveFooter: document.getElementById('archive-footer'),
  archiveFooterBtn: document.getElementById('archive-footer-btn'),
  archiveFooterLabel: document.getElementById('archive-footer-label'),
  searchResults: document.getElementById('search-results'),
  chatPane: document.getElementById('chat-pane'),
  backBtn: document.getElementById('back-btn'),
  chatHeaderInfoBtn: document.getElementById('chat-header-info-btn'),
  chatHeaderAvatar: document.getElementById('chat-header-avatar'),
  chatHeaderName: document.getElementById('chat-header-name'),
  chatHeaderId: document.getElementById('chat-header-id'),
  chatHeaderDots: document.getElementById('chat-header-dots'),
  chatHeaderTyping: document.getElementById('chat-header-typing'),
  chatReadonlyBanner: document.getElementById('chat-readonly-banner'),
  messagesScroll: document.getElementById('messages-scroll'),
  scrollBottomBtn: document.getElementById('scroll-bottom-btn'),
  dropOverlay: document.getElementById('drop-overlay'),
  attachmentBar: document.getElementById('attachment-bar'),
  attachmentThumb: document.getElementById('attachment-thumb'),
  attachmentName: document.getElementById('attachment-name'),
  attachmentInfo: document.getElementById('attachment-info'),
  attachmentList: document.getElementById('attachment-list'),
  attachmentSendAsFileWrap: document.getElementById('attachment-send-as-file-wrap'),
  attachmentSendAsFile: document.getElementById('attachment-send-as-file'),
  attachmentClear: document.getElementById('attachment-clear'),
  mentionPopover: document.getElementById('mention-popover'),
  composerMoreBtn: document.getElementById('composer-more-btn'),
  composerMorePopover: document.getElementById('composer-more-popover'),
  pollBtn: document.getElementById('poll-btn'),
  emojiPickerBtn: document.getElementById('emoji-picker-btn'),
  voiceRecordBtn: document.getElementById('voice-record-btn'),
  chatErrorBanner: document.getElementById('chat-error-banner'),
  chatErrorText: document.getElementById('chat-error-text'),
  chatErrorClose: document.getElementById('chat-error-close'),
  linkPreviewBar: document.getElementById('link-preview-bar'),
  linkPreviewTitle: document.getElementById('link-preview-title'),
  linkPreviewDesc: document.getElementById('link-preview-desc'),
  linkPreviewInsert: document.getElementById('link-preview-insert'),
  linkPreviewClear: document.getElementById('link-preview-clear'),
  composerForm: document.getElementById('composer-form'),
  composerInput: document.getElementById('composer-input'),
  composerWordGhost: document.getElementById('composer-word-ghost'),
  composerWordGhostInner: document.getElementById('composer-word-ghost-inner'),
  composerWordGhostPrefix: document.getElementById('composer-word-ghost-prefix'),
  composerWordGhostSuffix: document.getElementById('composer-word-ghost-suffix'),
  composerWordGhostBadge: document.getElementById('composer-word-ghost-badge'),
  composerPredictBar: document.getElementById('composer-predict-bar'),
  composerPredictChips: document.getElementById('composer-predict-chips'),
  composerPredictDismiss: document.getElementById('composer-predict-dismiss'),
  dictateBtn: document.getElementById('dictate-btn'),
  dictationBar: document.getElementById('dictation-bar'),
  dictationStatusText: document.getElementById('dictation-status-text'),
  dictationMeter: document.getElementById('dictation-meter'),
  dictationCancelBtn: document.getElementById('dictation-cancel-btn'),
  dictationError: document.getElementById('dictation-error'),
  dictationErrorText: document.getElementById('dictation-error-text'),
  dictationErrorClose: document.getElementById('dictation-error-close'),
  emojiPopover: document.getElementById('emoji-popover'),
  fileInput: document.getElementById('file-input'),
  attachBtn: document.getElementById('attach-btn'),
  sendBtn: document.getElementById('send-btn'),
  chatInfoDialog: document.getElementById('chat-info-dialog'),
  chatInfoTitle: document.getElementById('chat-info-title'),
  chatInfoError: document.getElementById('chat-info-error'),
  chatInfoBody: document.getElementById('chat-info-body'),
  chatInfoClose: document.getElementById('chat-info-close'),
  mediaDialog: document.getElementById('media-dialog'),
  mediaDialogTitle: document.getElementById('media-dialog-title'),
  mediaDialogImg: document.getElementById('media-dialog-img'),
  mediaDialogClose: document.getElementById('media-dialog-close'),
};

const DRAFTS_STORAGE_KEY = 'threema.drafts.v1';
let draftPersistTimer = null;

function loadPersistedDrafts() {
  try {
    const raw = localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && typeof v === 'string' && v.length > 0) {
        state.draftsByChat.set(k, v);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function writeDraftsToStorage() {
  try {
    const obj = {};
    let count = 0;
    for (const [k, v] of state.draftsByChat.entries()) {
      if (typeof v === 'string' && v.length > 0) {
        obj[k] = v;
        count++;
        if (count >= 100) break;
      }
    }
    if (count === 0) {
      localStorage.removeItem(DRAFTS_STORAGE_KEY);
    } else {
      localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(obj));
    }
  } catch {
    // ignore storage quota/privacy errors
  }
}

function scheduleDraftPersist() {
  clearTimeout(draftPersistTimer);
  draftPersistTimer = setTimeout(() => {
    draftPersistTimer = null;
    writeDraftsToStorage();
  }, 250);
}

function setDraft(chatId, value) {
  if (!chatId) return;
  const text = typeof value === 'string' ? value : '';
  if (text.length > 0) {
    state.draftsByChat.set(chatId, text);
  } else {
    state.draftsByChat.delete(chatId);
  }
  scheduleDraftPersist();
}

function captureActiveDraft() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const value = messageActions.isEditing()
    ? (messageActions.getSavedDraft() ?? '')
    : (els.composerInput?.value ?? '');
  if (value.length > 0) {
    state.draftsByChat.set(chatId, value);
  } else {
    state.draftsByChat.delete(chatId);
  }
}

function flushDraftsNow() {
  clearTimeout(draftPersistTimer);
  draftPersistTimer = null;
  captureActiveDraft();
  writeDraftsToStorage();
}

function clearAllDrafts() {
  clearTimeout(draftPersistTimer);
  draftPersistTimer = null;
  state.draftsByChat.clear();
  try {
    localStorage.removeItem(DRAFTS_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function showChatError(msg) {
  if (!els.chatErrorBanner || !els.chatErrorText) {
    if (msg) messageActions.showToast(msg, { durationMs: 6000 });
    return;
  }
  els.chatErrorText.textContent = msg || '';
  els.chatErrorBanner.hidden = !msg;
}

function clearChatError() {
  if (els.chatErrorBanner) els.chatErrorBanner.hidden = true;
  if (els.chatErrorText) els.chatErrorText.textContent = '';
}

function setChatInfoError(msg) {
  if (!els.chatInfoError) {
    if (msg) messageActions.showToast(msg, { durationMs: 6000 });
    return;
  }
  els.chatInfoError.textContent = msg || '';
  els.chatInfoError.hidden = !msg;
}

els.chatErrorClose?.addEventListener('click', () => clearChatError());
loadPersistedDrafts();

// Software Memory (restart^2 cold-boot idempotent workspace persistence + overlay stack isolation)
const WORKSPACE_STORAGE_KEY = 'threema.workspace.v1';
const workspaceMemory = (function createWorkspaceMemory() {
  let loaded = {
    activeChatId: null,
    activeTab: 'chats',
    sidebarScrollTop: 0,
    chatScrollById: {},
  };
  let hydratedSidebar = false;
  let chatScrollRestoring = false;
  let dirty = false;
  let persistTimer = null;
  const overlayStack = [];
  let searchOverlayActive = false;

  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.activeChatId === 'string' && parsed.activeChatId) {
          loaded.activeChatId = parsed.activeChatId;
        }
        if (parsed.activeTab === 'contacts' || parsed.activeTab === 'chats') {
          loaded.activeTab = parsed.activeTab;
        }
        if (typeof parsed.sidebarScrollTop === 'number' && parsed.sidebarScrollTop >= 0) {
          loaded.sidebarScrollTop = Math.round(parsed.sidebarScrollTop);
        }
        if (parsed.chatScrollById && typeof parsed.chatScrollById === 'object') {
          loaded.chatScrollById = { ...parsed.chatScrollById };
        }
      }
    }
  } catch {
    // ignore storage errors
  }

  function getSidebarScroller() {
    return els.chatListScroll || els.chatList;
  }

  function writeNow() {
    if (!dirty) return;
    try {
      const chatKeys = Object.keys(loaded.chatScrollById);
      if (chatKeys.length > 60) {
        const trimmed = {};
        for (const k of chatKeys.slice(-60)) trimmed[k] = loaded.chatScrollById[k];
        loaded.chatScrollById = trimmed;
      }
      localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(loaded));
    } catch {
      // ignore storage quota/privacy errors
    }
  }

  function scheduleWrite() {
    if (!dirty) return;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writeNow();
    }, 250);
  }

  function markDirtyAndSchedule() {
    dirty = true;
    scheduleWrite();
  }

  function setActiveChat(chatId) {
    loaded.activeChatId = chatId || null;
    markDirtyAndSchedule();
  }

  function setActiveTab(tab) {
    loaded.activeTab = tab === 'contacts' ? 'contacts' : 'chats';
    markDirtyAndSchedule();
  }

  function recordSidebarScroll() {
    const scroller = getSidebarScroller();
    if (!hydratedSidebar || !scroller) return;
    // Never overwrite baseline scroll while a transient overlay (search or archive) is active,
    // or when the container is unhydrated / hidden (0x0 cold-start).
    if (state.searchQuery.trim() || state.showArchived || overlayStack.length > 0) return;
    if (scroller.clientHeight <= 0 || scroller.scrollHeight <= scroller.clientHeight) return;
    loaded.sidebarScrollTop = Math.round(scroller.scrollTop);
    markDirtyAndSchedule();
  }

  function pushOverlay(kind) {
    const scroller = getSidebarScroller();
    overlayStack.push({ kind, scrollTop: scroller ? scroller.scrollTop : 0 });
  }

  function popOverlay(kind) {
    const idx = overlayStack.findLastIndex((e) => e.kind === kind);
    if (idx < 0) return null;
    const [entry] = overlayStack.splice(idx, 1);
    return entry;
  }

  function setSearchOverlay(active) {
    const next = Boolean(active);
    if (next === searchOverlayActive) return null;
    searchOverlayActive = next;
    if (next) {
      pushOverlay('search');
      return null;
    }
    return popOverlay('search');
  }

  function beginChatRestore() {
    chatScrollRestoring = true;
  }

  function finishChatRestore() {
    requestAnimationFrame(() => {
      chatScrollRestoring = false;
    });
  }

  function captureChatScroll(chatId) {
    if (chatScrollRestoring) return;
    const scroller = els.messagesScroll;
    if (!chatId || !scroller || scroller.clientHeight <= 0 || scroller.scrollHeight <= 0) return;
    const rows = scroller.querySelectorAll('.msg-row[data-message-id]');
    if (rows.length === 0) return;
    const atBottom = isNearBottom(scroller);
    if (atBottom) {
      loaded.chatScrollById[chatId] = { atBottom: true, scrollTop: Math.round(scroller.scrollTop), anchorMsgId: null, anchorOffset: 0 };
      markDirtyAndSchedule();
      return;
    }
    const scrollerTop = scroller.getBoundingClientRect().top;
    let anchorMsgId = null;
    let anchorOffset = 0;
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      if (r.bottom >= scrollerTop + 4) {
        anchorMsgId = row.dataset.messageId || null;
        anchorOffset = Math.round(r.top - scrollerTop);
        break;
      }
    }
    loaded.chatScrollById[chatId] = {
      atBottom: false,
      scrollTop: Math.round(scroller.scrollTop),
      anchorMsgId,
      anchorOffset,
    };
    markDirtyAndSchedule();
  }

  function getChatScroll(chatId) {
    const entry = chatId ? loaded.chatScrollById[chatId] : null;
    return entry && typeof entry === 'object' ? entry : null;
  }

  function restoreChatScroll(chatId) {
    const scroller = els.messagesScroll;
    const saved = getChatScroll(chatId);
    if (!scroller || !saved || saved.atBottom) return false;
    if (saved.anchorMsgId) {
      const el = scroller.querySelector(`.msg-row[data-message-id="${CSS.escape(saved.anchorMsgId)}"]`);
      if (el instanceof HTMLElement) {
        const scrollerTop = scroller.getBoundingClientRect().top;
        const delta = el.getBoundingClientRect().top - scrollerTop - (Number(saved.anchorOffset) || 0);
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        return true;
      }
    }
    if (typeof saved.scrollTop === 'number' && saved.scrollTop >= 0) {
      scroller.scrollTop = Math.min(saved.scrollTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
      return true;
    }
    return false;
  }

  function hydrateSidebarOnce() {
    if (hydratedSidebar) return;
    const scroller = getSidebarScroller();
    if (!scroller || scroller.clientHeight <= 0 || els.chatList.children.length === 0) return;
    hydratedSidebar = true;
    if (!state.searchQuery.trim() && !state.showArchived && loaded.sidebarScrollTop > 0) {
      scroller.scrollTop = Math.min(loaded.sidebarScrollTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
    }
  }

  function flushNow() {
    clearTimeout(persistTimer);
    persistTimer = null;
    if (state.activeChatId && !chatScrollRestoring) {
      captureChatScroll(state.activeChatId);
    }
    recordSidebarScroll();
    writeNow();
  }

  function clearAll() {
    clearTimeout(persistTimer);
    persistTimer = null;
    loaded = { activeChatId: null, activeTab: 'chats', sidebarScrollTop: 0, chatScrollById: {} };
    dirty = false;
    overlayStack.length = 0;
    searchOverlayActive = false;
    try {
      localStorage.removeItem(WORKSPACE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  return {
    getSavedActiveChatId: () => loaded.activeChatId,
    getSavedActiveTab: () => loaded.activeTab,
    setActiveChat,
    setActiveTab,
    recordSidebarScroll,
    pushOverlay,
    popOverlay,
    setSearchOverlay,
    beginChatRestore,
    finishChatRestore,
    captureChatScroll,
    getChatScroll,
    restoreChatScroll,
    hydrateSidebarOnce,
    flushNow,
    clearAll,
  };
})();

if (workspaceMemory.getSavedActiveTab() === 'contacts') {
  state.activeTab = 'contacts';
}

// W3C ARIA APG helpers for roving-tabindex radiogroups & tablists
function syncRadioGroupTabindex(group) {
  if (!group) return;
  const radios = [...group.querySelectorAll('[role="radio"]')].filter((el) => !el.hidden);
  if (radios.length === 0) return;
  const checked = radios.find((r) => r.getAttribute('aria-checked') === 'true') || radios[0];
  for (const r of radios) {
    r.tabIndex = r === checked ? 0 : -1;
  }
}

function wireAriaRadioGroups() {
  document.addEventListener('keydown', (ev) => {
    const target = ev.target instanceof HTMLElement ? ev.target : null;
    if (!target || target.getAttribute('role') !== 'radio') return;
    const group = target.closest('[role="radiogroup"]');
    if (!group) return;
    const keys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(ev.key)) return;
    const radios = [...group.querySelectorAll('[role="radio"]')].filter(
      (el) => !el.hidden && !el.disabled && el.getAttribute('aria-disabled') !== 'true',
    );
    if (radios.length <= 1) return;
    const idx = radios.indexOf(target);
    if (idx < 0) return;
    ev.preventDefault();
    let nextIdx = idx;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') nextIdx = (idx + 1) % radios.length;
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') nextIdx = (idx - 1 + radios.length) % radios.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = radios.length - 1;
    const next = radios[nextIdx];
    if (next) {
      for (const r of radios) r.tabIndex = r === next ? 0 : -1;
      next.focus({ preventScroll: true });
      next.click();
    }
  });
  for (const group of document.querySelectorAll('[role="radiogroup"]')) {
    syncRadioGroupTabindex(group);
  }
}
wireAriaRadioGroups();

let activeJumpSeq = 0;
let isProgrammaticJumpActive = false;
const highlightTimers = new WeakMap();

// await native scrollTo() Promise with scrollend + idle fallback
function scrollContainerToAsync(scroller, options) {
  const result = scroller.scrollTo(options);
  if (result instanceof Promise) {
    return result;
  }
  if (options?.behavior === 'instant' || options?.behavior === 'auto') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timeoutId = 0;
    const finish = () => {
      clearTimeout(timeoutId);
      scroller.removeEventListener('scrollend', finish);
      scroller.removeEventListener('scroll', onScroll);
      resolve();
    };
    const onScroll = () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(finish, 110);
    };
    scroller.addEventListener('scrollend', finish, { once: true });
    scroller.addEventListener('scroll', onScroll, { passive: true });
    timeoutId = setTimeout(finish, 120);
  });
}

async function jumpToMessageElement(messageId) {
  if (!messageId || !els.messagesScroll) return;
  const targetIdStr = String(messageId);
  const chatId = state.activeChatId;
  if (!chatId) return;
  const gen = state.fetchGen;
  const jumpId = ++activeJumpSeq;
  isProgrammaticJumpActive = true;

  const findTarget = () =>
    els.messagesScroll?.querySelector?.(`.msg-row[data-message-id="${CSS.escape(targetIdStr)}"]`);

  try {
    let target = findTarget();

    // 1. Check warm client RAM buffer (`readyOlder`) synchronously before hitting the network
    if (!target) {
      const prevFirst = messageHistory.getRendered(chatId)[0];
      const revealed = messageHistory.revealCachedMessage(chatId, targetIdStr, { contextBefore: 12 });
      if (revealed.found === 'readyOlder' && revealed.prepended.length > 0) {
        prependOlderMessagesToDom(chatId, revealed.prepended, prevFirst);
        target = findTarget();
      } else if (revealed.found === 'rendered') {
        renderMessages(chatId, { stickBottom: false, preserveScroll: true });
        target = findTarget();
      }
    }

    // 2. Bounded contiguous backward paging (up to 5 pages = ~300 msgs, served from server RAM cache)
    //    so yesterday's quotes keep a gap-free thread all the way down to the bottom.
    if (!target && messageHistory.hasMoreRemote(chatId)) {
      for (let hop = 0; hop < 5 && !target && messageHistory.hasMoreRemote(chatId); hop++) {
        const cursor = messageHistory.getOldestKnownId(chatId);
        if (!cursor) break;
        let page = null;
        try {
          page = await fetchOlderPageFromServer(chatId, cursor, PREFETCH_PAGE_SIZE);
        } catch {
          break;
        }
        if (jumpId !== activeJumpSeq || state.activeChatId !== chatId || gen !== state.fetchGen) return;
        if (!page) break;
        const added = messageHistory.applyOlderPage(chatId, page.messages, {
          hasMore: page.hasMore,
          cursorId: cursor,
        });
        const prevFirst = messageHistory.getRendered(chatId)[0];
        const revealed = messageHistory.revealCachedMessage(chatId, targetIdStr, { contextBefore: 12 });
        if (revealed.found === 'readyOlder' && revealed.prepended.length > 0) {
          prependOlderMessagesToDom(chatId, revealed.prepended, prevFirst);
          target = findTarget();
          break;
        }
        if (added === 0) break;
      }
    }

    // 3. Deep-history fallback: load dedicated context window around target message
    if (!target) {
      try {
        const res = await apiFetch(
          `/v1/conversations/${encodeURIComponent(chatId)}/messages?around=${encodeURIComponent(targetIdStr)}&limit=50`,
        );
        if (jumpId !== activeJumpSeq || state.activeChatId !== chatId || gen !== state.fetchGen) return;
        if (res.ok) {
          const data = await res.json();
          const fetched = Array.isArray(data.messages) ? data.messages : [];
          if (fetched.length > 0) {
            const ctx = messageHistory.applyContextWindow(chatId, fetched, targetIdStr, {
              contextBefore: 12,
              hasMoreOlder: data.hasMore !== false,
            });
            if (ctx.applied) {
              renderMessages(chatId, { stickBottom: false, preserveScroll: true });
              target = findTarget();
            }
          }
        }
      } catch {
        // ignore
      }
    }

    if (jumpId !== activeJumpSeq || state.activeChatId !== chatId) return;
    if (!target) {
      messageActions.showToast('Nachricht konnte nicht im Verlauf gefunden werden');
      return;
    }

    const scrollEl = els.messagesScroll;

    // 4. If target sits right at the top boundary and older buffer is warm, reveal a small cushion upfront
    //    so centering doesn't slam into scrollTop=0 and immediately trigger top-prepend after release.
    let rows = Array.from(scrollEl.querySelectorAll('.msg-row'));
    let targetIdx = rows.indexOf(target);
    if (targetIdx >= 0 && targetIdx < 6 && messageHistory.getReadyOlderCount(chatId) > 0) {
      const prevFirst = messageHistory.getRendered(chatId)[0];
      const cushion = messageHistory.drainOlderBatch(chatId, 12);
      if (cushion.length > 0) {
        prependOlderMessagesToDom(chatId, cushion, prevFirst);
        target = findTarget() || target;
        rows = Array.from(scrollEl.querySelectorAll('.msg-row'));
        targetIdx = rows.indexOf(target);
      }
    }

    // 5. Materialize true layout heights (clear .cv-auto content-visibility placeholders) on all rows
    //    from the top through target + 1 viewport BEFORE measuring scroll coordinates.
    const unDeferEnd = targetIdx >= 0 ? Math.min(rows.length - 1, targetIdx + VISIBLE_ABOVE_FOLD_COUNT) : rows.length - 1;
    for (let i = 0; i <= unDeferEnd; i++) {
      rows[i]?.classList?.remove('cv-auto');
    }
    void scrollEl.scrollHeight;

    const computeCenteredScrollTop = () => {
      const sRect = scrollEl.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const targetTopInContent = scrollEl.scrollTop + (tRect.top - sRect.top);
      const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      const centered = targetTopInContent - Math.max(0, (scrollEl.clientHeight - tRect.height) / 2);
      return Math.max(0, Math.min(maxTop, Math.round(centered)));
    };

    const prefersReducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    let desiredTop = computeCenteredScrollTop();
    const viewH = Math.max(320, scrollEl.clientHeight || 0);

    // Long-distance warp: jump instantly to 1.1 viewports away, then smoothly glide into center
    if (!prefersReducedMotion && Math.abs(desiredTop - scrollEl.scrollTop) > viewH * 3) {
      const dir = scrollEl.scrollTop > desiredTop ? 1 : -1;
      const maxTop = Math.max(0, scrollEl.scrollHeight - viewH);
      scrollEl.scrollTop = Math.max(0, Math.min(maxTop, desiredTop + Math.round(dir * viewH * 1.1)));
      desiredTop = computeCenteredScrollTop();
    }

    await scrollContainerToAsync(scrollEl, {
      top: desiredTop,
      behavior: prefersReducedMotion ? 'instant' : 'smooth',
    });

    if (jumpId !== activeJumpSeq || state.activeChatId !== chatId || !target.isConnected) return;

    // Final precision snap if any offscreen media decoded during the glide
    const settledTop = computeCenteredScrollTop();
    if (Math.abs(settledTop - scrollEl.scrollTop) > 24) {
      scrollEl.scrollTop = settledTop;
    }
    updateScrollBottomButton();

    const prevTimer = highlightTimers.get(target);
    if (prevTimer) clearTimeout(prevTimer);
    target.classList.remove('is-highlighted');
    void target.offsetWidth;
    target.classList.add('is-highlighted');
    const timer = setTimeout(() => {
      target.classList.remove('is-highlighted');
      highlightTimers.delete(target);
    }, 1800);
    highlightTimers.set(target, timer);
  } finally {
    if (jumpId === activeJumpSeq) {
      requestAnimationFrame(() => {
        if (jumpId === activeJumpSeq) {
          isProgrammaticJumpActive = false;
        }
      });
    }
  }
}

function starKey(chatId, messageId) {
  return `${chatId}\x1f${String(messageId)}`;
}

function isMessageStarred(chatId, messageId) {
  return state.starredByKey.has(starKey(chatId, messageId));
}

function setStarredRecords(records) {
  state.starredByKey.clear();
  const list = Array.isArray(records) ? records : [];
  state.starredList = list;
  for (const r of list) {
    if (r && r.chatId && r.messageId) {
      state.starredByKey.set(starKey(r.chatId, r.messageId), r);
    }
  }
  updateStarredBadge();
}

function updateStarredBadge() {
  if (!els.starredBtn) return;
  const count = state.starredByKey.size;
  els.starredBtn.classList.toggle('has-starred', count > 0);
  els.starredBtn.title = count > 0 ? `Markierte Nachrichten (${count})` : 'Markierte Nachrichten';
  els.starredBtn.setAttribute(
    'aria-label',
    count > 0 ? `Markierte Nachrichten anzeigen (${count})` : 'Markierte Nachrichten anzeigen',
  );
}

function applyStarChange(chatId, messageId, starred, record) {
  const key = starKey(chatId, messageId);
  if (starred && record) {
    state.starredByKey.set(key, record);
    state.starredList = [record, ...state.starredList.filter((r) => starKey(r.chatId, r.messageId) !== key)];
  } else if (starred) {
    const fallback = { chatId, messageId: String(messageId), senderName: '', textPreview: '', messageCreatedAt: '', starredAtMs: Date.now() };
    state.starredByKey.set(key, fallback);
    state.starredList = [fallback, ...state.starredList.filter((r) => starKey(r.chatId, r.messageId) !== key)];
  } else {
    state.starredByKey.delete(key);
    state.starredList = state.starredList.filter((r) => starKey(r.chatId, r.messageId) !== key);
  }
  updateStarredBadge();
  if (state.activeChatId === chatId) {
    renderMessages(chatId, { stickBottom: false });
  }
  if (els.starredDialog?.open) {
    renderStarredDialogList();
  }
}

async function refreshStarredMessages() {
  try {
    const res = await apiFetch('/v1/starred-messages');
    if (!res.ok) return;
    const data = await res.json();
    setStarredRecords(data.starred);
    if (state.activeChatId) {
      renderMessages(state.activeChatId, { stickBottom: false });
    }
    if (els.starredDialog?.open) {
      renderStarredDialogList();
    }
  } catch {
    // ignore transient error on boot
  }
}

function renderStarredDialogList() {
  if (!els.starredList) return;
  const q = (els.starredSearch?.value || '').trim().toLowerCase();
  const convById = new Map(state.conversations.map((c) => [c.chatId, c]));
  const items = state.starredList.filter((r) => {
    if (!q) return true;
    const convName = (convById.get(r.chatId)?.displayName || r.chatId || '').toLowerCase();
    return (
      convName.includes(q) ||
      (r.senderName || '').toLowerCase().includes(q) ||
      (r.textPreview || '').toLowerCase().includes(q)
    );
  });

  const frag = document.createDocumentFragment();
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'forward-empty';
    empty.textContent =
      state.starredList.length === 0
        ? 'Noch keine Nachrichten mit Stern markiert.'
        : 'Keine passenden markierten Nachrichten gefunden.';
    frag.appendChild(empty);
  } else {
    for (const item of items) {
      const conv = convById.get(item.chatId);
      const row = document.createElement('div');
      row.className = 'starred-row';
      row.dataset.chatId = item.chatId;
      row.dataset.messageId = item.messageId;

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'starred-row-main';

      const meta = document.createElement('div');
      meta.className = 'starred-row-meta';
      const title = document.createElement('span');
      title.className = 'starred-row-chat';
      const chatLabel = conv?.displayName || item.chatId;
      const senderPart = item.senderName && item.senderName !== chatLabel ? ` · ${item.senderName}` : '';
      setEmojifiedText(title, `${chatLabel}${senderPart}`);
      meta.appendChild(title);
      if (item.messageCreatedAt) {
        const dt = document.createElement('span');
        dt.className = 'starred-row-time';
        dt.textContent = formatDayLabel(item.messageCreatedAt);
        meta.appendChild(dt);
      }

      const preview = document.createElement('div');
      preview.className = 'starred-row-preview';
      setEmojifiedText(preview, item.textPreview || 'Nachricht');

      mainBtn.append(meta, preview);
      mainBtn.addEventListener('click', async () => {
        if (els.starredDialog?.open) els.starredDialog.close();
        await openConversation(item.chatId);
        await jumpToMessageElement(item.messageId);
      });

      const unstarBtn = document.createElement('button');
      unstarBtn.type = 'button';
      unstarBtn.className = 'icon-btn starred-row-remove';
      unstarBtn.title = 'Stern entfernen';
      unstarBtn.setAttribute('aria-label', 'Stern entfernen');
      unstarBtn.textContent = '✕';
      unstarBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        try {
          const res = await apiFetch(
            `/v1/conversations/${encodeURIComponent(item.chatId)}/messages/${encodeURIComponent(item.messageId)}/star`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ starred: false }),
            },
          );
          if (res.ok) {
            applyStarChange(item.chatId, item.messageId, false, null);
            messageActions.showToast('Markierung entfernt');
          }
        } catch {
          messageActions.showToast('Entfernen fehlgeschlagen');
        }
      });

      row.append(mainBtn, unstarBtn);
      frag.appendChild(row);
    }
  }
  els.starredList.replaceChildren(frag);
}

const messageActions = createMessageActionsController({
  apiFetch: (...args) => apiFetch(...args),
  getActiveChatId: () => state.activeChatId,
  getConversations: () => state.conversations,
  isActiveChatReadOnly: () => {
    const conv = state.conversations.find((c) => c.chatId === state.activeChatId);
    return Boolean(conv?.isLeft || conv?.isDisabled);
  },
  isMessageStarred: (chatId, messageId) => isMessageStarred(chatId, messageId),
  onStarChanged: (chatId, messageId, starred, record) => applyStarChange(chatId, messageId, starred, record),
  composerInput: els.composerInput,
  updateSendButtonState: () => updateSendButtonState(),
  onMessagesMutated: async (chatId, { stickBottom = false } = {}) => {
    const tasks = [refreshConversations()];
    if (state.activeChatId === chatId) {
      tasks.push(loadMessages(chatId, { stickBottom, gen: state.fetchGen }));
    }
    await Promise.all(tasks);
  },
  onLocalMessageRemoved: (chatId, messageId) => {
    messageHistory.removeMessage(chatId, messageId);
    if (state.activeChatId === chatId) {
      renderMessages(chatId, { stickBottom: false });
    }
  },
  onJumpToMessage: (messageId) => jumpToMessageElement(messageId),
});

const pollCreator = createPollCreatorController({
  apiFetch: (...args) => apiFetch(...args),
  getActiveChatId: () => state.activeChatId,
  onCreated: async (chatId) => {
    const tasks = [refreshConversations()];
    if (state.activeChatId === chatId) {
      tasks.push(loadMessages(chatId, { stickBottom: true, gen: state.fetchGen }));
    }
    await Promise.all(tasks);
  },
  showToast: (m, opts) => messageActions.showToast(m, opts),
});

const voiceRecorder = createVoiceNoteRecorder({
  getActiveChatId: () => state.activeChatId,
  onSendAudioBlob: async (chatId, blob, durationSec, mimeType) => {
    const cleanMime = String(mimeType || 'audio/ogg').split(';')[0].trim().toLowerCase();
    const ext = cleanMime.includes('ogg') ? 'ogg' : cleanMime.includes('mp4') ? 'm4a' : 'webm';
    const fileName = `voice-${Date.now()}.${ext}`;
    const buf = await blob.arrayBuffer();
    const dataBase64 = arrayBufferToBase64(buf);
    const idemKey = crypto.randomUUID ? crypto.randomUUID() : `voice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      const res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/files`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': idemKey,
        },
        body: JSON.stringify({
          fileName,
          mediaType: cleanMime,
          dataBase64,
          sendAsFile: false,
          duration: durationSec,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        messageActions.showToast(err?.error?.message || `Sprachnachricht fehlgeschlagen (${res.status})`);
        return;
      }
      messageActions.showToast('Sprachnachricht gesendet');
      const tasks = [refreshConversations()];
      if (state.activeChatId === chatId) {
        tasks.push(loadMessages(chatId, { stickBottom: true, gen: state.fetchGen }));
      }
      await Promise.all(tasks);
    } catch {
      messageActions.showToast('Sprachnachricht konnte nicht gesendet werden');
    }
  },
  showToast: (m, opts) => messageActions.showToast(m, opts),
});

const mentionAutocomplete = createMentionAutocomplete({
  composerInput: els.composerInput,
  popoverEl: els.mentionPopover,
  apiFetch: (...args) => apiFetch(...args),
  getActiveConversation: () => state.conversations.find((c) => c.chatId === state.activeChatId) || null,
  getRenderedMessages: (chatId) => messageHistory.getRendered(chatId),
  onInsert: () => updateSendButtonState(),
});

const chatActions = createChatActionsController({
  apiFetch: (...args) => apiFetch(...args),
  getActiveChatId: () => state.activeChatId,
  onConversationsMutated: async () => {
    await refreshConversations();
  },
  onConversationCleared: async (chatId) => {
    messageHistory.clearChat(chatId);
    if (state.activeChatId === chatId) {
      renderMessages(chatId, { stickBottom: false });
    }
    await refreshConversations();
  },
  onConversationDeleted: async (chatId) => {
    messageHistory.clearChat(chatId);
    if (state.activeChatId === chatId) {
      closeConversation();
    }
    await refreshConversations();
  },
  showToast: (m, opts) => messageActions.showToast(m, opts),
});

const typingCtrl = createTypingController({
  apiFetch: (...args) => apiFetch(...args),
  getActiveChatId: () => state.activeChatId,
});

const fullTextSearch = createFullTextSearchController({
  apiFetch: (...args) => apiFetch(...args),
  resultsEl: els.searchResults,
  onSelectHit: async (chatId, messageId) => {
    await openConversation(chatId);
    if (state.activeChatId === chatId) {
      await jumpToMessageElement(messageId);
    }
  },
});

const browserNotifications = createBrowserNotificationsController({
  onOpenChat: (chatId) => openConversation(chatId),
  showToast: (m, opts) => messageActions.showToast(m, opts),
});

let settingsNav = null;

const manageDialogs = createManageDialogsController({
  apiFetch: (...args) => apiFetch(...args),
  getConversations: () => state.conversations,
  onConversationsMutated: async () => {
    await refreshConversations();
  },
  onOpenChat: (chatId) => openConversation(chatId),
  showToast: (m, opts) => messageActions.showToast(m, opts),
  onAccountDirtyChange: (dirty) => {
    settingsNav?.onAccountDirtyChange(dirty);
  },
  onAccountStateChange: () => {
    settingsNav?.updateOverviewSubtitles();
  },
});

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvg(viewBox, width, height, paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function makePersonIcon(isGroup, size = 24) {
  if (isGroup) {
    return createSvg('0 0 24 24', size, size, [
      'M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z',
    ]);
  }
  return createSvg('0 0 24 24', size, size, [
    'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
  ]);
}

function makeStatusIcon(kind) {
  if (kind === 'read') {
    // Classic Threema eye icon
    return createSvg('0 0 24 24', 14, 14, [
      'M12 5C7 5 2.73 8.11 1 12.5 2.73 16.89 7 20 12 20s9.27-3.11 11-7.5C21.27 8.11 17 5 12 5zm0 12.5A5 5 0 1 1 12 7.5a5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    ]);
  }
  if (kind === 'delivered') {
    return createSvg('0 0 24 24', 14, 14, [
      'M18 7l-1.41-1.41-6.34 6.34 1.41 1.41L18 7zm4.24-1.41L11.66 16.17 7.48 12l-1.41 1.41L11.66 19l12-12-1.42-1.41zM.41 13.41L6 19l1.41-1.41L1.83 12 .41 13.41z',
    ]);
  }
  if (kind === 'sent') {
    return createSvg('0 0 24 24', 14, 14, [
      'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    ]);
  }
  if (kind === 'pending') {
    return createSvg('0 0 24 24', 13, 13, [
      'M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z',
    ]);
  }
  if (kind === 'error') {
    return createSvg('0 0 24 24', 14, 14, [
      'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z',
    ]);
  }
  if (kind === 'inbound') {
    return createSvg('0 0 24 24', 13, 13, [
      'M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z',
    ]);
  }
  return null;
}

function deriveMessageStatus(msg) {
  const st = msg?.status;
  if (st?.errorAt) return 'error';
  if (st?.readAt) return 'read';
  if (st?.deliveredAt) return 'delivered';
  if (st?.sentAt) return 'sent';
  return 'pending';
}

function setAvatarElement(el, conv, small = false) {
  const key = `${conv?.chatId || ''}|${Boolean(conv?.hasAvatar)}|${conv?.color || ''}|${conv?.type || ''}|${small ? 's' : 'm'}`;
  if (el.dataset.avatarKey === key) {
    return;
  }
  el.dataset.avatarKey = key;
  el.className = small ? 'avatar avatar-sm' : 'avatar';
  if (conv && conv.color) {
    el.classList.add('color-' + conv.color);
  }
  if (conv && conv.hasAvatar && conv.chatId) {
    const img = document.createElement('img');
    img.className = 'avatar-img';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = `/v1/conversations/${encodeURIComponent(conv.chatId)}/avatar`;
    img.addEventListener(
      'error',
      () => {
        el.replaceChildren(makePersonIcon(conv?.type === 'group', small ? 22 : 26));
      },
      { once: true },
    );
    el.replaceChildren(img);
    return;
  }
  el.replaceChildren(makePersonIcon(conv?.type === 'group', small ? 22 : 26));
}

// Cached Intl formatters (~65x faster than repeated Date.prototype.toLocale*String in hot render loops)
const FMT_TIME = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const FMT_SHORT_DATE = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short' });
const FMT_LONG_DATE = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });

let cachedDayCheckMs = 0;
let cachedTodayKey = 0;
let cachedYesterdayKey = 0;

function localDayKey(d) {
  return d.getFullYear() * 10000 + d.getMonth() * 100 + d.getDate();
}

function getTodayKeys() {
  const nowMs = Date.now();
  if (nowMs - cachedDayCheckMs >= 30_000 || cachedTodayKey === 0) {
    const now = new Date(nowMs);
    cachedTodayKey = localDayKey(now);
    const yesterday = new Date(nowMs);
    yesterday.setDate(now.getDate() - 1);
    cachedYesterdayKey = localDayKey(yesterday);
    cachedDayCheckMs = nowMs;
  }
  return { todayKey: cachedTodayKey, yesterdayKey: cachedYesterdayKey };
}

function formatListTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const { todayKey, yesterdayKey } = getTodayKeys();
  const key = localDayKey(d);
  if (key === todayKey) {
    return FMT_TIME.format(d);
  }
  if (key === yesterdayKey) {
    return 'Gestern, ' + FMT_TIME.format(d);
  }
  return FMT_SHORT_DATE.format(d) + ', ' + FMT_TIME.format(d);
}

function formatDayLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const { todayKey, yesterdayKey } = getTodayKeys();
  const key = localDayKey(d);
  if (key === todayKey) return 'Heute';
  if (key === yesterdayKey) return 'Gestern';
  return FMT_LONG_DATE.format(d);
}

function formatClock(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return FMT_TIME.format(d);
}

function appendLinkifiedText(parent, text) {
  appendFormattedThreemaText(parent, text, appendEmojifiedText);
}

function updateConnectionBadge(mode, text) {
  els.connBadge.className = 'conn-badge conn-' + mode;
  els.connLabel.textContent = text;
}

function updateDocumentTitle() {
  const unread = state.conversations.reduce((sum, c) => sum + (Number(c.unreadCount) || 0), 0);
  document.title = unread > 0 ? `(${unread}) Threema` : 'Threema';
  if ('setAppBadge' in navigator) {
    if (unread > 0) {
      void navigator.setAppBadge(unread).catch(() => undefined);
    } else if ('clearAppBadge' in navigator) {
      void navigator.clearAppBadge().catch(() => undefined);
    }
  }
}

function syncArchiveHeader() {
  const inArchive = Boolean(state.showArchived);
  if (els.sidebarHeader) {
    els.sidebarHeader.classList.toggle('is-archive-view', inArchive);
  }
  if (els.archiveBackBtn) {
    els.archiveBackBtn.hidden = !inArchive;
  }
  if (els.headerDisplayName) {
    setEmojifiedText(els.headerDisplayName, inArchive ? 'Archivierte Chats' : state.displayName || 'Threema');
  }
  if (els.connBadge) {
    els.connBadge.hidden = inArchive;
  }
  if (els.newChatBtn) {
    els.newChatBtn.hidden = inArchive;
  }
  if (els.settingsBtn) {
    els.settingsBtn.hidden = inArchive;
  }
  if (els.sidebarTabBar) {
    els.sidebarTabBar.hidden = inArchive;
  }
  if (els.chatList) {
    els.chatList.setAttribute('aria-label', inArchive ? 'Archivierte Chats' : 'Chatliste');
  }
}

function setArchiveView(open, { focusTarget = false } = {}) {
  const next = Boolean(open);
  if (state.showArchived === next) {
    syncArchiveHeader();
    return;
  }
  if (next) {
    workspaceMemory.pushOverlay('archive');
  }
  const restored = next ? null : workspaceMemory.popOverlay('archive');
  state.showArchived = next;
  syncArchiveHeader();
  renderChatList();
  const scroller = els.chatListScroll || els.chatList;
  if (scroller) {
    scroller.scrollTop = next ? 0 : (restored?.scrollTop ?? 0);
  }
  if (focusTarget) {
    if (next) {
      els.archiveBackBtn?.focus();
    } else if (!els.archiveFooter?.hidden) {
      els.archiveFooterBtn?.focus();
    } else {
      els.tabChats?.focus();
    }
  }
}

function formatArchivedChatsLabel(count) {
  return count === 1 ? '1 archivierter Chat' : `${count} archivierte Chats`;
}

function filteredConversations() {
  const q = state.searchQuery.trim().toLowerCase();
  const archivedCount = state.conversations.filter((c) => c.archived).length;
  // Auto-close empty Archive view once the last archived chat is restored (Threema iOS/Android behavior)
  if (state.showArchived && archivedCount === 0) {
    state.showArchived = false;
  }
  syncArchiveHeader();
  if (els.archiveFooter && els.archiveFooterBtn) {
    const showFooter = !state.showArchived && !q && state.activeTab === 'chats' && archivedCount > 0;
    els.archiveFooter.hidden = !showFooter;
    if (showFooter) {
      const label = formatArchivedChatsLabel(archivedCount);
      if (els.archiveFooterLabel) {
        els.archiveFooterLabel.textContent = label;
      } else {
        els.archiveFooterBtn.textContent = label;
      }
    }
  }
  let list = state.showArchived
    ? state.conversations.filter((c) => c.archived)
    : state.conversations.filter((c) => !c.archived);
  if (q) {
    const pool = state.showArchived ? state.conversations.filter((c) => c.archived) : state.conversations;
    list = pool.filter((c) => {
      const previewText = formatConversationPreview(c, { stripFormatting: stripThreemaFormatting }).text;
      return (
        String(c.displayName || '').toLowerCase().includes(q) ||
        String(c.identity || '').toLowerCase().includes(q) ||
        previewText.toLowerCase().includes(q)
      );
    });
  }
  if (!state.showArchived && state.activeTab === 'contacts') {
    return [...list].sort((a, b) => String(a.displayName || '').localeCompare(String(b.displayName || ''), 'de'));
  }
  return list;
}

// Keyed DOM cache for chat list rows (reuses existing rows & avatars across refreshes)
const chatRowCache = new Map();

els.chatList.addEventListener('click', (ev) => {
  if (ev.target.closest?.('.chat-row-menu-btn')) return;
  const row = ev.target.closest?.('.chat-row');
  if (row && row.dataset.chatId) {
    void openConversation(row.dataset.chatId);
  }
});

// W3C APG Listbox keyboard navigation (side-effect-free focus movement; Enter/Space activates)
function syncChatListRovingTabindex(preferredBtn = null) {
  const buttons = [...els.chatList.querySelectorAll('.chat-row-main')];
  if (buttons.length === 0) return;
  const active =
    preferredBtn && buttons.includes(preferredBtn)
      ? preferredBtn
      : buttons.find((b) => b.getAttribute('aria-selected') === 'true') || buttons[0];
  for (const b of buttons) {
    b.tabIndex = b === active ? 0 : -1;
  }
}

let chatListTypeahead = '';
let chatListTypeaheadTimer = null;

els.chatList.addEventListener('keydown', (ev) => {
  const current = ev.target instanceof HTMLElement ? ev.target.closest('.chat-row-main') : null;
  if (!current) return;
  const buttons = [...els.chatList.querySelectorAll('.chat-row-main')];
  if (buttons.length === 0) return;
  const idx = buttons.indexOf(current);
  if (idx < 0) return;

  const moveFocus = (nextIdx) => {
    const clamped = Math.max(0, Math.min(buttons.length - 1, nextIdx));
    const target = buttons[clamped];
    if (!target) return;
    syncChatListRovingTabindex(target);
    target.focus();
    target.scrollIntoView({ block: 'nearest' });
  };

  if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    moveFocus(idx + 1);
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    moveFocus(idx - 1);
  } else if (ev.key === 'Home') {
    ev.preventDefault();
    moveFocus(0);
  } else if (ev.key === 'End') {
    ev.preventDefault();
    moveFocus(buttons.length - 1);
  } else if (ev.key === 'PageDown') {
    ev.preventDefault();
    moveFocus(idx + 8);
  } else if (ev.key === 'PageUp') {
    ev.preventDefault();
    moveFocus(idx - 8);
  } else if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key !== ' ') {
    clearTimeout(chatListTypeaheadTimer);
    chatListTypeahead += ev.key.toLowerCase();
    chatListTypeaheadTimer = setTimeout(() => {
      chatListTypeahead = '';
    }, 650);
    const start = (idx + 1) % buttons.length;
    for (let offset = 0; offset < buttons.length; offset++) {
      const candidate = buttons[(start + offset) % buttons.length];
      const label = (candidate.querySelector('.chat-row-name')?.textContent || '').trim().toLowerCase();
      if (label.startsWith(chatListTypeahead)) {
        ev.preventDefault();
        moveFocus((start + offset) % buttons.length);
        break;
      }
    }
  }
});

(els.chatListScroll || els.chatList)?.addEventListener(
  'scroll',
  () => {
    workspaceMemory.recordSidebarScroll();
  },
  { passive: true },
);

let hoverPrefetchTimer = null;
els.chatList.addEventListener('pointerover', (ev) => {
  if (!state.authenticated || !state.wordPredictEnabled || ev.pointerType === 'touch') return;
  const row = ev.target.closest?.('.chat-row');
  const chatId = row?.dataset?.chatId;
  if (!chatId || chatId === state.activeChatId) return;
  clearTimeout(hoverPrefetchTimer);
  hoverPrefetchTimer = setTimeout(() => {
    const conv = state.conversations.find((c) => c.chatId === chatId);
    if (conv && (conv.unreadCount > 0 || conv.lastMessageDirection === 'inbound')) {
      wordPredict.prefetchReply(chatId);
    }
  }, 150);
});
els.chatList.addEventListener('pointerout', (ev) => {
  if (!ev.relatedTarget || !els.chatList.contains(ev.relatedTarget)) {
    clearTimeout(hoverPrefetchTimer);
  }
});

function chatRowSignature(conv) {
  const unread = Number(conv.unreadCount) || 0;
  const dir = conv.lastMessageDirection || 'none';
  const st = dir === 'outbound' ? conv.lastMessageStatus || 'pending' : dir === 'inbound' ? 'inbound' : 'none';
  const timeText = formatListTime(conv.lastActivityAt);
  const preview = formatConversationPreview(conv, { stripFormatting: stripThreemaFormatting });
  return `${conv.displayName || ''}\x1f${preview.text}\x1f${preview.isDeleted ? 1 : 0}\x1f${timeText}\x1f${dir}\x1f${st}\x1f${unread}\x1f${conv.pinned ? 1 : 0}\x1f${conv.archived ? 1 : 0}\x1f${conv.isTyping ? 1 : 0}\x1f${conv.hasAvatar ? 1 : 0}\x1f${conv.color || ''}\x1f${conv.type || ''}`;
}

function buildChatRowElement(conv, isActive) {
  const row = document.createElement('div');
  row.className = isActive ? 'chat-row active' : 'chat-row';
  row.dataset.chatId = conv.chatId;
  row.dataset.lastDirection = conv.lastMessageDirection || 'none';
  row.dataset.unreadCount = String(Number(conv.unreadCount) || 0);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chat-row-main';
  btn.setAttribute('role', 'option');
  btn.setAttribute('aria-selected', String(isActive));

  const avatar = document.createElement('div');
  setAvatarElement(avatar, conv, false);
  btn.appendChild(avatar);

  const body = document.createElement('div');
  body.className = 'chat-row-body';

  const top = document.createElement('div');
  top.className = 'chat-row-top';
  const nameEl = document.createElement('span');
  nameEl.className = 'chat-row-name';
  setEmojifiedText(nameEl, conv.displayName || '');
  top.appendChild(nameEl);

  if (conv.pinned) {
    const pin = document.createElement('span');
    pin.className = 'pin-mark';
    pin.title = 'Angeheftet';
    setEmojifiedText(pin, '📌');
    top.appendChild(pin);
  }

  const bottom = document.createElement('div');
  bottom.className = 'chat-row-bottom';
  const preview = formatConversationPreview(conv, { stripFormatting: stripThreemaFormatting });
  const prevEl = document.createElement('span');
  prevEl.className = preview.isTyping
    ? 'chat-row-preview is-typing'
    : preview.isDeleted
      ? 'chat-row-preview is-deleted'
      : 'chat-row-preview';
  if (preview.isTyping || preview.isDeleted) {
    prevEl.textContent = preview.text;
  } else {
    setEmojifiedText(prevEl, preview.text);
  }
  bottom.appendChild(prevEl);

  const meta = document.createElement('span');
  meta.className = 'chat-row-meta';
  const timeText = formatListTime(conv.lastActivityAt);
  if (timeText) {
    const t = document.createElement('span');
    t.textContent = timeText;
    meta.appendChild(t);
  }
  if (conv.lastMessageDirection === 'outbound') {
    const stKind = conv.lastMessageStatus || 'pending';
    row.dataset.lastStatus = stKind;
    const icon = makeStatusIcon(stKind);
    if (icon) meta.appendChild(icon);
  } else if (conv.lastMessageDirection === 'inbound') {
    row.dataset.lastStatus = 'inbound';
    const icon = makeStatusIcon('inbound');
    if (icon) meta.appendChild(icon);
  } else {
    row.dataset.lastStatus = 'none';
  }
  if (conv.unreadCount > 0) {
    const pill = document.createElement('span');
    pill.className = 'unread-pill';
    pill.textContent = String(conv.unreadCount);
    meta.appendChild(pill);
  }

  bottom.appendChild(meta);
  body.appendChild(top);
  body.appendChild(bottom);
  btn.appendChild(body);
  row.appendChild(btn);
  chatActions.attachRowMenu(row, conv);
  return row;
}

function updateActiveChatRowHighlight(prevChatId, nextChatId) {
  if (prevChatId && prevChatId !== nextChatId) {
    const prev = chatRowCache.get(prevChatId);
    if (prev) {
      prev.btn.classList.remove('active');
      prev.btn.querySelector('.chat-row-main')?.setAttribute('aria-selected', 'false');
    }
  }
  if (nextChatId) {
    const next = chatRowCache.get(nextChatId);
    if (next) {
      next.btn.classList.add('active');
      next.btn.querySelector('.chat-row-main')?.setAttribute('aria-selected', 'true');
    }
  }
}

function renderChatList() {
  const items = filteredConversations();

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const archivedCount = state.conversations.filter((c) => c.archived).length;
    empty.textContent = state.searchQuery
      ? 'Keine Treffer.'
      : state.showArchived
        ? 'Keine archivierten Chats.'
        : archivedCount > 0 && state.activeTab === 'chats'
          ? 'Keine aktiven Chats.'
          : 'Keine Unterhaltungen geladen.';
    els.chatList.replaceChildren(empty);
    updateDocumentTitle();
    return;
  }

  const desiredNodes = new Array(items.length);

  for (let i = 0; i < items.length; i++) {
    const conv = items[i];
    const isActive = conv.chatId === state.activeChatId;
    const sig = chatRowSignature(conv);
    const cached = chatRowCache.get(conv.chatId);
    if (cached && cached.sig === sig) {
      cached.btn.classList.toggle('active', isActive);
      cached.btn.querySelector('.chat-row-main')?.setAttribute('aria-selected', String(isActive));
      desiredNodes[i] = cached.btn;
    } else {
      const btn = buildChatRowElement(conv, isActive);
      chatRowCache.set(conv.chatId, { btn, sig });
      desiredNodes[i] = btn;
    }
  }

  // Prune cache entries for conversations no longer present at all
  if (chatRowCache.size > state.conversations.length + 32) {
    const liveIds = new Set(state.conversations.map((c) => c.chatId));
    for (const key of chatRowCache.keys()) {
      if (!liveIds.has(key)) chatRowCache.delete(key);
    }
  }

  // Fast-path: check if current DOM children already match desiredNodes in exact order (0 mutations!)
  const existingChildren = els.chatList.children;
  let identical = existingChildren.length === desiredNodes.length;
  if (identical) {
    for (let i = 0; i < desiredNodes.length; i++) {
      if (existingChildren[i] !== desiredNodes[i]) {
        identical = false;
        break;
      }
    }
  }

  if (!identical) {
    if (existingChildren.length === 0) {
      const frag = document.createDocumentFragment();
      for (const node of desiredNodes) frag.appendChild(node);
      els.chatList.appendChild(frag);
    } else {
      const desiredSet = new Set(desiredNodes);
      for (let i = els.chatList.childNodes.length - 1; i >= 0; i--) {
        const node = els.chatList.childNodes[i];
        if (!desiredSet.has(node)) {
          els.chatList.removeChild(node);
        }
      }
      let cursor = els.chatList.firstChild;
      for (let i = 0; i < desiredNodes.length; i++) {
        const node = desiredNodes[i];
        if (node === cursor) {
          cursor = cursor.nextSibling;
        } else {
          els.chatList.insertBefore(node, cursor);
        }
      }
    }
  }
  syncChatListRovingTabindex();
  workspaceMemory.hydrateSidebarOnce();

  updateDocumentTitle();
}

function parseVerificationInfo(levelRaw) {
  const lvl = String(levelRaw ?? '').toLowerCase();
  if (lvl === '2' || lvl === 'fully-verified' || lvl.includes('high')) {
    return { count: 3, cls: 'level-high', label: 'Vollständig verifiziert' };
  }
  if (lvl === '1' || lvl === 'server-verified' || lvl.includes('medium') || lvl.includes('server')) {
    return { count: 2, cls: 'level-medium', label: 'Server-verifiziert' };
  }
  return { count: 1, cls: 'level-low', label: 'Nicht verifiziert' };
}

function buildVerifyDotsFragment(levelRaw) {
  const frag = document.createDocumentFragment();
  const { count, cls } = parseVerificationInfo(levelRaw);
  for (let i = 0; i < 3; i++) {
    const dot = document.createElement('span');
    dot.className = 'verify-dot' + (i < count ? ' ' + cls : '');
    frag.appendChild(dot);
  }
  return frag;
}

function renderVerifyDots(levelRaw) {
  const info = parseVerificationInfo(levelRaw);
  els.chatHeaderDots.replaceChildren(buildVerifyDotsFragment(levelRaw));
  els.chatHeaderDots.title = info.label;
  els.chatHeaderDots.setAttribute('aria-label', `Verifizierungsstufe: ${info.label}`);
}

function isConversationReadOnly(conv) {
  return Boolean(conv && (conv.isLeft || conv.isDisabled));
}

function updateChatReadonlyState(conv) {
  const ro = isConversationReadOnly(conv);
  if (els.chatReadonlyBanner) {
    if (ro) {
      els.chatReadonlyBanner.textContent =
        conv?.type === 'group' && conv?.isLeft
          ? 'Du hast diese Gruppe verlassen — Senden ist nicht mehr möglich.'
          : 'Dieser Chat ist deaktiviert — Senden ist nicht möglich.';
      els.chatReadonlyBanner.hidden = false;
    } else {
      els.chatReadonlyBanner.textContent = '';
      els.chatReadonlyBanner.hidden = true;
    }
  }
  if (els.composerInput) {
    els.composerInput.disabled = ro;
  }
  if (els.attachBtn) {
    els.attachBtn.disabled = ro;
  }
  if (els.pollBtn) {
    els.pollBtn.disabled = ro;
  }
  if (els.emojiPickerBtn) {
    els.emojiPickerBtn.disabled = ro;
  }
  if (els.voiceRecordBtn) {
    els.voiceRecordBtn.disabled = ro;
  }
  if (els.composerMoreBtn) {
    els.composerMoreBtn.disabled = ro;
  }
  if (els.dictateBtn) {
    els.dictateBtn.disabled = ro;
  }
  updateSendButtonState();
}

function renderChatHeader(conv) {
  setAvatarElement(els.chatHeaderAvatar, conv, true);
  els.chatPane.dataset.activeChatId = conv.chatId;
  setEmojifiedText(els.chatHeaderName, conv.displayName || '');
  if (conv.type === 'group') {
    if (conv.isLeft) {
      els.chatHeaderId.textContent = 'Verlassene Gruppe';
    } else if (typeof conv.memberCount === 'number' && conv.memberCount > 0) {
      els.chatHeaderId.textContent = `Gruppe · ${conv.memberCount} ${conv.memberCount === 1 ? 'Mitglied' : 'Mitglieder'}`;
    } else {
      els.chatHeaderId.textContent = 'Gruppe';
    }
    els.chatHeaderDots.hidden = true;
  } else {
    els.chatHeaderId.textContent = conv.identity ? conv.identity : '';
    renderVerifyDots(conv.verificationLevel);
    els.chatHeaderDots.hidden = false;
  }
  if (els.chatHeaderTyping) {
    els.chatHeaderTyping.hidden = !conv.isTyping;
  }
  if (els.chatHeaderInfoBtn) {
    const labelTarget = conv.displayName || (conv.type === 'group' ? 'Gruppe' : 'Kontakt');
    els.chatHeaderInfoBtn.setAttribute(
      'aria-label',
      conv.type === 'group' ? `Gruppeninfos für ${labelTarget} anzeigen` : `Kontaktinfos für ${labelTarget} anzeigen`,
    );
  }
  updateChatReadonlyState(conv);
}

function isNearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
}

const messageHistory = new MessageHistoryStore();

// Subtle top-of-thread status pill (overflow-anchor: none in CSS so scrolling never anchors to it)
const historyTopEl = document.createElement('div');
historyTopEl.id = 'history-top-indicator';
historyTopEl.className = 'history-top-indicator';
historyTopEl.setAttribute('role', 'status');
historyTopEl.setAttribute('aria-live', 'polite');
historyTopEl.hidden = true;

const VISIBLE_ABOVE_FOLD_COUNT = 18;
const SCROLL_TOP_TRIGGER_MIN_PX = 900;
const SCROLL_TOP_TRIGGER_VIEWPORTS = 1.8;
const SHOW_SCROLL_BOTTOM_DISTANCE_PX = 480;
const TOP_SPINNER_DELAY_MS = 140;

let topLoadingTimer = null;
let prefetchIdleHandle = null;
let isDrainingOlder = false;
let scrollCheckRaf = 0;

function cancelPendingHistoryTimers() {
  if (topLoadingTimer !== null) {
    clearTimeout(topLoadingTimer);
    topLoadingTimer = null;
  }
  if (prefetchIdleHandle !== null) {
    if (typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(prefetchIdleHandle);
    } else {
      clearTimeout(prefetchIdleHandle);
    }
    prefetchIdleHandle = null;
  }
}

function updateHistoryTopIndicator(chatId, { showLoading = false } = {}) {
  if (!chatId || state.activeChatId !== chatId) {
    historyTopEl.hidden = true;
    delete historyTopEl.dataset.state;
    return;
  }
  if (showLoading) {
    historyTopEl.dataset.state = 'loading';
    historyTopEl.textContent = 'Ältere Nachrichten…';
    historyTopEl.hidden = false;
    return;
  }
  const rendered = messageHistory.getRendered(chatId);
  if (!messageHistory.hasMoreAvailable(chatId) && rendered.length >= 20) {
    historyTopEl.dataset.state = 'start';
    historyTopEl.textContent = 'Anfang der Unterhaltung';
    historyTopEl.hidden = false;
    return;
  }
  historyTopEl.hidden = true;
  delete historyTopEl.dataset.state;
}

function updateScrollBottomButton() {
  const el = els.messagesScroll;
  if (!state.activeChatId || el.dataset.renderedChatId !== state.activeChatId) {
    els.scrollBottomBtn.hidden = true;
    return;
  }
  const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  if (distFromBottom < 90) {
    state.hasNewMessagesBelow = false;
    els.scrollBottomBtn.hidden = true;
  } else if (state.hasNewMessagesBelow) {
    els.scrollBottomBtn.textContent = '↓ Neue Nachrichten';
    els.scrollBottomBtn.hidden = false;
  } else if (distFromBottom > SHOW_SCROLL_BOTTOM_DISTANCE_PX) {
    els.scrollBottomBtn.textContent = '↓ Nach unten';
    els.scrollBottomBtn.hidden = false;
  } else {
    els.scrollBottomBtn.hidden = true;
  }
}

function scrollToBottom({ trim = false } = {}) {
  state.hasNewMessagesBelow = false;
  if (trim && state.activeChatId && messageHistory.trimRenderedToTail(state.activeChatId, TRIM_TAIL_KEEP_COUNT)) {
    renderMessages(state.activeChatId, { stickBottom: true });
    return;
  }
  els.messagesScroll.scrollTop = els.messagesScroll.scrollHeight;
  els.scrollBottomBtn.hidden = true;
}

// Keyed DOM cache for currently rendered chat's messages & date pills (zero rebuild for unchanged bubbles)
let renderedMsgCacheChatId = null;
const renderedMsgNodeCache = new Map();

function clearRenderedMsgCache() {
  renderedMsgCacheChatId = null;
  renderedMsgNodeCache.clear();
}

function getMessageSenderKey(msg) {
  return msg.kind === 'status'
    ? null
    : `${msg.direction}:${msg.sender?.identity || msg.sender?.name || msg.direction}`;
}

function isMessageGroupedWithPrev(msg, createdMs, prevSenderKey, prevTimeMs) {
  const senderKey = getMessageSenderKey(msg);
  return (
    senderKey !== null &&
    senderKey === prevSenderKey &&
    createdMs > 0 &&
    prevTimeMs > 0 &&
    Math.abs(createdMs - prevTimeMs) <= 3 * 60 * 1000
  );
}

function messageRowSignature(chatId, msg, isGrouped, showSender) {
  const st = msg.direction === 'outbound' ? deriveMessageStatus(msg) : 'inbound';
  const rxSig =
    Array.isArray(msg.reactions) && msg.reactions.length > 0
      ? msg.reactions
          .map((r) => {
            const senders = Array.isArray(r.senders)
              ? r.senders.map((s) => s.identity || (s.isSelf ? 'self' : s.name || '')).join('+')
              : '';
            return `${r.emoji}:${r.count}:${r.byMe ? 1 : 0}:${senders}`;
          })
          .join(',')
      : '';
  const quoteSig = msg.quote
    ? `${msg.quote.id || ''}:${msg.quote.deleted ? 1 : 0}:${msg.quote.notFound ? 1 : 0}:${msg.quote.text || ''}`
    : '';
  const fileSig = msg.file
    ? `${msg.file.type}:${msg.file.mediaType || ''}:${msg.file.name || ''}:${msg.file.sizeInBytes || 0}:${msg.file.renderingType || ''}`
    : '';
  const pollSig = msg.poll
    ? `${msg.poll.state}:${msg.poll.numberOfParticipants}:${msg.poll.choices.map((c) => `${c.choiceId}=${c.voteCount}:${c.votedByMe ? 1 : 0}`).join(',')}`
    : '';
  const editSig = msg.status?.editedAt || '';
  const starSig = isMessageStarred(chatId, msg.id) ? '1' : '0';
  const outboxSig = msg._localOutbox ? `ob:${msg._localOutbox.sending ? 1 : 0}:${msg._localOutbox.lastError || ''}` : '';
  return `${msg.kind}\x1f${msg.direction}\x1f${st}\x1f${isGrouped ? 1 : 0}\x1f${showSender ? 1 : 0}\x1f${msg.status?.createdAt || ''}\x1f${editSig}\x1f${starSig}\x1f${msg.text || ''}\x1f${quoteSig}\x1f${fileSig}\x1f${rxSig}\x1f${pollSig}\x1f${outboxSig}`;
}

function buildMessageRowElement(chatId, msg, conv, isGrouped, createdAt, { deferRender = false } = {}) {
  const row = document.createElement('div');
  const groupCls = msg.kind === 'status' ? '' : isGrouped ? ' group-cont' : ' group-start';
  const cvCls = deferRender ? ' cv-auto' : '';
  row.className = 'msg-row ' + (msg.kind === 'status' ? 'status' : msg.direction) + groupCls + cvCls;
  row.dataset.messageId = String(msg.id);
  row.dataset.direction = msg.kind === 'status' ? 'status' : msg.direction;

  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (msg.kind === 'status') {
    const p = document.createElement('p');
    p.className = 'bubble-text';
    setEmojifiedText(p, msg.text || STATUS_MESSAGE_FALLBACK);
    bubble.appendChild(p);
  } else {
    if (conv?.type === 'group' && msg.direction === 'inbound' && msg.sender?.name && !isGrouped) {
      const senderEl = document.createElement('div');
      senderEl.className = 'bubble-sender';
      setEmojifiedText(senderEl, msg.sender.name);
      bubble.appendChild(senderEl);
    }

    if (msg.kind === 'deleted') {
      const del = document.createElement('p');
      del.className = 'bubble-text bubble-deleted';
      del.textContent = DELETED_MESSAGE_LABEL;
      bubble.appendChild(del);
    } else {
      if (msg.quote) {
        const quoteEl = messageActions.buildQuoteElement(msg.quote);
        if (quoteEl) bubble.appendChild(quoteEl);
      }
      if (msg.file) {
        const mediaUrl = `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/media`;
        if (msg.file.type === 'image' && msg.file.renderingType === 'sticker') {
          bubble.classList.add('bubble-sticker');
        }
        const mediaEl = buildInlineMediaElement(chatId, msg, mediaUrl, (url, title) => {
          setEmojifiedText(els.mediaDialogTitle, title);
          els.mediaDialogImg.src = url;
          els.mediaDialogImg.alt = title;
          if (!els.mediaDialog.open) {
            if (history.state?.view !== 'media') {
              history.pushState({ view: 'media', chatId: state.activeChatId, navSession: NAV_SESSION_ID }, '', '#media');
            }
            els.mediaDialog.showModal();
          }
        });
        if (mediaEl) bubble.appendChild(mediaEl);
      }

      if (msg.poll) {
        const pollEl = buildPollElement(chatId, msg, {
          apiFetch: (...args) => apiFetch(...args),
          onMutated: async (cid) => {
            if (state.activeChatId === cid) {
              await loadMessages(cid, { stickBottom: false, gen: state.fetchGen });
            }
            void refreshConversations();
          },
          showToast: (m, opts) => messageActions.showToast(m, opts),
          confirmAction: (opts) => chatActions.openConfirm(opts),
        });
        if (pollEl) bubble.appendChild(pollEl);
      }

      if (msg.text) {
        const jumbo = !msg.file && !msg.poll && analyzeEmojiOnly(msg.text).emojiOnly;
        const p = document.createElement('p');
        p.className = jumbo ? 'bubble-text bubble-text-jumbo' : 'bubble-text';
        if (jumbo) {
          appendEmojifiedText(p, msg.text.trim(), { large: true });
        } else {
          appendTextWithMentions(p, msg.text, msg.mentions, appendLinkifiedText);
        }
        bubble.appendChild(p);
      }

      if (Array.isArray(msg.reactions) && msg.reactions.length > 0) {
        const rxWrap = messageActions.buildReactionsElement(chatId, msg);
        if (rxWrap) bubble.appendChild(rxWrap);
      }
    }

    const footer = document.createElement('div');
    footer.className = 'bubble-footer';
    if (msg.kind === 'regular' && isMessageStarred(chatId, msg.id)) {
      const starBadge = document.createElement('span');
      starBadge.className = 'bubble-star-badge';
      starBadge.title = 'Markierte Nachricht';
      starBadge.setAttribute('aria-label', 'Markierte Nachricht');
      const starSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      starSvg.setAttribute('viewBox', '0 0 24 24');
      starSvg.setAttribute('width', '12');
      starSvg.setAttribute('height', '12');
      starSvg.setAttribute('fill', 'currentColor');
      starSvg.setAttribute('aria-hidden', 'true');
      const starPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      starPath.setAttribute(
        'd',
        'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z',
      );
      starSvg.appendChild(starPath);
      starBadge.appendChild(starSvg);
      footer.appendChild(starBadge);
    }
    if (msg.status?.editedAt && msg.kind === 'regular') {
      const editedBtn = document.createElement('button');
      editedBtn.type = 'button';
      editedBtn.className = 'bubble-edited-badge';
      editedBtn.textContent = 'Bearbeitet';
      editedBtn.title = 'Bearbeitungshistorie & Nachrichten-Info anzeigen';
      editedBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        messageActions.openInfoDialog(msg);
      });
      footer.appendChild(editedBtn);
    }
    const timeEl = document.createElement('span');
    timeEl.textContent = formatClock(createdAt);
    footer.appendChild(timeEl);

    if (msg.direction === 'outbound') {
      const stKind = deriveMessageStatus(msg);
      row.dataset.status = stKind;
      if (msg._localOutbox) {
        row.dataset.localOutbox = '1';
        bubble.classList.add('bubble-local-outbox');
        const ob = msg._localOutbox;
        const label = document.createElement('span');
        label.className = 'bubble-outbox-label';
        label.textContent = ob.sending
          ? 'Sende…'
          : ob.needsManualRetry
            ? 'Status unklar — erneut senden?'
            : ob.lastError && ob.lastError !== 'offline'
              ? 'Nicht gesendet'
              : 'Wartet auf Verbindung';
        footer.appendChild(label);

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'bubble-retry-btn';
        retryBtn.textContent = ob.sending ? 'Sende…' : 'Erneut senden';
        retryBtn.disabled = Boolean(ob.sending);
        retryBtn.addEventListener('click', () => void localOutbox.retryOne(ob.idemKey));
        footer.appendChild(retryBtn);

        const dropBtn = document.createElement('button');
        dropBtn.type = 'button';
        dropBtn.className = 'bubble-drop-btn';
        dropBtn.title = 'Verwerfen';
        dropBtn.setAttribute('aria-label', 'Verwerfen');
        dropBtn.textContent = '✕';
        dropBtn.disabled = Boolean(ob.sending);
        dropBtn.addEventListener('click', () => {
          chatActions.openConfirm({
            title: 'Ausstehende Nachricht verwerfen',
            desc: 'Diese noch nicht gesendete Nachricht wird dauerhaft entfernt.',
            okLabel: 'Nachricht verwerfen',
            onConfirm: () => {
              localOutbox.remove(ob.idemKey);
            },
          });
        });
        footer.appendChild(dropBtn);
      } else {
        const icon = makeStatusIcon(stKind);
        if (icon) footer.appendChild(icon);
        if (
          msg.kind === 'regular' &&
          (stKind === 'pending' || stKind === 'error') &&
          /^\d{1,24}$/.test(String(msg.id))
        ) {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'bubble-retry-btn';
          retryBtn.textContent = 'Erneut senden';
          retryBtn.title = 'Ausstehende Nachricht erneut über Threema senden';
          retryBtn.addEventListener('click', () => void retryServerPendingMessage(chatId, String(msg.id), retryBtn));
          footer.appendChild(retryBtn);
        }
      }
    } else {
      row.dataset.status = 'inbound';
    }
    bubble.appendChild(footer);
  }

  row.appendChild(bubble);
  messageActions.attachRowInteractions(row, bubble, chatId, msg);
  return row;
}

function renderMessages(chatId, { stickBottom = true, preserveScroll = false } = {}) {
  const conv = state.conversations.find((c) => c.chatId === chatId);
  const serverMessages = messageHistory.getRendered(chatId);
  const outboxMessages = localOutbox.forChatAsMessages(chatId);
  const messages = outboxMessages.length > 0 ? [...serverMessages, ...outboxMessages] : serverMessages;
  const wasNearBottom = isNearBottom(els.messagesScroll);

  if (renderedMsgCacheChatId !== chatId) {
    clearRenderedMsgCache();
    renderedMsgCacheChatId = chatId;
  }

  if (messages.length === 0) {
    clearRenderedMsgCache();
    renderedMsgCacheChatId = chatId;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const headline = document.createElement('div');
    if (conv?.type === 'group' && conv?.isLeft) {
      headline.textContent = 'Du hast diese Gruppe verlassen.';
    } else if (conv?.lastActivityAt) {
      headline.textContent = 'Keine Nachrichten seit der Geräte-Verknüpfung.';
    } else {
      headline.textContent = 'Noch keine Nachrichten in diesem Chat.';
    }
    empty.appendChild(headline);
    if (conv?.lastActivityAt && !(conv?.type === 'group' && conv?.isLeft)) {
      const sub = document.createElement('div');
      sub.className = 'empty-state-sub';
      sub.textContent = 'Threema 2.0 synchronisiert nur neue Nachrichten ab dem Pairing-Zeitpunkt.';
      empty.appendChild(sub);
    }
    els.messagesScroll.dataset.renderedChatId = chatId;
    els.messagesScroll.replaceChildren(empty);
    updateHistoryTopIndicator(chatId);
    updateScrollBottomButton();
    return;
  }

  const desiredNodes = [historyTopEl];
  const nextKeys = new Set();
  const deferCutoff = Math.max(0, messages.length - VISIBLE_ABOVE_FOLD_COUNT);
  let lastDay = '';
  let prevSenderKey = null;
  let prevTimeMs = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const createdAt = msg.status?.createdAt;
    const createdMs = createdAt ? Date.parse(createdAt) : 0;
    const dayLabel = createdAt ? formatDayLabel(createdAt) : '';
    if (dayLabel && dayLabel !== lastDay) {
      const pillKey = `day:${dayLabel}`;
      nextKeys.add(pillKey);
      let cachedPill = renderedMsgNodeCache.get(pillKey);
      if (!cachedPill) {
        const pill = document.createElement('div');
        pill.className = 'date-pill';
        pill.textContent = dayLabel;
        cachedPill = { node: pill, sig: dayLabel };
        renderedMsgNodeCache.set(pillKey, cachedPill);
      }
      desiredNodes.push(cachedPill.node);
      lastDay = dayLabel;
      prevSenderKey = null;
    }

    const isGrouped = isMessageGroupedWithPrev(msg, createdMs, prevSenderKey, prevTimeMs);
    prevSenderKey = getMessageSenderKey(msg);
    prevTimeMs = createdMs;

    const showSender = Boolean(conv?.type === 'group' && msg.direction === 'inbound' && msg.sender?.name && !isGrouped);
    const msgKey = `msg:${msg.id}`;
    if (state.unreadDividerMsgId && String(msg.id) === String(state.unreadDividerMsgId)) {
      const divKey = `unread:${state.unreadDividerMsgId}`;
      nextKeys.add(divKey);
      let cachedDiv = renderedMsgNodeCache.get(divKey);
      if (!cachedDiv) {
        const divEl = document.createElement('div');
        divEl.className = 'unread-divider';
        divEl.dataset.unreadDivider = '1';
        divEl.textContent = 'Ungelesene Nachrichten';
        cachedDiv = { node: divEl, sig: divKey };
        renderedMsgNodeCache.set(divKey, cachedDiv);
      }
      desiredNodes.push(cachedDiv.node);
    }
    const sig = messageRowSignature(chatId, msg, isGrouped, showSender);
    nextKeys.add(msgKey);

    const deferRender = i < deferCutoff;
    const cached = renderedMsgNodeCache.get(msgKey);
    if (cached && cached.sig === sig) {
      cached.node.classList.toggle('cv-auto', deferRender);
      desiredNodes.push(cached.node);
    } else {
      const row = buildMessageRowElement(chatId, msg, conv, isGrouped, createdAt, { deferRender });
      renderedMsgNodeCache.set(msgKey, { node: row, sig });
      desiredNodes.push(row);
    }
  }

  for (const k of renderedMsgNodeCache.keys()) {
    if (!nextKeys.has(k)) renderedMsgNodeCache.delete(k);
  }

  els.messagesScroll.dataset.renderedChatId = chatId;
  const existingChildren = els.messagesScroll.children;
  let identical = existingChildren.length === desiredNodes.length;
  if (identical) {
    for (let i = 0; i < desiredNodes.length; i++) {
      if (existingChildren[i] !== desiredNodes[i]) {
        identical = false;
        break;
      }
    }
  }

  if (!identical) {
    if (existingChildren.length === 0) {
      const frag = document.createDocumentFragment();
      for (const node of desiredNodes) frag.appendChild(node);
      els.messagesScroll.appendChild(frag);
    } else {
      const desiredSet = new Set(desiredNodes);
      for (let i = els.messagesScroll.childNodes.length - 1; i >= 0; i--) {
        const node = els.messagesScroll.childNodes[i];
        if (!desiredSet.has(node)) {
          els.messagesScroll.removeChild(node);
        }
      }
      let cursor = els.messagesScroll.firstChild;
      for (let i = 0; i < desiredNodes.length; i++) {
        const node = desiredNodes[i];
        if (node === cursor) {
          cursor = cursor.nextSibling;
        } else {
          els.messagesScroll.insertBefore(node, cursor);
        }
      }
    }
  }

  updateHistoryTopIndicator(chatId);

  if (!preserveScroll && (stickBottom || wasNearBottom)) {
    scrollToBottom();
  } else {
    if (!preserveScroll) {
      state.hasNewMessagesBelow = true;
    }
    updateScrollBottomButton();
  }
}

function findFirstVisibleMessageAnchor(scrollEl) {
  const scrollTopEdge = scrollEl.getBoundingClientRect().top;
  let fallback = null;
  for (let child = historyTopEl.nextElementSibling; child; child = child.nextElementSibling) {
    if (!child.classList.contains('msg-row')) continue;
    if (!fallback) fallback = child;
    const rect = child.getBoundingClientRect();
    if (rect.bottom > scrollTopEdge + 1) {
      return { el: child, top: rect.top };
    }
  }
  if (fallback) {
    return { el: fallback, top: fallback.getBoundingClientRect().top };
  }
  return null;
}

/**
 * O(K) anchor-stable prepend: inserts only the newly revealed older batch above the current
 * viewport without re-walking existing DOM nodes and without interrupting Android touch-fling.
 */
function prependOlderMessagesToDom(chatId, batch, prevFirstMsg) {
  if (!batch.length || state.activeChatId !== chatId) return;
  if (renderedMsgCacheChatId !== chatId || els.messagesScroll.firstChild !== historyTopEl) {
    renderMessages(chatId, { stickBottom: false });
    return;
  }

  const scrollEl = els.messagesScroll;
  const conv = state.conversations.find((c) => c.chatId === chatId);
  const anchor = findFirstVisibleMessageAnchor(scrollEl);
  const prevScrollHeight = scrollEl.scrollHeight;
  const prevScrollTop = scrollEl.scrollTop;

  // Reconcile boundary date-pill & grouping seam between batch's last message and previous first message
  const lastBatchMsg = batch[batch.length - 1];
  const lastBatchCreatedAt = lastBatchMsg.status?.createdAt;
  const lastBatchMs = lastBatchCreatedAt ? Date.parse(lastBatchCreatedAt) : 0;
  const lastBatchDay = lastBatchCreatedAt ? formatDayLabel(lastBatchCreatedAt) : '';

  if (prevFirstMsg) {
    const prevCreatedAt = prevFirstMsg.status?.createdAt;
    const prevMs = prevCreatedAt ? Date.parse(prevCreatedAt) : 0;
    const prevDay = prevCreatedAt ? formatDayLabel(prevCreatedAt) : '';
    if (prevDay && prevDay === lastBatchDay) {
      const oldPill = renderedMsgNodeCache.get(`day:${prevDay}`);
      if (oldPill?.node?.parentNode === scrollEl) {
        oldPill.node.remove();
      }
      renderedMsgNodeCache.delete(`day:${prevDay}`);
    }
    const prevGrouped =
      prevDay === lastBatchDay &&
      isMessageGroupedWithPrev(prevFirstMsg, prevMs, getMessageSenderKey(lastBatchMsg), lastBatchMs);
    const prevShowSender = Boolean(
      conv?.type === 'group' && prevFirstMsg.direction === 'inbound' && prevFirstMsg.sender?.name && !prevGrouped,
    );
    const prevKey = `msg:${prevFirstMsg.id}`;
    const nextPrevSig = messageRowSignature(chatId, prevFirstMsg, prevGrouped, prevShowSender);
    const cachedPrev = renderedMsgNodeCache.get(prevKey);
    if (cachedPrev && cachedPrev.sig !== nextPrevSig && cachedPrev.node.parentNode === scrollEl) {
      const rebuilt = buildMessageRowElement(chatId, prevFirstMsg, conv, prevGrouped, prevCreatedAt, {
        deferRender: cachedPrev.node.classList.contains('cv-auto'),
      });
      cachedPrev.node.replaceWith(rebuilt);
      renderedMsgNodeCache.set(prevKey, { node: rebuilt, sig: nextPrevSig });
      if (anchor && anchor.el === cachedPrev.node) {
        anchor.el = rebuilt;
      }
    }
  }

  // Build only the K newly prepended older nodes (strictly off-screen -> cv-auto)
  const frag = document.createDocumentFragment();
  let lastDay = '';
  let prevSenderKey = null;
  let prevTimeMs = 0;

  for (let i = 0; i < batch.length; i++) {
    const msg = batch[i];
    const createdAt = msg.status?.createdAt;
    const createdMs = createdAt ? Date.parse(createdAt) : 0;
    const dayLabel = createdAt ? formatDayLabel(createdAt) : '';
    if (dayLabel && dayLabel !== lastDay) {
      const pillKey = `day:${dayLabel}`;
      const pill = document.createElement('div');
      pill.className = 'date-pill';
      pill.textContent = dayLabel;
      renderedMsgNodeCache.set(pillKey, { node: pill, sig: dayLabel });
      frag.appendChild(pill);
      lastDay = dayLabel;
      prevSenderKey = null;
    }

    const isGrouped = isMessageGroupedWithPrev(msg, createdMs, prevSenderKey, prevTimeMs);
    prevSenderKey = getMessageSenderKey(msg);
    prevTimeMs = createdMs;

    const showSender = Boolean(conv?.type === 'group' && msg.direction === 'inbound' && msg.sender?.name && !isGrouped);
    const msgKey = `msg:${msg.id}`;
    if (state.unreadDividerMsgId && String(msg.id) === String(state.unreadDividerMsgId)) {
      const divKey = `unread:${state.unreadDividerMsgId}`;
      let cachedDiv = renderedMsgNodeCache.get(divKey);
      if (!cachedDiv) {
        const divEl = document.createElement('div');
        divEl.className = 'unread-divider';
        divEl.dataset.unreadDivider = '1';
        divEl.textContent = 'Ungelesene Nachrichten';
        cachedDiv = { node: divEl, sig: divKey };
        renderedMsgNodeCache.set(divKey, cachedDiv);
      }
      frag.appendChild(cachedDiv.node);
    }
    const sig = messageRowSignature(chatId, msg, isGrouped, showSender);
    const row = buildMessageRowElement(chatId, msg, conv, isGrouped, createdAt, { deferRender: true });
    renderedMsgNodeCache.set(msgKey, { node: row, sig });
    frag.appendChild(row);
  }

  scrollEl.insertBefore(frag, historyTopEl.nextSibling);

  // Verify visual anchor: if native CSS overflow-anchor already kept the anchor pixel-locked,
  // do NOT mutate scrollTop (keeps Android Chrome touch-fling momentum intact!).
  if (anchor && anchor.el.isConnected) {
    const delta = anchor.el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) >= 0.5) {
      scrollEl.scrollTop += delta;
    }
  } else {
    const heightDelta = scrollEl.scrollHeight - prevScrollHeight;
    if (heightDelta > 0) {
      scrollEl.scrollTop = prevScrollTop + heightDelta;
    }
  }

  updateHistoryTopIndicator(chatId);
  updateScrollBottomButton();
}

async function fetchOlderPageFromServer(chatId, cursor, pageSize = PREFETCH_PAGE_SIZE) {
  const qs = new URLSearchParams({ limit: String(pageSize), before: cursor });
  const res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/messages?${qs.toString()}`);
  if (!res.ok) return null;
  const data = await res.json();
  return {
    messages: Array.isArray(data.messages) ? data.messages : [],
    hasMore: typeof data.hasMore === 'boolean' ? data.hasMore : undefined,
  };
}

function schedulePrefetchOlder(chatId, gen) {
  if (!state.authenticated || state.activeChatId !== chatId || gen !== state.fetchGen) return;
  if (!messageHistory.hasMoreRemote(chatId)) return;
  if (messageHistory.getReadyOlderCount(chatId) >= PREFETCH_TARGET_BUFFER) return;

  if (prefetchIdleHandle !== null) {
    if (typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(prefetchIdleHandle);
    } else {
      clearTimeout(prefetchIdleHandle);
    }
    prefetchIdleHandle = null;
  }

  const run = () => {
    prefetchIdleHandle = null;
    if (!state.authenticated || state.activeChatId !== chatId || gen !== state.fetchGen) return;
    void messageHistory
      .ensurePrefetched(chatId, fetchOlderPageFromServer, {
        targetBuffer: PREFETCH_TARGET_BUFFER,
        pageSize: PREFETCH_PAGE_SIZE,
        maxHops: 2,
      })
      .then(() => {
        if (state.activeChatId !== chatId || gen !== state.fetchGen) return;
        updateHistoryTopIndicator(chatId);
        // On tall screens where the initial page didn't fill the scroll viewport yet,
        // seamlessly top up from the warmed buffer so scrolling up is immediately possible.
        const el = els.messagesScroll;
        if (
          messageHistory.getReadyOlderCount(chatId) > 0 &&
          el.scrollHeight <= el.clientHeight + 220
        ) {
          const keepAtBottom = isNearBottom(el);
          const prevFirst = messageHistory.getRendered(chatId)[0];
          const batch = messageHistory.drainOlderBatch(chatId, PREPEND_BATCH_SIZE);
          if (batch.length > 0) {
            prependOlderMessagesToDom(chatId, batch, prevFirst);
            if (keepAtBottom) scrollToBottom();
            schedulePrefetchOlder(chatId, gen);
          }
        }
      });
  };

  if (typeof requestIdleCallback === 'function') {
    prefetchIdleHandle = requestIdleCallback(run, { timeout: 180 });
  } else {
    prefetchIdleHandle = setTimeout(run, 60);
  }
}

async function triggerLoadOlder(chatId, gen) {
  if (!chatId || state.activeChatId !== chatId || gen !== state.fetchGen) return;
  if (isDrainingOlder) return;

  // Fast path: splice synchronously from warm RAM buffer (0ms network wait!)
  if (messageHistory.getReadyOlderCount(chatId) > 0) {
    isDrainingOlder = true;
    try {
      const prevFirst = messageHistory.getRendered(chatId)[0];
      const batch = messageHistory.drainOlderBatch(chatId, PREPEND_BATCH_SIZE);
      if (batch.length > 0) {
        prependOlderMessagesToDom(chatId, batch, prevFirst);
      }
    } finally {
      isDrainingOlder = false;
    }
    schedulePrefetchOlder(chatId, gen);
    const el = els.messagesScroll;
    const triggerPx = Math.max(SCROLL_TOP_TRIGGER_MIN_PX, Math.round(el.clientHeight * SCROLL_TOP_TRIGGER_VIEWPORTS));
    if (el.scrollTop <= triggerPx && messageHistory.getReadyOlderCount(chatId) > 0) {
      scheduleScrollCheck();
    }
    return;
  }

  // Slow path: user outran the prefetcher -> await single in-flight fetch with delayed indicator
  if (!messageHistory.hasMoreRemote(chatId)) {
    updateHistoryTopIndicator(chatId);
    return;
  }

  isDrainingOlder = true;
  if (topLoadingTimer !== null) clearTimeout(topLoadingTimer);
  topLoadingTimer = setTimeout(() => {
    topLoadingTimer = null;
    if (state.activeChatId === chatId && gen === state.fetchGen && messageHistory.isFetchingOlder(chatId)) {
      updateHistoryTopIndicator(chatId, { showLoading: true });
    }
  }, TOP_SPINNER_DELAY_MS);

  try {
    await messageHistory.ensurePrefetched(chatId, fetchOlderPageFromServer, {
      targetBuffer: PREFETCH_TARGET_BUFFER,
      pageSize: PREFETCH_PAGE_SIZE,
      maxHops: 2,
    });
  } finally {
    if (topLoadingTimer !== null) {
      clearTimeout(topLoadingTimer);
      topLoadingTimer = null;
    }
    isDrainingOlder = false;
  }

  if (state.activeChatId !== chatId || gen !== state.fetchGen) return;

  if (messageHistory.getReadyOlderCount(chatId) > 0) {
    const prevFirst = messageHistory.getRendered(chatId)[0];
    const batch = messageHistory.drainOlderBatch(chatId, PREPEND_BATCH_SIZE);
    if (batch.length > 0) {
      prependOlderMessagesToDom(chatId, batch, prevFirst);
    }
    schedulePrefetchOlder(chatId, gen);
  } else {
    updateHistoryTopIndicator(chatId);
  }
}

function scheduleScrollCheck() {
  if (scrollCheckRaf) return;
  scrollCheckRaf = requestAnimationFrame(() => {
    scrollCheckRaf = 0;
    const chatId = state.activeChatId;
    if (!chatId || els.messagesScroll.dataset.renderedChatId !== chatId) return;
    updateScrollBottomButton();
    if (isProgrammaticJumpActive) return;
    const el = els.messagesScroll;
    if (el.scrollHeight <= el.clientHeight) return;
    const triggerPx = Math.max(SCROLL_TOP_TRIGGER_MIN_PX, Math.round(el.clientHeight * SCROLL_TOP_TRIGGER_VIEWPORTS));
    if (el.scrollTop <= triggerPx && messageHistory.hasMoreAvailable(chatId)) {
      void triggerLoadOlder(chatId, state.fetchGen);
    }
  });
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, { credentials: 'same-origin', ...options });
  if (res.status === 401) {
    const ct = res.headers?.get?.('content-type') || '';
    if (!ct || ct.toLowerCase().includes('json')) {
      showLogin();
      throw new Error('Unauthorized');
    }
  }
  return res;
}

let convRefreshInFlight = null;
let convRefreshQueued = false;

async function refreshConversations() {
  if (convRefreshInFlight) {
    convRefreshQueued = true;
    return convRefreshInFlight;
  }
  convRefreshInFlight = (async () => {
    try {
      const res = await apiFetch('/v1/conversations');
      if (!res.ok) return;
      const data = await res.json();
      state.conversations = Array.isArray(data.conversations) ? data.conversations : [];
      renderChatList();
      if (state.activeChatId) {
        const active = state.conversations.find((c) => c.chatId === state.activeChatId);
        if (active) renderChatHeader(active);
      }
      if (state.wordPredictEnabled && state.conversations.length > 0) {
        if (state.wordPredictEnabled) {
    wordPredict.seedFromConversations(state.conversations, apiFetch);
  }
        // Proactively warm reply chips for the top 3 recent inbound chats (huge win on touch where there is no hover).
        let prefetched = 0;
        for (const conv of state.conversations) {
          if (prefetched >= 3) break;
          if (!conv?.chatId || conv.chatId === state.activeChatId) continue;
          if (conv.unreadCount > 0 || conv.lastMessageDirection === 'inbound') {
            wordPredict.prefetchReply(conv.chatId);
            prefetched += 1;
          }
        }
      }
    } finally {
      convRefreshInFlight = null;
      if (convRefreshQueued) {
        convRefreshQueued = false;
        void refreshConversations();
      }
    }
  })();
  return convRefreshInFlight;
}

async function loadMessages(chatId, { stickBottom = true, preserveScroll = false, gen, prefetchOlder = false } = {}) {
  const expectedGen = gen ?? state.fetchGen;
  const qs = new URLSearchParams({ limit: String(INITIAL_RENDER_COUNT) });
  const res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/messages?${qs.toString()}`);
  if (!res.ok) return;
  const data = await res.json();
  const fetched = Array.isArray(data.messages) ? data.messages : [];
  const hasMore = typeof data.hasMore === 'boolean' ? data.hasMore : undefined;

  messageHistory.applyLatestPage(chatId, fetched, {
    hasMore,
    initialWindowSize: INITIAL_RENDER_COUNT,
  });

  // Discard stale fetch responses after rapid chat switch
  if (state.activeChatId !== chatId || expectedGen !== state.fetchGen) return;
  renderMessages(chatId, { stickBottom, preserveScroll });
  if (prefetchOlder) {
    schedulePrefetchOlder(chatId, expectedGen);
  }
}

async function openConversation(chatId, { fromPopstate = false } = {}) {
  const conv = state.conversations.find((c) => c.chatId === chatId);
  if (!conv) return;
  if (state.pendingShare && (conv.isLeft || conv.isDisabled)) {
    messageActions.showToast('In diesen Chat kann nicht gesendet werden — bitte anderen Chat wählen');
    return;
  }
  const prevChatId = state.activeChatId;
  const switched = prevChatId !== chatId;
  if (switched) {
    if (prevChatId) {
      workspaceMemory.captureChatScroll(prevChatId);
      const prevDraft = messageActions.isEditing()
        ? (messageActions.getSavedDraft() ?? '')
        : els.composerInput.value;
      setDraft(prevChatId, prevDraft);
      messageHistory.trimRenderedToTail(prevChatId, INITIAL_RENDER_COUNT);
    }
    clearChatError();
    // Staged attachments, link previews, message actions & emoji popovers never leak across chats
    cancelPendingHistoryTimers();
    state.hasNewMessagesBelow = false;
    state.unreadDividerMsgId = conv.unreadCount > 0 ? conv.firstUnreadMessageId || null : null;
    messageActions.resetForChatChange();
    typingCtrl.stop();
    voiceRecorder.cancel();
    mentionAutocomplete.close();
    clearPendingAttachment();
    clearPendingLinkPreview();
    state.dismissedLinkPreviewUrl = null;
    state.lastPastedLinkPreview = null;
    closeEmojiMenu();
    wordPredict.resetScope();
    delete els.messagesScroll.dataset.renderedChatId;
    clearRenderedMsgCache();
    els.messagesScroll.replaceChildren();
    els.scrollBottomBtn.hidden = true;
    els.composerInput.value = state.draftsByChat.get(chatId) ?? '';
    updateSendButtonState();
  }
  const gen = ++state.fetchGen;
  state.activeChatId = chatId;
  consumePendingShareIntoComposer(chatId, conv);
  if (state.linkPreviewEnabled && !state.pendingLinkPreview && els.composerInput.value) {
    const draftUrl = extractFirstHttpUrl(els.composerInput.value);
    if (draftUrl) {
      const cachedPreview = linkPreviewClient.getCached(draftUrl);
      if (cachedPreview) {
        renderReadyLinkPreview(chatId, draftUrl, cachedPreview);
      }
    }
  }
  els.appView.classList.add('has-open-chat');
  if (!fromPopstate) {
    const hash = '#chat=' + encodeURIComponent(chatId);
    if (pendingNavSync) {
      pendingNavSync = { type: 'to-chat', chatId, stepsLeft: 6 };
    } else if (history.state?.view === 'chat' && history.state?.navSession === NAV_SESSION_ID) {
      history.replaceState(makeChatHistoryState(chatId), '', hash);
      navLastDepth = 1;
    } else if (history.state?.view === 'chat-info' || history.state?.view === 'media') {
      pendingNavSync = { type: 'to-chat', chatId, stepsLeft: 6 };
      history.back();
    } else {
      if (history.state?.view !== 'list' || history.state?.navSession !== NAV_SESSION_ID || location.hash) {
        history.replaceState(makeListHistoryState(), '', getListUrl());
      }
      history.pushState(makeChatHistoryState(chatId), '', hash);
      navLastDepth = 1;
    }
  }
  renderChatHeader(conv);
  let unreadCleared = false;
  if (document.visibilityState === 'visible' && conv.unreadCount > 0) {
    conv.unreadCount = 0;
    unreadCleared = true;
    void apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/read`, { method: 'POST' })
      .then(() => scheduleWsRefresh({ conversations: true }))
      .catch(() => undefined);
  }
  if (unreadCleared) {
    renderChatList();
  } else {
    updateActiveChatRowHighlight(prevChatId, chatId);
  }

  // Instant paint from RAM / IndexedDB warm cache before network round-trip completes
  const savedScroll = workspaceMemory.getChatScroll(chatId);
  const wantBottom = !savedScroll || savedScroll.atBottom !== false;
  workspaceMemory.beginChatRestore();
  workspaceMemory.setActiveChat(chatId);

  const cached = await messageHistory.hydrateChat(chatId, { initialWindowSize: INITIAL_RENDER_COUNT });
  if (state.activeChatId !== chatId || gen !== state.fetchGen) return;
  if (cached.length > 0) {
    renderMessages(chatId, { stickBottom: wantBottom, preserveScroll: !wantBottom });
    if (!wantBottom) workspaceMemory.restoreChatScroll(chatId);
  }

  await loadMessages(chatId, { stickBottom: wantBottom, preserveScroll: !wantBottom, gen, prefetchOlder: true });
  if (state.activeChatId === chatId && gen === state.fetchGen) {
    if (!wantBottom) workspaceMemory.restoreChatScroll(chatId);
    workspaceMemory.finishChatRestore();
    if (!isCoarsePointer() && (!fromPopstate || document.activeElement === document.body)) {
      els.composerInput.focus();
    }
    if (els.composerInput.value.length === 0) {
      wordPredict.triggerReplyPrediction();
    } else {
      wordPredict.refresh();
    }
  }
}

function closeConversation({ fromPopstate = false } = {}) {
  const prevChatId = state.activeChatId;
  if (prevChatId) {
    workspaceMemory.captureChatScroll(prevChatId);
    const prevDraft = messageActions.isEditing()
      ? (messageActions.getSavedDraft() ?? '')
      : els.composerInput.value;
    setDraft(prevChatId, prevDraft);
    messageHistory.trimRenderedToTail(prevChatId, INITIAL_RENDER_COUNT);
  }
  workspaceMemory.setActiveChat(null);
  clearChatError();
  cancelPendingHistoryTimers();
  state.hasNewMessagesBelow = false;
  state.unreadDividerMsgId = null;
  messageActions.resetForChatChange();
  typingCtrl.stop();
  voiceRecorder.cancel();
  mentionAutocomplete.close();
  clearPendingAttachment();
  clearPendingLinkPreview();
  state.dismissedLinkPreviewUrl = null;
  state.lastPastedLinkPreview = null;
  closeEmojiMenu();
  wordPredict.resetScope();
  state.fetchGen++;
  state.activeChatId = null;
  delete els.chatPane.dataset.activeChatId;
  delete els.messagesScroll.dataset.renderedChatId;
  clearRenderedMsgCache();
  els.messagesScroll.replaceChildren();
  els.scrollBottomBtn.hidden = true;
  els.appView.classList.remove('has-open-chat');
  updateActiveChatRowHighlight(prevChatId, null);
  if (!fromPopstate) {
    const curView = history.state?.view;
    if (
      (curView === 'chat' && history.state?.navSession === NAV_SESSION_ID) ||
      curView === 'media' ||
      curView === 'chat-info'
    ) {
      pendingNavSync = { type: 'to-list', stepsLeft: 6 };
      history.back();
    } else if (curView !== 'list' || history.state?.navSession !== NAV_SESSION_ID || location.hash) {
      history.replaceState(makeListHistoryState(), '', getListUrl());
      navLastDepth = 0;
    }
  }
  if (!isCoarsePointer() && prevChatId) {
    const prevRowBtn = els.chatList.querySelector(`.chat-row[data-chat-id="${CSS.escape(prevChatId)}"] .chat-row-main`);
    if (prevRowBtn instanceof HTMLElement) {
      syncChatListRovingTabindex(prevRowBtn);
      prevRowBtn.focus({ preventScroll: true });
    }
  }
}

// ---------- Colon Emoji Autocomplete (:shortcode:) ----------
function syncEmojiComboboxAria() {
  if (!els.composerInput || !els.emojiPopover) return;
  const menu = state.emojiMenu;
  if (menu.open && menu.matches.length > 0 && els.emojiPopover.id) {
    els.composerInput.setAttribute('aria-expanded', 'true');
    els.composerInput.setAttribute('aria-controls', els.emojiPopover.id);
    els.composerInput.setAttribute('aria-activedescendant', `emoji-opt-${menu.selectedIndex}`);
  } else if (els.composerInput.getAttribute('aria-controls') === els.emojiPopover.id) {
    els.composerInput.setAttribute('aria-expanded', 'false');
    els.composerInput.removeAttribute('aria-controls');
    els.composerInput.removeAttribute('aria-activedescendant');
  }
}

function closeEmojiMenu() {
  state.emojiMenu.open = false;
  state.emojiMenu.matches = [];
  state.emojiMenu.start = -1;
  state.emojiMenu.end = -1;
  state.emojiMenu.selectedIndex = 0;
  els.emojiPopover.hidden = true;
  els.emojiPopover.replaceChildren();
  syncEmojiComboboxAria();
}

function searchEmojiShortcodes(query, limit = 8) {
  const q = query.toLowerCase();
  const exact = [];
  const prefix = [];
  const wordBoundary = [];
  const contains = [];

  for (const [code, emoji] of EMOJI_ENTRIES) {
    if (code === q) {
      exact.push([code, emoji]);
    } else if (code.startsWith(q)) {
      prefix.push([code, emoji]);
    } else if (code.includes('_' + q)) {
      wordBoundary.push([code, emoji]);
    } else if (code.includes(q)) {
      contains.push([code, emoji]);
    }
  }

  prefix.sort((a, b) => a[0].length - b[0].length || a[0].localeCompare(b[0]));
  wordBoundary.sort((a, b) => a[0].length - b[0].length || a[0].localeCompare(b[0]));
  contains.sort((a, b) => a[0].length - b[0].length || a[0].localeCompare(b[0]));

  return [...exact, ...prefix, ...wordBoundary, ...contains].slice(0, limit);
}

function renderEmojiMenu() {
  const menu = state.emojiMenu;
  if (!menu.open || menu.matches.length === 0) {
    els.emojiPopover.hidden = true;
    els.emojiPopover.replaceChildren();
    syncEmojiComboboxAria();
    return;
  }

  const frag = document.createDocumentFragment();
  menu.matches.forEach(([code, emoji], idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = `emoji-opt-${idx}`;
    btn.tabIndex = -1;
    btn.className = 'emoji-option' + (idx === menu.selectedIndex ? ' active' : '');
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === menu.selectedIndex));

    const glyph = document.createElement('span');
    glyph.className = 'emoji-glyph';
    setEmojifiedText(glyph, emoji);

    const label = document.createElement('span');
    label.className = 'emoji-code';
    label.textContent = `:${code}:`;

    btn.appendChild(glyph);
    btn.appendChild(label);
    btn.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
    });
    btn.addEventListener('click', () => {
      applyEmojiSelection(idx);
    });
    frag.appendChild(btn);
  });

  els.emojiPopover.replaceChildren(frag);
  els.emojiPopover.hidden = false;
  syncEmojiComboboxAria();
}

function replaceComposerRange(start, end, replacement) {
  const input = els.composerInput;
  const val = input.value;
  input.value = val.slice(0, start) + replacement + val.slice(end);
  const nextPos = start + replacement.length;
  input.setSelectionRange(nextPos, nextPos);
  updateSendButtonState();
}

function applyEmojiSelection(index) {
  const menu = state.emojiMenu;
  const picked = menu.matches[index];
  if (!picked) {
    closeEmojiMenu();
    return;
  }
  const [, emoji] = picked;
  replaceComposerRange(menu.start, menu.end, emoji);
  closeEmojiMenu();
  els.composerInput.focus();
}

function handleComposerEmojiInput() {
  const input = els.composerInput;
  const caret = input.selectionStart;
  if (caret === null || caret !== input.selectionEnd) {
    closeEmojiMenu();
    return;
  }
  const before = input.value.slice(0, caret);

  // 1. Instant auto-fill when user types closing colon: ":thumbsup:" -> "👍"
  const closedMatch = /(?:^|[\s([{"']):([a-zA-Z0-9_+-]{1,32}):$/.exec(before);
  if (closedMatch) {
    const code = closedMatch[1].toLowerCase();
    const emoji = EMOJI_SHORTCODES[code];
    if (emoji) {
      const tokenStart = caret - (closedMatch[1].length + 2);
      replaceComposerRange(tokenStart, caret, emoji);
      closeEmojiMenu();
      return;
    }
  }

  // 2. Live autocomplete popup while typing ":query" (avoid URLs and 18:30 timestamps)
  const openMatch = /(?:^|[\s([{"']):([a-zA-Z0-9_+-]{1,32})$/.exec(before);
  if (!openMatch) {
    closeEmojiMenu();
    return;
  }
  const query = openMatch[1];
  const matches = searchEmojiShortcodes(query, 8);
  if (matches.length === 0) {
    closeEmojiMenu();
    return;
  }

  state.emojiMenu.open = true;
  state.emojiMenu.start = caret - (query.length + 1);
  state.emojiMenu.end = caret;
  state.emojiMenu.matches = matches;
  state.emojiMenu.selectedIndex = 0;
  renderEmojiMenu();
}

function updateSendButtonState() {
  const activeConv = state.activeChatId
    ? state.conversations.find((c) => c.chatId === state.activeChatId)
    : null;
  if (isConversationReadOnly(activeConv)) {
    els.sendBtn.disabled = true;
    return;
  }
  const hasContent =
    Boolean(state.pendingAttachment) ||
    state.pendingAttachments.length > 0 ||
    els.composerInput.value.trim().length > 0;
  els.sendBtn.disabled = state.sending || !hasContent;
}

const defaultDesktopComposerPlaceholder =
  els.composerInput?.getAttribute('placeholder') || 'Nachricht schreiben…';

function updateComposerPlaceholder() {
  if (!els.composerInput) return;
  const list = state.pendingAttachments;
  if (list.length === 0) {
    els.composerInput.placeholder = isCoarsePointer()
      ? 'Nachricht…'
      : defaultDesktopComposerPlaceholder;
    return;
  }
  const hasImage = list.some((a) => a.isImage);
  if (isCoarsePointer()) {
    els.composerInput.placeholder = hasImage
      ? 'Bildunterschrift (optional)…'
      : 'Beschreibung (optional)…';
  } else {
    els.composerInput.placeholder = hasImage
      ? 'Optionale Bildunterschrift (oder Enter zum Senden)…'
      : 'Optionale Beschreibung (oder Enter zum Senden)…';
  }
}

function renderStagedAttachments() {
  const list = state.pendingAttachments;
  if (list.length === 0) {
    state.pendingAttachment = null;
    state.sendAttachmentAsFile = false;
    if (els.attachmentSendAsFile) els.attachmentSendAsFile.checked = false;
    if (els.attachmentSendAsFileWrap) els.attachmentSendAsFileWrap.hidden = true;
    if (els.attachmentList) {
      els.attachmentList.hidden = true;
      els.attachmentList.replaceChildren();
    }
    delete els.attachmentBar.dataset.attachmentChatId;
    els.attachmentBar.hidden = true;
    els.attachmentThumb.hidden = true;
    els.attachmentThumb.removeAttribute('src');
    els.attachmentName.textContent = '';
    els.attachmentInfo.textContent = '';
    els.fileInput.value = '';
    updateComposerPlaceholder();
    updateSendButtonState();
    return;
  }

  const first = list[0];
  state.pendingAttachment = first;
  els.attachmentBar.dataset.attachmentChatId = first.chatId;

  if (list.length === 1) {
    els.attachmentName.textContent = first.fileName;
    const kb = Math.max(1, Math.round(first.file.size / 1024));
    els.attachmentInfo.textContent = `${kb} KB · ${first.mediaType} · Enter zum Senden, Esc zum Abbrechen`;
    if (first.previewUrl) {
      els.attachmentThumb.src = first.previewUrl;
      els.attachmentThumb.hidden = false;
    } else {
      els.attachmentThumb.hidden = true;
    }
    if (els.attachmentList) {
      els.attachmentList.hidden = true;
      els.attachmentList.replaceChildren();
    }
  } else {
    const totalKb = Math.max(1, Math.round(list.reduce((s, a) => s + a.file.size, 0) / 1024));
    els.attachmentName.textContent = `${list.length} Dateien ausgewählt`;
    els.attachmentInfo.textContent = `${totalKb} KB gesamt · Enter zum Senden, Esc zum Abbrechen`;
    if (first.previewUrl) {
      els.attachmentThumb.src = first.previewUrl;
      els.attachmentThumb.hidden = false;
    } else {
      els.attachmentThumb.hidden = true;
    }
    if (els.attachmentList) {
      const frag = document.createDocumentFragment();
      list.forEach((item, idx) => {
        const chip = document.createElement('span');
        chip.className = 'attachment-chip';
        const lbl = document.createElement('span');
        lbl.textContent = item.fileName;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'attachment-chip-rm';
        rm.setAttribute('aria-label', `${item.fileName} entfernen`);
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
          state.pendingAttachments.splice(idx, 1);
          renderStagedAttachments();
        });
        chip.append(lbl, rm);
        frag.appendChild(chip);
      });
      els.attachmentList.replaceChildren(frag);
      els.attachmentList.hidden = false;
    }
  }

  const hasImage = list.some((a) => a.isImage);
  if (els.attachmentSendAsFileWrap) {
    els.attachmentSendAsFileWrap.hidden = !hasImage;
  }
  els.attachmentBar.hidden = false;
  updateComposerPlaceholder();
  updateSendButtonState();
}

function clearPendingAttachment() {
  for (const item of state.pendingAttachments) {
    if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
  }
  state.pendingAttachments = [];
  if (state.pendingAttachment?.previewUrl) {
    URL.revokeObjectURL(state.pendingAttachment.previewUrl);
  }
  renderStagedAttachments();
}

// ---------- Composer Link Preview (pasted URLs -> title + short description) ----------
const LINK_PREVIEW_PREF_KEY = 'dreimal:link-preview';
const LEGACY_LINK_PREVIEW_PREF_KEY = 'threema-core:link-preview';

function readLinkPreviewEnabled() {
  try {
    const val = localStorage.getItem(LINK_PREVIEW_PREF_KEY) ?? localStorage.getItem(LEGACY_LINK_PREVIEW_PREF_KEY);
    return val !== 'off';
  } catch {
    return true;
  }
}

function writeLinkPreviewEnabled(enabled) {
  state.linkPreviewEnabled = Boolean(enabled);
  try {
    localStorage.setItem(LINK_PREVIEW_PREF_KEY, state.linkPreviewEnabled ? 'on' : 'off');
  } catch {
    // Private browsing or quota full
  }
  if (!state.linkPreviewEnabled) {
    clearPendingLinkPreview();
  }
  renderLinkPreviewSetting();
}

function renderLinkPreviewSetting() {
  if (!els.linkPreviewSegmented) return;
  const val = state.linkPreviewEnabled ? 'on' : 'off';
  for (const btn of els.linkPreviewSegmented.querySelectorAll('.seg-btn')) {
    btn.setAttribute('aria-checked', String(btn.dataset.linkPreview === val));
  }
}

state.linkPreviewEnabled = readLinkPreviewEnabled();

const CLEAN_LINKS_PREF_KEY = 'dreimal:clean-links';
const LEGACY_CLEAN_LINKS_PREF_KEY = 'threema-core:clean-links';

function readCleanLinksOnPaste() {
  try {
    const val = localStorage.getItem(CLEAN_LINKS_PREF_KEY) ?? localStorage.getItem(LEGACY_CLEAN_LINKS_PREF_KEY);
    return val !== 'off';
  } catch {
    return true;
  }
}

function writeCleanLinksOnPaste(enabled) {
  state.cleanLinksOnPaste = Boolean(enabled);
  try {
    localStorage.setItem(CLEAN_LINKS_PREF_KEY, state.cleanLinksOnPaste ? 'on' : 'off');
  } catch {
    // Private browsing or quota full
  }
  renderCleanLinksSetting();
}

function renderCleanLinksSetting() {
  if (!els.cleanLinksSegmented) return;
  const val = state.cleanLinksOnPaste ? 'on' : 'off';
  for (const btn of els.cleanLinksSegmented.querySelectorAll('.seg-btn')) {
    btn.setAttribute('aria-checked', String(btn.dataset.cleanLinks === val));
  }
}

state.cleanLinksOnPaste = readCleanLinksOnPaste();

function insertComposerText(input, text) {
  if (!input) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  const before = input.value;
  let insertedViaExec = false;
  if (document.activeElement === input && typeof document.execCommand === 'function') {
    try {
      insertedViaExec = document.execCommand('insertText', false, text) && input.value !== before;
    } catch {
      insertedViaExec = false;
    }
  }
  if (!insertedViaExec) {
    if (typeof input.setRangeText === 'function') {
      input.setRangeText(text, start, end, 'end');
    } else {
      input.value = before.slice(0, start) + text + before.slice(end);
      const caret = start + text.length;
      input.selectionStart = caret;
      input.selectionEnd = caret;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

const WORD_PREDICT_PREF_KEY = 'threema.wordPredict';
const WORD_PREDICT_SENSITIVITY_KEY = 'threema.wordPredictSensitivity';
const WORD_PREDICT_REPLY_BACKEND_KEY = 'threema.wordPredictReplyBackend';

function readWordPredictEnabled() {
  try {
    const raw = localStorage.getItem(WORD_PREDICT_PREF_KEY);
    return raw === 'on';
  } catch {
    return false;
  }
}

function readWordPredictSensitivity() {
  try {
    return normalizeSensitivity(localStorage.getItem(WORD_PREDICT_SENSITIVITY_KEY));
  } catch {
    return 'balanced';
  }
}

function readWordPredictReplyBackend() {
  try {
    return normalizeReplyBackend(localStorage.getItem(WORD_PREDICT_REPLY_BACKEND_KEY));
  } catch {
    return 'local';
  }
}

function writeWordPredictEnabled(enabled) {
  state.wordPredictEnabled = Boolean(enabled);
  try {
    localStorage.setItem(WORD_PREDICT_PREF_KEY, state.wordPredictEnabled ? 'on' : 'off');
  } catch {
    // Private browsing or quota full
  }
  if (!state.wordPredictEnabled) {
    wordPredict.clear();
  } else {
    if (state.conversations.length > 0) {
      wordPredict.seedFromConversations(state.conversations, apiFetch);
    }
    if (els.composerInput?.value?.length === 0) {
      wordPredict.triggerReplyPrediction();
    } else {
      wordPredict.refresh();
    }
  }
  renderWordPredictSetting();
}

function writeWordPredictSensitivity(level) {
  state.wordPredictSensitivity = normalizeSensitivity(level);
  try {
    localStorage.setItem(WORD_PREDICT_SENSITIVITY_KEY, state.wordPredictSensitivity);
  } catch {
    // Private browsing or quota full
  }
  wordPredict.setSensitivity(state.wordPredictSensitivity);
  renderWordPredictSetting();
}

function writeWordPredictReplyBackend(mode) {
  state.wordPredictReplyBackend = normalizeReplyBackend(mode);
  try {
    localStorage.setItem(WORD_PREDICT_REPLY_BACKEND_KEY, state.wordPredictReplyBackend);
  } catch {
    // Private browsing or quota full
  }
  wordPredict.setReplyBackend(state.wordPredictReplyBackend);
  renderWordPredictSetting();
}

function renderWordPredictMetrics(metrics) {
  if (!els.wordPredictKpi) return;
  const m = metrics ?? wordPredict.getMetrics();
  const parts = [];
  if (m.shown > 0) {
    parts.push(`${m.accepted} / ${m.shown} übernommen (${m.acceptanceRatePct} %)`);
    if (m.savedChars > 0) {
      parts.push(`${m.savedChars} Zeichen gespart`);
    }
  } else {
    parts.push('Noch keine Vorschläge erfasst');
  }
  if (m.learnedMessages > 0) {
    parts.push(`${m.learnedMessages} eigene Nachrichten gelernt`);
  }
  if (els.wordPredictStatusHint) {
    if (!state.wordPredictEnabled) {
      els.wordPredictStatusHint.textContent = 'Aus';
    } else {
      const fastOk = m.localLlm?.fastApi?.available;
      const wordBaseOk = m.localLlm?.wordBase?.available;
      const localOk = m.localLlm?.available;
      const shortModel = (id) => (typeof id === 'string' && id.includes('/') ? id.split('/').pop() : id);
      const replyLabel = fastOk
        ? `API ${shortModel(m.localLlm.fastApi.model) || 'Fast'}`
        : localOk
          ? `Lokal ${m.localLlm.model || '1B'}`
          : 'Aus';
      const typeLabel = fastOk
        ? `Tippen: API ${shortModel(m.localLlm.fastApi.model) || 'Fast'} + WASM`
        : wordBaseOk
          ? `Tippen: ${shortModel(m.localLlm.wordBase.model) || 'Base'} + WASM`
          : 'Tippen: WASM';
      els.wordPredictStatusHint.textContent = `Antwort: ${replyLabel} · ${typeLabel}`;
    }
  }
  if (els.wordPredictReplyBackendSegmented) {
    els.wordPredictReplyBackendSegmented.hidden = !state.wordPredictEnabled || Boolean(m.localLlm?.fastApi?.available);
  }
  els.wordPredictKpi.textContent = parts.join(' · ');
  if (els.wordPredictKpiReset) {
    els.wordPredictKpiReset.hidden = m.shown === 0 && m.accepted === 0 && m.dismissed === 0;
  }
}

function renderWordPredictSetting() {
  if (!els.wordPredictSegmented) return;
  const val = state.wordPredictEnabled ? 'on' : 'off';
  for (const btn of els.wordPredictSegmented.querySelectorAll('.seg-btn')) {
    btn.setAttribute('aria-checked', String(btn.dataset.wordPredict === val));
  }
  if (els.wordPredictSensitivitySegmented) {
    els.wordPredictSensitivitySegmented.hidden = !state.wordPredictEnabled;
    for (const btn of els.wordPredictSensitivitySegmented.querySelectorAll('.seg-btn')) {
      btn.setAttribute('aria-checked', String(btn.dataset.wordPredictSensitivity === state.wordPredictSensitivity));
    }
  }
  if (els.wordPredictReplyBackendSegmented) {
    els.wordPredictReplyBackendSegmented.hidden =
      !state.wordPredictEnabled || Boolean(wordPredict.getMetrics().localLlm?.fastApi?.available);
    for (const btn of els.wordPredictReplyBackendSegmented.querySelectorAll('.seg-btn')) {
      btn.setAttribute('aria-checked', String(btn.dataset.wordPredictReplyBackend === state.wordPredictReplyBackend));
    }
  }
  if (els.wordPredictKpiRow) {
    els.wordPredictKpiRow.hidden = !state.wordPredictEnabled;
  }
  renderWordPredictMetrics();
  settingsNav?.updateOverviewSubtitles();
}

state.wordPredictEnabled = readWordPredictEnabled();
state.wordPredictSensitivity = readWordPredictSensitivity();
state.wordPredictReplyBackend = readWordPredictReplyBackend();

function extractFirstHttpUrl(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = /(https?:\/\/[^\s<>"']+)/i.exec(text);
  if (!match) return null;
  let candidate = match[1];
  while (candidate.length > 0 && /[.,;:!?)\]}>'"]$/.test(candidate)) {
    const last = candidate[candidate.length - 1];
    if (last === ')') {
      const opens = (candidate.match(/\(/g) || []).length;
      const closes = (candidate.match(/\)/g) || []).length;
      if (closes <= opens) break;
    }
    candidate = candidate.slice(0, -1);
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

const linkPreviewClient = new LinkPreviewClient({
  fetchPreview: async (url, { signal }) => {
    const res = await apiFetch('/v1/link-preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.found || !isValidLinkPreviewPayload(data.preview)) return null;
    return data.preview;
  },
});

function isLinkPreviewUrlDismissed(url) {
  if (!state.dismissedLinkPreviewUrl || !url) return false;
  const dismissedKey = normalizeLinkPreviewUrl(state.dismissedLinkPreviewUrl) ?? state.dismissedLinkPreviewUrl;
  const targetKey = normalizeLinkPreviewUrl(url) ?? url;
  return dismissedKey === targetKey;
}

function clearPendingLinkPreview({ rememberDismissed = false } = {}) {
  if (rememberDismissed && state.pendingLinkPreview?.url) {
    const dismissedUrl = state.pendingLinkPreview.url;
    state.dismissedLinkPreviewUrl = normalizeLinkPreviewUrl(dismissedUrl) ?? dismissedUrl;
    state.lastPastedLinkPreview = null;
  }
  // Detach UI binding only; decoupled in-flight fetches in linkPreviewClient
  // finish warming the cache for subsequent chats instead of being aborted.
  state.linkPreviewGen++;
  state.pendingLinkPreview = null;
  if (els.linkPreviewBar) {
    delete els.linkPreviewBar.dataset.previewChatId;
    els.linkPreviewBar.hidden = true;
    els.linkPreviewBar.classList.remove('is-loading');
  }
  if (els.linkPreviewTitle) els.linkPreviewTitle.textContent = '';
  if (els.linkPreviewDesc) {
    els.linkPreviewDesc.textContent = '';
    els.linkPreviewDesc.hidden = true;
  }
  if (els.linkPreviewInsert) {
    els.linkPreviewInsert.hidden = true;
  }
}

function renderReadyLinkPreview(chatId, url, preview) {
  state.pendingLinkPreview = {
    chatId,
    url,
    status: 'ready',
    preview,
  };

  const metaSuffix =
    preview.kind === 'youtube' && preview.author
      ? `YouTube · ${preview.author}`
      : preview.siteName || '';
  const titleLine =
    metaSuffix && !preview.title.toLowerCase().endsWith(metaSuffix.toLowerCase())
      ? `${preview.title} (${metaSuffix})`
      : preview.title;

  if (els.linkPreviewBar) {
    els.linkPreviewBar.dataset.previewChatId = chatId;
    els.linkPreviewBar.classList.remove('is-loading');
    els.linkPreviewBar.hidden = false;
  }
  if (els.linkPreviewTitle) {
    setEmojifiedText(els.linkPreviewTitle, titleLine);
  }
  if (els.linkPreviewDesc) {
    if (preview.description) {
      setEmojifiedText(els.linkPreviewDesc, preview.description);
      els.linkPreviewDesc.hidden = false;
    } else {
      els.linkPreviewDesc.textContent = 'Wird beim Senden als Kontextzeile über dem Link mitgeschickt';
      els.linkPreviewDesc.hidden = false;
    }
  }
  if (els.linkPreviewInsert) {
    els.linkPreviewInsert.hidden = false;
  }
}

function applyLinkPreviewToComposerText(text, preview, url) {
  const formatted = preview?.formattedText?.trim();
  if (!formatted) return text;
  if (text.includes(formatted)) return text;
  const trimmed = text.trim();
  if (trimmed === url || trimmed.startsWith(url)) {
    return `${formatted}\n${trimmed}`;
  }
  return `${trimmed}\n\n${formatted}`;
}

function insertPendingLinkPreviewIntoComposer() {
  const pending = state.pendingLinkPreview;
  if (!pending || pending.status !== 'ready' || !pending.preview) return;
  if (pending.chatId !== state.activeChatId) {
    clearPendingLinkPreview();
    return;
  }
  const current = els.composerInput.value;
  if (!current.includes(pending.url)) {
    clearPendingLinkPreview();
    return;
  }
  els.composerInput.value = applyLinkPreviewToComposerText(current, pending.preview, pending.url);
  clearPendingLinkPreview({ rememberDismissed: true });
  updateSendButtonState();
  els.composerInput.focus();
}

async function requestLinkPreview(url) {
  const chatId = state.activeChatId;
  if (!state.authenticated || !chatId || !state.linkPreviewEnabled || !url) return;
  if (isLinkPreviewUrlDismissed(url)) return;
  const targetKey = normalizeLinkPreviewUrl(url);
  if (!targetKey) return;
  if (
    state.pendingLinkPreview &&
    state.pendingLinkPreview.chatId === chatId &&
    (state.pendingLinkPreview.url === url ||
      normalizeLinkPreviewUrl(state.pendingLinkPreview.url) === targetKey)
  ) {
    return;
  }
  if (!els.composerInput.value.includes(url)) return;

  // Fast synchronous hit: attach cached preview immediately with zero network RTT.
  const cached = linkPreviewClient.getCached(url);
  if (cached) {
    clearPendingLinkPreview();
    renderReadyLinkPreview(chatId, url, cached);
    return;
  }

  clearPendingLinkPreview();
  const gen = state.linkPreviewGen;
  state.pendingLinkPreview = {
    chatId,
    url,
    status: 'loading',
  };

  if (els.linkPreviewBar) {
    els.linkPreviewBar.dataset.previewChatId = chatId;
    els.linkPreviewBar.classList.add('is-loading');
    els.linkPreviewBar.hidden = false;
  }
  if (els.linkPreviewTitle) {
    els.linkPreviewTitle.textContent = 'Link-Vorschau wird geladen…';
  }
  if (els.linkPreviewDesc) {
    els.linkPreviewDesc.textContent = '';
    els.linkPreviewDesc.hidden = true;
  }
  if (els.linkPreviewInsert) {
    els.linkPreviewInsert.hidden = true;
  }

  const preview = await linkPreviewClient.resolve(url);
  if (gen !== state.linkPreviewGen || state.activeChatId !== chatId) return;
  if (!els.composerInput.value.includes(url) || isLinkPreviewUrlDismissed(url)) {
    clearPendingLinkPreview();
    return;
  }
  if (!preview) {
    clearPendingLinkPreview();
    return;
  }
  renderReadyLinkPreview(chatId, url, preview);
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function buildImageMeta(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      let thumbnailBase64;
      let thumbnailMediaType;
      try {
        const maxDim = 320;
        const scale = Math.min(1, maxDim / Math.max(width || 1, height || 1));
        const tw = Math.max(1, Math.round(width * scale));
        const th = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = tw;
        canvas.height = th;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, tw, th);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
          const comma = dataUrl.indexOf(',');
          if (comma > 0) {
            thumbnailBase64 = dataUrl.slice(comma + 1);
            thumbnailMediaType = 'image/jpeg';
          }
        }
      } catch {
        // Fallback without thumbnail
      }
      URL.revokeObjectURL(url);
      resolve({
        dimensions: width > 0 && height > 0 ? { width, height } : undefined,
        thumbnailBase64,
        thumbnailMediaType,
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({});
    };
    img.src = url;
  });
}

const IMAGE_EXT_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

const MEDIA_EXT_MIME = {
  ...IMAGE_EXT_MIME,
  mp3: 'audio/mpeg',
  mpga: 'audio/mpeg',
  mp2: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  wave: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  weba: 'audio/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
};

function inferFileMediaType(file) {
  if (file.type && file.type.trim().length > 0 && file.type.trim() !== 'application/octet-stream') {
    return file.type.trim();
  }
  const name = typeof file.name === 'string' ? file.name : '';
  const dot = name.lastIndexOf('.');
  if (dot >= 0) {
    const ext = name.slice(dot + 1).toLowerCase();
    if (MEDIA_EXT_MIME[ext]) return MEDIA_EXT_MIME[ext];
  }
  return 'application/octet-stream';
}

async function stageFileAttachment(fileOrFiles, { append = false } = {}) {
  if (!state.activeChatId || !fileOrFiles) return;
  const incoming = Array.isArray(fileOrFiles)
    ? fileOrFiles
    : fileOrFiles instanceof FileList
      ? Array.from(fileOrFiles)
      : [fileOrFiles];
  if (incoming.length === 0) return;

  const maxBytes = 25 * 1024 * 1024;
  const maxFiles = 10;
  if (!append) {
    clearPendingAttachment();
  }

  for (const file of incoming) {
    if (!file) continue;
    if (state.pendingAttachments.length >= maxFiles) {
      messageActions.showToast(`Maximal ${maxFiles} Dateien gleichzeitig`);
      break;
    }
    if (file.size === 0 || file.size > maxBytes) {
      showChatError(`Datei „${file.name || 'Anhang'}“ ist leer oder größer als 25 MB — bitte kleinere Datei wählen.`);
      continue;
    }
    const mediaType = inferFileMediaType(file);
    const ext = mediaType.startsWith('image/') ? mediaType.split('/')[1]?.replace('jpeg', 'jpg') || 'png' : 'bin';
    const fileName = file.name && file.name.trim().length > 0 ? file.name : `clipboard-${Date.now()}.${ext}`;
    const isImage = mediaType.startsWith('image/');
    const previewUrl = isImage ? URL.createObjectURL(file) : null;
    state.pendingAttachments.push({
      chatId: state.activeChatId,
      file,
      fileName,
      mediaType,
      isImage,
      previewUrl,
    });
  }

  renderStagedAttachments();
  els.composerInput.focus();
}

// Durable client-side offline outbox:
// Persists unsent messages keyed by Idempotency-Key across offline drops & reloads,
// auto-flushes on WebSocket/network reconnect, and clears on explicit logout.
const localOutbox = (function createLocalOutbox() {
  const STORAGE_KEY = 'threema.outbox.v1';
  const MAX_ITEMS = 40;
  const MAX_FILE_B64_CHARS = 2 * 1024 * 1024; // ~1.5 MB binary cap for localStorage safety
  let items = load();
  let flushing = false;

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((x) => x && typeof x.idemKey === 'string' && typeof x.chatId === 'string')
        .map((x) => ({ ...x, sending: false }));
    } catch {
      return [];
    }
  }

  function persist() {
    try {
      const serializable = items.slice(-MAX_ITEMS).map(({ sending: _s, ...rest }) => rest);
      if (serializable.length === 0) {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
      }
    } catch {
      // Storage quota exceeded: keep in-memory copy for this tab session
    }
  }

  function rerenderChat(chatId) {
    if (state.activeChatId === chatId) {
      renderMessages(chatId, { stickBottom: true });
    }
  }

  function enqueue(entry) {
    const idx = items.findIndex((i) => i.idemKey === entry.idemKey);
    const safeEntry = { ...entry };
    if (safeEntry.filePayload && typeof safeEntry.filePayload.dataBase64 === 'string' && safeEntry.filePayload.dataBase64.length > MAX_FILE_B64_CHARS) {
      // Keep full filePayload in memory for retry within session, omit oversized base64 only if storage fails
    }
    if (idx >= 0) items[idx] = safeEntry;
    else items.push(safeEntry);
    if (items.length > MAX_ITEMS) items = items.slice(-MAX_ITEMS);
    persist();
    rerenderChat(entry.chatId);
  }

  function remove(idemKey) {
    const prev = items.find((i) => i.idemKey === idemKey);
    if (!prev) return;
    items = items.filter((i) => i.idemKey !== idemKey);
    persist();
    rerenderChat(prev.chatId);
  }

  function clearAll() {
    const chats = new Set(items.map((i) => i.chatId));
    items = [];
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    for (const c of chats) rerenderChat(c);
  }

  function forChatAsMessages(chatId) {
    return items
      .filter((i) => i.chatId === chatId)
      .map((i) => ({
        id: `outbox:${i.idemKey}`,
        chatId: i.chatId,
        ordinal: Number.MAX_SAFE_INTEGER,
        kind: 'regular',
        direction: 'outbound',
        sender: { type: 'self', name: 'Me' },
        text: i.kind === 'file' ? i.text || `📎 ${i.filePayload?.fileName || 'Anhang'}` : i.text,
        status: { createdAt: i.createdAt },
        _localOutbox: i,
      }));
  }

  async function dispatchEntry(entry, { manual = false } = {}) {
    if (!state.authenticated || entry.sending) return false;
    if (manual && entry.needsManualRetry) {
      // User explicitly confirmed retry after ambiguous server outcome: mint fresh idempotency key
      const newKey = crypto.randomUUID ? crypto.randomUUID() : `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      entry.idemKey = newKey;
      entry.needsManualRetry = false;
      persist();
    }
    entry.sending = true;
    entry.lastError = undefined;
    rerenderChat(entry.chatId);
    try {
      let res;
      if (entry.kind === 'file' && entry.filePayload) {
        res = await apiFetch(`/v1/conversations/${encodeURIComponent(entry.chatId)}/files`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': entry.idemKey,
          },
          body: JSON.stringify(entry.filePayload),
        });
      } else {
        res = await apiFetch(`/v1/conversations/${encodeURIComponent(entry.chatId)}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': entry.idemKey,
          },
          body: JSON.stringify({ type: 'text', text: entry.text }),
        });
      }
      if (res.ok) {
        remove(entry.idemKey);
        const tasks = [refreshConversations()];
        if (state.activeChatId === entry.chatId) {
          tasks.push(loadMessages(entry.chatId, { stickBottom: true, gen: state.fetchGen }));
        }
        await Promise.all(tasks);
        return true;
      }
      if (res.status === 502 || res.status === 504 || res.status === 409) {
        entry.sending = false;
        entry.lastError = `HTTP ${res.status}`;
        entry.needsManualRetry = true;
        persist();
        rerenderChat(entry.chatId);
        return false;
      }
      if (res.status >= 500 || res.status === 408 || res.status === 429) {
        entry.sending = false;
        entry.lastError = `HTTP ${res.status}`;
        persist();
        rerenderChat(entry.chatId);
        return false;
      }
      // 4xx non-retryable (except 408/409/429): keep visible with error label so user can discard or inspect
      const errData = await res.json().catch(() => ({}));
      entry.sending = false;
      entry.lastError = errData?.error?.message || `HTTP ${res.status}`;
      entry.needsManualRetry = true;
      persist();
      rerenderChat(entry.chatId);
      return false;
    } catch {
      entry.sending = false;
      entry.lastError = 'offline';
      persist();
      rerenderChat(entry.chatId);
      return false;
    }
  }

  async function retryOne(idemKey) {
    const entry = items.find((i) => i.idemKey === idemKey);
    if (!entry) return;
    await dispatchEntry(entry, { manual: true });
  }

  async function flushAll() {
    if (flushing || !state.authenticated || items.length === 0) return;
    flushing = true;
    try {
      const snapshot = [...items];
      for (const entry of snapshot) {
        if (!items.includes(entry)) continue;
        // Never auto-retry ambiguous outcomes (502/504/409) or permanent 4xx errors without user click
        if (entry.needsManualRetry) continue;
        if (entry.lastError && entry.lastError !== 'offline' && entry.lastError !== 'HTTP 503' && entry.lastError !== 'HTTP 429') {
          continue;
        }
        const ok = await dispatchEntry(entry, { manual: false });
        if (!ok) break;
      }
    } finally {
      flushing = false;
    }
  }

  return { enqueue, remove, clearAll, forChatAsMessages, retryOne, flushAll };
})();

async function retryServerPendingMessage(chatId, messageId, btn) {
  if (!state.authenticated || !btn) return;
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Sende…';
  try {
    const res = await apiFetch(
      `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/retry`,
      { method: 'POST' },
    );
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      btn.disabled = false;
      btn.textContent = origLabel;
      showChatError(errData?.error?.message || `Erneutes Senden fehlgeschlagen (${res.status}) — bitte erneut versuchen.`);
      return;
    }
    clearChatError();
    const tasks = [refreshConversations()];
    if (state.activeChatId === chatId) {
      tasks.push(loadMessages(chatId, { stickBottom: isNearBottom(els.messagesScroll), gen: state.fetchGen }));
    }
    await Promise.all(tasks);
  } catch {
    btn.disabled = false;
    btn.textContent = origLabel;
    showChatError('Server momentan nicht erreichbar — Verbindung prüfen und gleich noch einmal versuchen.');
  }
}

async function sendCurrentMessage() {
  const chatId = state.activeChatId;
  if (!chatId || state.sending) return;
  const activeConv = state.conversations.find((c) => c.chatId === chatId);
  if (isConversationReadOnly(activeConv)) return;
  // If user hits Send while dictating, drain final spoken words cleanly before submitting.
  if (dictation.active) {
    await dictation.stop();
  }
  if (state.activeChatId !== chatId) return;
  const rawText = els.composerInput.value.trim();
  if (messageActions.isEditing()) {
    state.sending = true;
    updateSendButtonState();
    try {
      await messageActions.submitEdit(rawText);
    } finally {
      state.sending = false;
      updateSendButtonState();
    }
    return;
  }
  const attachments = state.pendingAttachments.length > 0
    ? [...state.pendingAttachments]
    : state.pendingAttachment
      ? [state.pendingAttachment]
      : [];
  const attachment = attachments[0] || null;
  const forceSendAsFile = Boolean(els.attachmentSendAsFile?.checked || state.sendAttachmentAsFile);
  const linkPreview = state.pendingLinkPreview;
  const lastPasted = state.lastPastedLinkPreview;
  if (!rawText && attachments.length === 0) return;
  if (attachment && attachment.chatId && attachment.chatId !== chatId) {
    clearPendingAttachment();
    return;
  }
  const quoteMessageId = attachments.length > 0 ? undefined : messageActions.consumeQuoteMessageId(chatId);

  const activePreviewUrl =
    !attachment && state.linkPreviewEnabled
      ? (linkPreview && linkPreview.chatId === chatId && rawText.includes(linkPreview.url)
          ? linkPreview.url
          : lastPasted && lastPasted.chatId === chatId && rawText.includes(lastPasted.url)
            ? lastPasted.url
            : null)
      : null;
  const previewDismissed = Boolean(activePreviewUrl && isLinkPreviewUrlDismissed(activePreviewUrl));
  let resolvedPreview =
    activePreviewUrl && !previewDismissed
      ? (linkPreview &&
         linkPreview.status === 'ready' &&
         linkPreview.chatId === chatId &&
         linkPreview.preview &&
         rawText.includes(linkPreview.url)
           ? linkPreview.preview
           : linkPreviewClient.getCached(activePreviewUrl))
      : null;
  const shouldGraceWait =
    Boolean(activePreviewUrl && !previewDismissed && !resolvedPreview) &&
    ((linkPreview?.status === 'loading' && linkPreview.chatId === chatId) ||
      linkPreviewClient.isInFlight(activePreviewUrl));

  let text =
    resolvedPreview && activePreviewUrl && rawText.includes(activePreviewUrl)
      ? applyLinkPreviewToComposerText(rawText, resolvedPreview, activePreviewUrl)
      : rawText;

  state.sending = true;
  typingCtrl.stop();
  closeEmojiMenu();
  if (state.wordPredictEnabled) {
    wordPredict.observeSubmitted(rawText);
  }
  // Capture & clear composer immediately so switching chats mid-send never wipes the next chat's draft
  els.composerInput.value = '';
  setDraft(chatId, '');
  clearChatError();
  clearPendingAttachment();
  clearPendingLinkPreview();
  state.dismissedLinkPreviewUrl = null;
  state.lastPastedLinkPreview = null;
  updateSendButtonState();
  const idemKey = crypto.randomUUID ? crypto.randomUUID() : `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const createdAt = new Date().toISOString();
  let filePayload = null;

  try {
    if (shouldGraceWait && activePreviewUrl) {
      const waitedPreview = await linkPreviewClient.waitForInFlight(
        activePreviewUrl,
        DEFAULT_LINK_PREVIEW_SEND_GRACE_MS,
      );
      if (!state.authenticated) return;
      if (waitedPreview && rawText.includes(activePreviewUrl)) {
        resolvedPreview = waitedPreview;
        text = applyLinkPreviewToComposerText(rawText, waitedPreview, activePreviewUrl);
      }
    }
    let res;
    if (attachments.length > 0) {
      for (let idx = 0; idx < attachments.length; idx++) {
        const curAtt = attachments[idx];
        const attKey = idx === 0 ? idemKey : `${idemKey}-${idx}`;
        const buf = await curAtt.file.arrayBuffer();
        const dataBase64 = arrayBufferToBase64(buf);
        const sendAsFile = forceSendAsFile || !curAtt.isImage;
        const imageMeta = curAtt.isImage && !sendAsFile ? await buildImageMeta(curAtt.file) : {};
        filePayload = {
          fileName: curAtt.fileName,
          mediaType: curAtt.mediaType,
          dataBase64,
          caption: idx === 0 && text ? text : undefined,
          sendAsFile,
          ...(imageMeta.dimensions ? { dimensions: imageMeta.dimensions } : {}),
          ...(imageMeta.thumbnailBase64 ? { thumbnailBase64: imageMeta.thumbnailBase64 } : {}),
          ...(imageMeta.thumbnailMediaType ? { thumbnailMediaType: imageMeta.thumbnailMediaType } : {}),
        };
        res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/files`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': attKey,
          },
          body: JSON.stringify(filePayload),
        });
        if (!res.ok) break;
      }
    } else {
      res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': idemKey,
        },
        body: JSON.stringify({
          type: 'text',
          text,
          ...(quoteMessageId ? { quoteMessageId } : {}),
        }),
      });
    }

    if (!res.ok) {
      if (res.status >= 500 || res.status === 408 || res.status === 429) {
        localOutbox.enqueue({
          idemKey,
          chatId,
          kind: filePayload ? 'file' : 'text',
          text,
          ...(filePayload ? { filePayload } : {}),
          createdAt,
          lastError: `HTTP ${res.status}`,
          needsManualRetry: res.status === 502 || res.status === 504,
        });
        return;
      }
      const errData = await res.json().catch(() => ({}));
      if (text) {
        if (state.activeChatId === chatId && !els.composerInput.value) {
          els.composerInput.value = text;
          setDraft(chatId, text);
          updateSendButtonState();
        } else if (!state.draftsByChat.get(chatId)) {
          setDraft(chatId, text);
        }
      }
      showChatError(errData?.error?.message || `Senden fehlgeschlagen (${res.status}) — Text wurde im Entwurf erhalten.`);
      return;
    }
    const tasks = [refreshConversations()];
    if (state.activeChatId === chatId) {
      tasks.push(loadMessages(chatId, { stickBottom: true, gen: state.fetchGen }));
    }
    await Promise.all(tasks);
  } catch (err) {
    if (err instanceof Error && err.message === 'Unauthorized') return;
    // Network drop / daemon restart: preserve message in durable local outbox for auto-retry on reconnect
    localOutbox.enqueue({
      idemKey,
      chatId,
      kind: filePayload ? 'file' : 'text',
      text,
      ...(filePayload ? { filePayload } : {}),
      createdAt,
      lastError: 'offline',
    });
  } finally {
    state.sending = false;
    updateSendButtonState();
  }
}

// Coalesces bursts of WebSocket status/message events (e.g. sent -> delivered -> read) into a single HTTP refresh
let wsRefreshTimer = null;
let wsPendingConvs = false;
let wsPendingMsgChatId = null;
let wsPendingMsgStickBottom = false;
const wsPendingOlderMsgIds = new Map();

async function refreshOlderMutatedMessages(chatId, messageIds, expectedGen) {
  for (const msgId of messageIds) {
    if (state.activeChatId !== chatId || expectedGen !== state.fetchGen) return;
    try {
      const qs = new URLSearchParams({ around: msgId, limit: '5' });
      const res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/messages?${qs.toString()}`);
      if (!res.ok) continue;
      const data = await res.json();
      if (state.activeChatId !== chatId || expectedGen !== state.fetchGen) return;
      const fetched = Array.isArray(data.messages) ? data.messages : [];
      if (messageHistory.patchMessages(chatId, fetched)) {
        renderMessages(chatId, { stickBottom: false, preserveScroll: true });
      }
    } catch {
      // ignore transient refresh failure
    }
  }
}

function scheduleWsRefresh({ conversations = false, msgChatId = null, stickBottom = false, olderMessageId = null } = {}) {
  if (conversations) wsPendingConvs = true;
  if (msgChatId) {
    wsPendingMsgChatId = msgChatId;
    wsPendingMsgStickBottom = wsPendingMsgStickBottom || stickBottom;
    if (olderMessageId) {
      let idSet = wsPendingOlderMsgIds.get(msgChatId);
      if (!idSet) {
        idSet = new Set();
        wsPendingOlderMsgIds.set(msgChatId, idSet);
      }
      idSet.add(String(olderMessageId));
    }
  }
  if (wsRefreshTimer !== null) return;
  wsRefreshTimer = setTimeout(() => {
    wsRefreshTimer = null;
    const doConvs = wsPendingConvs;
    const targetChat = wsPendingMsgChatId;
    const stick = wsPendingMsgStickBottom;
    const olderIds = targetChat ? Array.from(wsPendingOlderMsgIds.get(targetChat) ?? []) : [];
    wsPendingConvs = false;
    wsPendingMsgChatId = null;
    wsPendingMsgStickBottom = false;
    wsPendingOlderMsgIds.clear();
    if (doConvs) {
      void refreshConversations();
    }
    if (targetChat && targetChat === state.activeChatId) {
      const gen = state.fetchGen;
      void loadMessages(targetChat, { stickBottom: stick, gen });
      if (olderIds.length > 0) {
        void refreshOlderMutatedMessages(targetChat, olderIds, gen);
      }
    }
  }, 60);
}

function connectEventsWs() {
  if (!state.authenticated) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/v1/events?afterSeq=${state.lastEventSeq}`;
  const ws = new WebSocket(url);
  state.ws = ws;

  ws.addEventListener('open', () => {
    const wasReconnect = state.wsHasConnected;
    state.wsHasConnected = true;
    state.wsRetryMs = 1000;
    updateConnectionBadge('ready', 'Online');
    void localOutbox.flushAll();
    if (wasReconnect) {
      scheduleWsRefresh({
        conversations: true,
        msgChatId: state.activeChatId || null,
        stickBottom: false,
      });
    }
  });

  ws.addEventListener('message', (ev) => {
    let parsed;
    try {
      parsed = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (typeof parsed.seq === 'number' && parsed.seq > state.lastEventSeq) {
      state.lastEventSeq = parsed.seq;
    }
    if (parsed.type === 'ui.prefs.updated' && parsed.payload) {
      uiPrefs.applyRemote(parsed.payload);
      return;
    }
    if (parsed.type === 'message.star.updated' && parsed.payload) {
      if (parsed.payload.clearedAll && parsed.payload.chatId) {
        const cid = String(parsed.payload.chatId);
        state.starredList = state.starredList.filter((r) => r.chatId !== cid);
        for (const k of [...state.starredByKey.keys()]) {
          if (k.startsWith(`${cid}\x1f`)) state.starredByKey.delete(k);
        }
        updateStarredBadge();
        if (state.activeChatId === cid) renderMessages(cid, { stickBottom: false });
        if (els.starredDialog?.open) renderStarredDialogList();
      } else if (parsed.payload.chatId && parsed.payload.messageId) {
        applyStarChange(
          String(parsed.payload.chatId),
          String(parsed.payload.messageId),
          Boolean(parsed.payload.starred),
          parsed.payload.record || null,
        );
      }
      return;
    }
    if (parsed.type === 'dictation.status.updated') {
      void dictation.refreshStatus(apiFetch);
      return;
    }
    if (parsed.type === 'connection.state') {
      const st = parsed.payload?.state;
      updateConnectionBadge(st === 'ready' ? 'ready' : 'connecting', st === 'ready' ? 'Online' : 'Verbinde…');
      return;
    }
    if (
      parsed.type === 'message.received' ||
      parsed.type === 'message.sent' ||
      parsed.type === 'message.status' ||
      parsed.type === 'message.updated' ||
      parsed.type === 'message.deleted' ||
      parsed.type === 'conversation.updated'
    ) {
      if (parsed.type === 'message.deleted' && parsed.chatId && parsed.payload?.messageId) {
        messageHistory.removeMessage(parsed.chatId, String(parsed.payload.messageId));
      }
      const isActiveChat = Boolean(parsed.chatId && parsed.chatId === state.activeChatId);
      let olderMutatedId = null;
      if (parsed.chatId && (parsed.type === 'message.updated' || parsed.type === 'message.status')) {
        const mutatedMsgId = parsed.payload?.messageId ? String(parsed.payload.messageId) : null;
        if (isActiveChat && mutatedMsgId) {
          const rendered = messageHistory.getRendered(parsed.chatId);
          const idx = rendered.findIndex((m) => String(m.id) === mutatedMsgId);
          const tailStart = Math.max(0, rendered.length - INITIAL_RENDER_COUNT);
          if (idx >= 0 && idx < tailStart) {
            olderMutatedId = mutatedMsgId;
          }
          messageHistory.invalidateOlderCache(parsed.chatId);
        } else if (!isActiveChat && parsed.type === 'message.updated') {
          messageHistory.invalidateOlderCache(parsed.chatId);
        }
      }
      scheduleWsRefresh({
        conversations: true,
        msgChatId: isActiveChat ? parsed.chatId : null,
        stickBottom:
          isActiveChat && parsed.type !== 'message.updated' && parsed.type !== 'message.deleted'
            ? isNearBottom(els.messagesScroll)
            : false,
        olderMessageId: olderMutatedId,
      });
      if (parsed.type === 'message.received' && parsed.chatId) {
        const convMeta = state.conversations.find((c) => c.chatId === parsed.chatId);
        browserNotifications.notifyIncoming({
          chatId: parsed.chatId,
          chatName: convMeta?.displayName || parsed.chatId,
          preview: formatNotificationPreview(parsed.payload),
        });
        if (!isActiveChat && state.wordPredictEnabled) {
          const targetChatId = parsed.chatId;
          setTimeout(() => {
            if (state.activeChatId !== targetChatId && state.wordPredictEnabled) {
              wordPredict.prefetchReply(targetChatId, { force: true });
            }
          }, 180);
        }
      }
      if (isActiveChat && parsed.type === 'message.received') {
        if (document.visibilityState === 'visible') {
          void apiFetch(`/v1/conversations/${encodeURIComponent(parsed.chatId)}/read`, { method: 'POST' }).catch(
            () => undefined,
          );
          if (els.composerInput.value.length === 0) {
            setTimeout(() => {
              if (state.activeChatId === parsed.chatId && els.composerInput.value.length === 0) {
                wordPredict.triggerReplyPrediction({ forceRefresh: true });
              }
            }, 140);
          }
        }
      }
    }
  });

  ws.addEventListener('close', () => {
    state.ws = null;
    if (!state.authenticated) return;
    updateConnectionBadge('offline', 'Verbinde erneut…');
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = setTimeout(() => {
      state.wsRetryMs = Math.min(15000, state.wsRetryMs * 2);
      connectEventsWs();
    }, state.wsRetryMs);
  });
}

function showLogin() {
  state.authenticated = false;
  state.wsHasConnected = false;
  wsPendingOlderMsgIds.clear();
  cancelPendingHistoryTimers();
  dictation.cancel();
  messageActions.resetForChatChange();
  state.draftsByChat.clear();
  clearPendingLinkPreview();
  state.dismissedLinkPreviewUrl = null;
  state.lastPastedLinkPreview = null;
  linkPreviewClient.clear();
  revokeInlineMediaBlobs();
  messageHistory.wipe();
  chatRowCache.clear();
  clearRenderedMsgCache();
  if (wsRefreshTimer !== null) {
    clearTimeout(wsRefreshTimer);
    wsRefreshTimer = null;
  }
  wsPendingConvs = false;
  wsPendingMsgChatId = null;
  wsPendingMsgStickBottom = false;
  if (state.ws) {
    try { state.ws.close(); } catch { /* ignore */ }
    state.ws = null;
  }
  clearTimeout(state.wsReconnectTimer);
  if (els.starredDialog?.open) {
    els.starredDialog.close();
    return;
  }
  if (els.mediaDialog.open) {
    els.mediaDialog.close();
  }
  if (els.chatInfoDialog?.open) {
    els.chatInfoDialog.close();
  }
  if (els.starredDialog?.open) {
    els.starredDialog.close();
  }
  setStarredRecords([]);
  state.chatDetailsCache.clear();
  state.chatInfoChatId = null;
  state.showArchived = false;
  syncArchiveHeader();
  if (els.settingsDialog?.open) {
    els.settingsDialog.close();
  }
  pendingNavSync = null;
  navLastDepth = 0;
  if (location.hash) {
    history.replaceState(null, '', location.pathname || '/');
  }
  if ('clearAppBadge' in navigator) {
    void navigator.clearAppBadge().catch(() => undefined);
  }
  sessionBoot.markUnauthenticated();
  if (els.bootView) {
    els.bootView.hidden = true;
  }
  els.appView.hidden = true;
  els.loginView.hidden = false;
  if (!isCoarsePointer() && (!document.activeElement || document.activeElement === document.body)) {
    els.tokenInput.focus();
  }
}

async function enterApp(displayName) {
  sessionBoot.markAuthenticated();
  state.authenticated = true;
  state.displayName = displayName || 'Threema';
  syncArchiveHeader();
  if (els.bootView) {
    els.bootView.hidden = true;
  }
  els.loginView.hidden = true;
  els.appView.hidden = false;

  const healthTask = apiFetch('/v1/health')
    .then(async (healthRes) => {
      if (!healthRes.ok) return;
      const health = await healthRes.json();
      state.lastEventSeq = Number(health.lastEventSeq || 0);
      if (health.displayName) {
        state.displayName = health.displayName;
        syncArchiveHeader();
      }
      updateConnectionBadge(health.ready ? 'ready' : 'connecting', health.ready ? 'Online' : 'Verbinde…');
    })
    .then(() => {
      connectEventsWs();
    });

  await Promise.all([
    healthTask,
    refreshConversations(),
    refreshStarredMessages(),
    uiPrefs.syncFromServer(),
    dictation.refreshStatus(apiFetch),
    wordPredict.refreshLocalStatus(apiFetch),
  ]);
  renderShareTargetBanner();
  if (state.pendingShare) {
    state.showArchived = false;
    state.activeTab = 'chats';
    syncArchiveHeader();
    renderChatList();
    history.replaceState(makeListHistoryState(), '', getListUrl());
    navLastDepth = 0;
  } else {
    openInitialChatFromHash();
  }
  if (state.wordPredictEnabled) {
    wordPredict.seedFromConversations(state.conversations, apiFetch);
  }
}

// ---------- Voice Dictation Controller & Settings ----------
const dictationMeterBars = els.dictationMeter ? [...els.dictationMeter.querySelectorAll('.dictation-meter-bar')] : [];
const METER_WEIGHTS = [0.55, 0.85, 1.0, 0.8, 0.5];

function renderDictationMeter(level) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  for (let i = 0; i < dictationMeterBars.length; i++) {
    const h = Math.round(4 + clamped * 12 * METER_WEIGHTS[i]);
    dictationMeterBars[i].style.height = `${h}px`;
  }
}

function renderDictationUi(snap) {
  const { phase, error, status, preferredProvider, preferredLanguage, preferredCleanup } = snap;
  const isAvailable = Boolean(status?.enabled);
  const isActive = phase !== 'idle';

  if (els.dictateBtn) {
    els.dictateBtn.hidden = !isAvailable && !isActive;
    els.dictateBtn.dataset.phase = phase;
    els.dictateBtn.setAttribute('aria-pressed', phase === 'connecting' || phase === 'recording' ? 'true' : 'false');
    els.dictateBtn.setAttribute('aria-label', 'Diktieren');
    els.dictateBtn.title = 'Diktieren (Spracheingabe umschalten)';
    if (phase === 'draining' && document.activeElement === els.dictateBtn) {
      els.composerInput?.focus({ preventScroll: true });
    }
    els.dictateBtn.disabled = phase === 'draining';
  }

  if (els.dictationBar) {
    els.dictationBar.hidden = !isActive;
    els.dictationBar.dataset.phase = phase;
    if (els.dictationStatusText) {
      els.dictationStatusText.textContent =
        phase === 'connecting'
          ? 'Verbinde…'
          : phase === 'recording'
            ? 'Hört zu…'
            : phase === 'draining'
              ? 'Finalisiere…'
              : '';
    }
    if (phase !== 'recording') {
      renderDictationMeter(0);
    }
  }

  if (els.dictationError && els.dictationErrorText) {
    els.dictationErrorText.textContent = error || '';
    els.dictationError.hidden = !error;
  }

  if (els.dictationSettingsBadge) {
    const providers = Array.isArray(status?.providers) ? status.providers : [];
    const availableProviders = providers.filter((p) => p.available);
    if (availableProviders.length > 0) {
      const names = availableProviders.map((p) => p.label).join(', ');
      els.dictationSettingsBadge.textContent = `Bereit · ${names}`;
    } else if (providers.length > 0) {
      els.dictationSettingsBadge.textContent = `${providers[0].label} · API-Key fehlt`;
    } else {
      els.dictationSettingsBadge.textContent = 'Auf dem Server nicht konfiguriert';
    }
    if (els.dictationSubcontrols) {
      els.dictationSubcontrols.hidden = availableProviders.length === 0;
    }
  }

  const providers = Array.isArray(status?.providers) ? status.providers : [];
  const availableProviders = providers.filter((p) => p.available);
  const defaultProvObj =
    availableProviders.find((p) => p.id === status?.defaultProvider) || availableProviders[0] || null;
  const effectivePreferred =
    preferredProvider && preferredProvider !== 'auto' && availableProviders.some((p) => p.id === preferredProvider)
      ? preferredProvider
      : 'auto';

  if (els.dictationProviderRow && els.dictationProviderSelect) {
    if (availableProviders.length >= 1) {
      els.dictationProviderRow.hidden = false;
      els.dictationProviderSelect.replaceChildren();
      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = defaultProvObj ? `Standard (${defaultProvObj.label})` : 'Standard';
      els.dictationProviderSelect.appendChild(autoOpt);

      for (const p of availableProviders) {
        const opt = document.createElement('option');
        opt.value = p.id;
        const modeLabel = p.mode === 'realtime' ? 'Echtzeit' : 'Batch';
        opt.textContent = `${p.label} · ${modeLabel}`;
        els.dictationProviderSelect.appendChild(opt);
      }
      els.dictationProviderSelect.value = effectivePreferred;
    } else {
      els.dictationProviderRow.hidden = true;
    }
  }

  if (els.dictationProviderSegmented) {
    if (availableProviders.length > 1) {
      els.dictationProviderSegmented.hidden = false;
      els.dictationProviderSegmented.replaceChildren();
      const options = [{ id: 'auto', label: 'Standard' }, ...availableProviders.map((p) => ({ id: p.id, label: p.label }))];
      for (const opt of options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'seg-btn';
        btn.dataset.dictationProvider = opt.id;
        btn.setAttribute('role', 'radio');
        const active = effectivePreferred === opt.id;
        btn.setAttribute('aria-checked', active ? 'true' : 'false');
        btn.classList.toggle('active', active);
        btn.textContent = opt.label;
        els.dictationProviderSegmented.appendChild(btn);
      }
    } else {
      els.dictationProviderSegmented.hidden = true;
    }
  }

  renderDictationCatalog(status);
  settingsNav?.updateOverviewSubtitles();

  if (els.dictationLangSegmented) {
    for (const btn of els.dictationLangSegmented.querySelectorAll('.seg-btn')) {
      const active = btn.dataset.dictationLang === preferredLanguage;
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.classList.toggle('active', active);
    }
  }

  if (els.dictationCleanupSegmented) {
    for (const btn of els.dictationCleanupSegmented.querySelectorAll('.seg-btn')) {
      const active = btn.dataset.dictationCleanup === preferredCleanup;
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.classList.toggle('active', active);
    }
  }
}

const dictation = new DictationController({
  onPreview(chatId, value, caret) {
    state.draftsByChat.set(chatId, value);
    // Safety guard: never mutate another chat's composer.
    if (state.activeChatId !== chatId) return;
    els.composerInput.value = value;
    if (document.activeElement === els.composerInput) {
      els.composerInput.setSelectionRange(caret, caret);
    }
    updateSendButtonState();
  },
  onCommit(chatId, value, caret) {
    state.draftsByChat.set(chatId, value);
    if (state.activeChatId !== chatId) return;
    const wasFocused = document.activeElement === els.composerInput;
    els.composerInput.value = value;
    if (!isCoarsePointer() || wasFocused) {
      els.composerInput.focus();
      els.composerInput.setSelectionRange(caret, caret);
    }
    updateSendButtonState();
  },
  onCancel(chatId, baseSelection) {
    state.draftsByChat.set(chatId, baseSelection.value);
    if (state.activeChatId !== chatId) return;
    els.composerInput.value = baseSelection.value;
    updateSendButtonState();
  },
  onLevel(level) {
    renderDictationMeter(level);
  },
  onStateChange(snap) {
    if (snap?.active) {
      wordPredict.clear();
    }
    renderDictationUi(snap);
  },
});

function renderWordPredictChips(view) {
  const bar = els.composerPredictBar;
  const list = els.composerPredictChips;
  if (!bar || !list) return;
  const showChips = Boolean(view && Array.isArray(view.items) && view.items.length > 0 && (view.mode === 'reply' || isCoarsePointer()));
  if (!showChips) {
    bar.hidden = true;
    list.replaceChildren();
    return;
  }
  const desktop = !isCoarsePointer();
  const frag = document.createDocumentFragment();
  for (const item of view.items) {
    if (!item?.label) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    const isActive = desktop && view.mode === 'reply' && view.items.length > 1 && (item.choiceIndex ?? 0) === (view.activeIndex ?? 0);
    btn.className =
      view.mode === 'continue'
        ? 'composer-predict-chip is-continuation'
        : isActive
          ? 'composer-predict-chip is-active'
          : 'composer-predict-chip';
    btn.dataset.choiceIndex = String(item.choiceIndex ?? 0);
    const labelSpan = document.createElement('span');
    labelSpan.className = 'composer-predict-chip-label';
    setEmojifiedText(labelSpan, item.label);
    btn.appendChild(labelSpan);
    btn.addEventListener('pointerdown', (ev) => {
      // Keep focus in the composer so the touch keyboard never flickers or dismisses on tap.
      ev.preventDefault();
    });
    btn.addEventListener('click', () => {
      wordPredict.acceptChoice(item.choiceIndex ?? 0);
    });
    frag.appendChild(btn);
  }
  if (!frag.childNodes.length) {
    bar.hidden = true;
    list.replaceChildren();
    return;
  }
  list.replaceChildren(frag);
  bar.hidden = false;
}

els.composerPredictDismiss?.addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
});
els.composerPredictDismiss?.addEventListener('click', () => {
  wordPredict.dismiss();
});

const wordPredict = new WordPredictController({
  input: els.composerInput,
  ghostEl: els.composerWordGhost,
  ghostInnerEl: els.composerWordGhostInner,
  ghostPrefixEl: els.composerWordGhostPrefix,
  ghostSuffixEl: els.composerWordGhostSuffix,
  ghostBadgeEl: els.composerWordGhostBadge,
  scopeKey: window.location.origin,
  sensitivity: state.wordPredictSensitivity,
  replyBackend: state.wordPredictReplyBackend,
  getChatId: () => state.activeChatId,
  apiFetch,
  isTouchMode: () => isCoarsePointer(),
  isEligible: () =>
    Boolean(
      state.authenticated &&
      state.activeChatId &&
      state.wordPredictEnabled &&
      !els.composerInput?.disabled &&
      !dictation.active &&
      !state.emojiMenu.open &&
      !state.sending,
    ),
  ...(els.composerPredictBar && els.composerPredictChips
    ? {
        onSuggestionChange(view) {
          renderWordPredictChips(view);
        },
      }
    : {}),
  onAccepted() {
    if (state.activeChatId) {
      state.draftsByChat.set(state.activeChatId, els.composerInput.value);
    }
    updateSendButtonState();
    wordPredict.refresh();
  },
  onMetricsChange(metrics) {
    if (els.settingsDialog?.open) {
      renderWordPredictMetrics(metrics);
    }
  },
});

els.dictateBtn?.addEventListener('click', () => {
  if (!state.activeChatId) return;
  dictation.clearError();
  void dictation.toggle({
    chatId: state.activeChatId,
    value: els.composerInput.value,
    selectionStart: els.composerInput.selectionStart ?? els.composerInput.value.length,
    selectionEnd: els.composerInput.selectionEnd ?? els.composerInput.value.length,
  });
});

els.dictationCancelBtn?.addEventListener('click', () => {
  dictation.cancel();
});

els.dictationErrorClose?.addEventListener('click', () => {
  dictation.clearError();
});

let editingSttCatalogEntry = null;
let sttFormInvoker = null;

function openSttProviderForm(entry, invoker = null) {
  if (!els.dictationProviderForm || !entry) return;
  sttFormInvoker = invoker || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  editingSttCatalogEntry = entry;
  els.dictationProviderForm.hidden = false;
  if (els.sttFormTitle) els.sttFormTitle.textContent = entry.label;
  if (els.sttFormHint) {
    els.sttFormHint.textContent = entry.hasApiKey
      ? 'API-Key ist auf dem Server gespeichert (leer lassen zum Behalten)'
      : entry.requiresApiKey
        ? 'API-Key erforderlich'
        : 'Kein API-Key nötig für localhost';
  }
  if (els.sttFormApiKey) {
    els.sttFormApiKey.value = '';
    els.sttFormApiKey.placeholder = entry.hasApiKey
      ? 'Neuen API-Key eingeben (leer = bestehenden behalten)'
      : entry.requiresApiKey
        ? 'API-Key eingeben'
        : 'Optionaler API-Key';
  }
  if (els.sttFormModel) {
    els.sttFormModel.value = entry.model || entry.defaultModel || '';
  }
  if (els.sttFormBaseUrlGroup) {
    els.sttFormBaseUrlGroup.hidden = !entry.editableEndpoint;
  }
  if (els.sttFormBaseUrl) {
    els.sttFormBaseUrl.value = entry.baseUrl || entry.defaultBaseUrl || '';
  }
  if (els.sttFormRemove) {
    els.sttFormRemove.hidden = !entry.configured;
  }
  if (els.sttFormFeedback) {
    els.sttFormFeedback.hidden = true;
    els.sttFormFeedback.classList.remove('is-error');
    els.sttFormFeedback.textContent = '';
  }
  els.sttFormApiKey?.focus({ preventScroll: true });
}

function closeSttProviderForm() {
  const prevId = editingSttCatalogEntry?.id || null;
  editingSttCatalogEntry = null;
  if (els.dictationProviderForm) els.dictationProviderForm.hidden = true;
  if (els.sttFormApiKey) els.sttFormApiKey.value = '';
  const inv =
    (prevId && els.dictationCatalogList?.querySelector(`[data-stt-edit-id="${CSS.escape(prevId)}"]`)) ||
    sttFormInvoker;
  sttFormInvoker = null;
  if (inv instanceof HTMLElement && inv.isConnected) inv.focus({ preventScroll: true });
}

function renderDictationCatalog(status) {
  if (!els.dictationManageDetails || !els.dictationCatalogList) return;
  const catalog = Array.isArray(status?.catalog) ? status.catalog : [];
  if (!status?.manageable || catalog.length === 0) {
    els.dictationManageDetails.hidden = true;
    return;
  }
  els.dictationManageDetails.hidden = false;
  const frag = document.createDocumentFragment();
  for (const entry of catalog) {
    const row = document.createElement('div');
    row.className = 'stt-catalog-row';
    row.dataset.sttCatalogId = entry.id;

    const meta = document.createElement('div');
    meta.className = 'stt-catalog-meta';
    const name = document.createElement('span');
    name.className = 'stt-catalog-name';
    name.textContent = entry.label;
    const sub = document.createElement('span');
    sub.className = 'stt-catalog-sub';
    sub.textContent = `${entry.mode === 'realtime' ? 'Echtzeit' : 'Batch'} · ${entry.model || entry.defaultModel}`;
    meta.append(name, sub);

    const right = document.createElement('div');
    right.className = 'stt-catalog-right';
    const pill = document.createElement('span');
    pill.className = `stt-pill${entry.configured ? ' is-ready' : ''}`;
    pill.textContent = entry.configured ? 'Bereit' : 'Inaktiv';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stt-catalog-btn';
    btn.dataset.sttEditId = entry.id;
    btn.textContent = 'Konfigurieren…';
    btn.addEventListener('click', () => openSttProviderForm(entry, btn));

    right.append(pill, btn);
    row.append(meta, right);
    frag.appendChild(row);
  }
  els.dictationCatalogList.replaceChildren(frag);
}

els.sttFormCancel?.addEventListener('click', () => {
  closeSttProviderForm();
});

els.dictationProviderForm?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!editingSttCatalogEntry) return;
  const entry = editingSttCatalogEntry;
  const payload = {
    model: els.sttFormModel?.value?.trim() || undefined,
    ...(entry.editableEndpoint && els.sttFormBaseUrl?.value?.trim()
      ? { baseUrl: els.sttFormBaseUrl.value.trim() }
      : {}),
    ...(els.sttFormApiKey?.value?.trim() ? { apiKey: els.sttFormApiKey.value.trim() } : {}),
  };
  if (els.sttFormSave) els.sttFormSave.disabled = true;
  if (els.sttFormFeedback) {
    els.sttFormFeedback.hidden = true;
    els.sttFormFeedback.classList.remove('is-error');
  }
  try {
    const res = await apiFetch(`/v1/dictation/providers/${encodeURIComponent(entry.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (els.sttFormFeedback) {
        els.sttFormFeedback.textContent = data?.error?.message || `Fehler (${res.status})`;
        els.sttFormFeedback.classList.add('is-error');
        els.sttFormFeedback.hidden = false;
      }
      return;
    }
    if (els.sttFormApiKey) els.sttFormApiKey.value = '';
    await dictation.refreshStatus(apiFetch);
    closeSttProviderForm();
    messageActions.showToast(`${entry.label} gespeichert`);
  } catch {
    if (els.sttFormFeedback) {
      els.sttFormFeedback.textContent = 'Server nicht erreichbar';
      els.sttFormFeedback.classList.add('is-error');
      els.sttFormFeedback.hidden = false;
    }
  } finally {
    if (els.sttFormSave) els.sttFormSave.disabled = false;
  }
});

els.sttFormRemove?.addEventListener('click', () => {
  if (!editingSttCatalogEntry) return;
  const entry = editingSttCatalogEntry;
  chatActions.openConfirm({
    title: 'Anbieter entfernen',
    desc: `Gespeicherten API-Schlüssel und Konfiguration für ${entry.label} vom Server löschen?`,
    okLabel: 'Anbieter entfernen',
    onConfirm: async () => {
      if (els.sttFormRemove) els.sttFormRemove.disabled = true;
      try {
        const res = await apiFetch(`/v1/dictation/providers/${encodeURIComponent(entry.id)}`, {
          method: 'DELETE',
        });
        if (!res.ok) {
          return { error: `${entry.label} konnte nicht entfernt werden (${res.status}).` };
        }
        await dictation.refreshStatus(apiFetch);
        closeSttProviderForm();
        messageActions.showToast(`${entry.label} entfernt`);
      } finally {
        if (els.sttFormRemove) els.sttFormRemove.disabled = false;
      }
    },
  });
});

els.dictationProviderSelect?.addEventListener('change', () => {
  const id = els.dictationProviderSelect.value;
  if (id) {
    dictation.setPreferredProvider(id);
    void uiPrefs.patchUserPrefs({ dictationProvider: id });
  }
});

els.dictationProviderSegmented?.addEventListener('click', (ev) => {
  const btn = ev.target.closest?.('.seg-btn');
  const id = btn?.dataset?.dictationProvider;
  if (id) {
    dictation.setPreferredProvider(id);
    void uiPrefs.patchUserPrefs({ dictationProvider: id });
  }
});

els.dictationLangSegmented?.addEventListener('click', (ev) => {
  const btn = ev.target.closest?.('.seg-btn');
  const lang = btn?.dataset?.dictationLang;
  if (lang) {
    dictation.setPreferredLanguage(lang);
    void uiPrefs.patchUserPrefs({ dictationLanguage: lang });
  }
});

els.dictationCleanupSegmented?.addEventListener('click', (ev) => {
  const btn = ev.target.closest?.('.seg-btn');
  const mode = btn?.dataset?.dictationCleanup;
  if (mode) {
    dictation.setPreferredCleanup(mode);
    void uiPrefs.patchUserPrefs({ dictationCleanup: mode });
  }
});

// External links in Windows Desktop App (WebView2):
// Under Cross-Origin-Opener-Policy: same-origin + rel="noopener", target="_blank" can drop
// the URL in WebView2's NewWindowRequested hook. Routing ordinary left-clicks on external links
// through top-level navigation hits Tauri's on_navigation handler, which opens the system default
// browser and cancels WebView navigation so the chat stays open.
if (isDesktopAppHost()) {
  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) {
      return;
    }
    const targetEl = ev.target instanceof Element ? ev.target : ev.target?.parentElement;
    const anchor = targetEl?.closest?.('a[href]');
    if (!anchor || anchor.hasAttribute('download')) return;
    let url;
    try {
      url = new URL(anchor.href, window.location.href);
    } catch {
      return;
    }
    const isExternalScheme = url.protocol === 'mailto:';
    const isExternalHttp =
      (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== window.location.origin;
    if (!isExternalScheme && !isExternalHttp) return;
    ev.preventDefault();
    window.location.assign(url.href);
  });
}

function stepChatListSelection(delta) {
  const rows = [...els.chatList.querySelectorAll('.chat-row[data-chat-id]')];
  if (rows.length === 0) return;
  const currentIdx = rows.findIndex((row) => row.dataset.chatId === state.activeChatId);
  const nextIdx = currentIdx < 0 ? (delta > 0 ? 0 : rows.length - 1) : (currentIdx + delta + rows.length) % rows.length;
  const nextRow = rows[nextIdx];
  if (nextRow?.dataset.chatId) {
    void openConversation(nextRow.dataset.chatId);
  }
}

// Global keyboard standards:
// - Ctrl/Cmd+K: open & focus chat search
// - Alt+ArrowUp/Down: switch previous/next chat
// - Escape: deterministic inner-to-outer dismiss cascade (never steals from open dialogs/popovers)
document.addEventListener('keydown', (ev) => {
  if (ev.defaultPrevented || els.appView.hidden) return;
  if (document.querySelector('dialog[open], [popover]:popover-open')) return;

  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    els.searchBox.hidden = false;
    els.searchInput.focus();
    els.searchInput.select();
    return;
  }

  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
    ev.preventDefault();
    stepChatListSelection(ev.key === 'ArrowDown' ? 1 : -1);
    return;
  }

  if (ev.key !== 'Escape') return;

  if (dictation.active) {
    ev.preventDefault();
    dictation.cancel();
    return;
  }
  if (voiceRecorder.isRecording()) {
    ev.preventDefault();
    voiceRecorder.cancel();
    return;
  }
  if (mentionAutocomplete.isOpen()) {
    ev.preventDefault();
    mentionAutocomplete.close();
    return;
  }
  if (state.emojiMenu.open) {
    ev.preventDefault();
    closeEmojiMenu();
    return;
  }
  if (wordPredict.activeGhost) {
    ev.preventDefault();
    wordPredict.dismiss();
    return;
  }
  if (messageActions.getComposerMode() !== 'idle') {
    ev.preventDefault();
    messageActions.cancelComposerAction({ restoreDraft: true });
    return;
  }
  if (state.pendingAttachment || state.pendingAttachments.length > 0) {
    ev.preventDefault();
    clearPendingAttachment();
    return;
  }
  if (state.pendingLinkPreview) {
    ev.preventDefault();
    clearPendingLinkPreview({ rememberDismissed: true });
    return;
  }
  if (!els.searchBox.hidden && (els.searchInput.value || els.searchBox.dataset.alwaysVisible !== 'true')) {
    ev.preventDefault();
    els.searchInput.value = '';
    state.searchQuery = '';
    if (els.searchBox.dataset.alwaysVisible !== 'true') {
      els.searchBox.hidden = true;
    }
    fullTextSearch.clear();
    renderChatList();
    els.searchInput.blur();
    return;
  }
  if (state.showArchived) {
    ev.preventDefault();
    setArchiveView(false, { focusTarget: true });
    return;
  }
  if (state.activeChatId) {
    ev.preventDefault();
    closeConversation();
    return;
  }
  if (state.activeTab === 'contacts') {
    ev.preventDefault();
    els.tabChats.click();
  }
});

// ---------- Event Listeners ----------
let loginSubmitting = false;

els.loginForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (loginSubmitting) return;
  els.loginError.hidden = true;
  const token = els.tokenInput.value.trim();
  if (!token) return;

  loginSubmitting = true;
  els.loginSubmit?.setAttribute('aria-disabled', 'true');
  try {
    const result = await submitLoginToken(token);
    if (result.kind !== 'authenticated') {
      els.loginError.textContent = result.message;
      els.loginError.hidden = false;
      return;
    }
    els.tokenInput.value = '';
    await enterApp(result.displayName);
  } finally {
    loginSubmitting = false;
    els.loginSubmit?.removeAttribute('aria-disabled');
  }
});

els.bootRetryBtn?.addEventListener('click', () => {
  sessionBoot.retryNow({ resetBackoff: true, abortInFlight: true });
});

els.bootLoginBtn?.addEventListener('click', () => {
  sessionBoot.escapeToLogin();
});

els.logoutBtn.addEventListener('click', () => {
  const performLogout = async () => {
    if (els.settingsDialog?.open) {
      els.settingsDialog.close();
    }
    navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_CACHE' });
    wordPredict.wipe();
    revokeInlineMediaBlobs();
    messageHistory.wipe();
    localOutbox.clearAll();
    clearAllDrafts();
    workspaceMemory.clearAll();
    await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
    showLogin();
  };
  if (document.getElementById('chat-confirm-dialog')) {
    chatActions.openConfirm({
      title: 'Abmelden',
      desc: 'Aktuelle Sitzung beenden und lokale Zwischenspeicher (inkl. ungesendeter Entwürfe) auf diesem Gerät leeren?',
      okLabel: 'Abmelden',
      onConfirm: performLogout,
    });
  } else {
    void performLogout();
  }
});

function setSidebarTab(tab, { focus = false } = {}) {
  const isContacts = tab === 'contacts';
  state.activeTab = isContacts ? 'contacts' : 'chats';
  workspaceMemory.setActiveTab(state.activeTab);
  els.tabChats.classList.toggle('active', !isContacts);
  els.tabChats.setAttribute('aria-selected', String(!isContacts));
  els.tabChats.tabIndex = isContacts ? -1 : 0;
  els.tabContacts.classList.toggle('active', isContacts);
  els.tabContacts.setAttribute('aria-selected', String(isContacts));
  els.tabContacts.tabIndex = isContacts ? 0 : -1;
  renderChatList();
  if (focus) {
    (isContacts ? els.tabContacts : els.tabChats).focus({ preventScroll: true });
  }
}

els.tabChats.tabIndex = state.activeTab === 'chats' ? 0 : -1;
els.tabContacts.tabIndex = state.activeTab === 'contacts' ? 0 : -1;
els.tabChats.classList.toggle('active', state.activeTab === 'chats');
els.tabChats.setAttribute('aria-selected', String(state.activeTab === 'chats'));
els.tabContacts.classList.toggle('active', state.activeTab === 'contacts');
els.tabContacts.setAttribute('aria-selected', String(state.activeTab === 'contacts'));

els.tabChats.addEventListener('click', () => setSidebarTab('chats'));
els.tabContacts.addEventListener('click', () => setSidebarTab('contacts'));

els.sidebarTabBar?.addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft' || ev.key === 'Home' || ev.key === 'End') {
    ev.preventDefault();
    if (ev.key === 'Home') setSidebarTab('chats', { focus: true });
    else if (ev.key === 'End') setSidebarTab('contacts', { focus: true });
    else setSidebarTab(state.activeTab === 'chats' ? 'contacts' : 'chats', { focus: true });
  }
});

els.archiveFooterBtn?.addEventListener('click', () => {
  setArchiveView(true, { focusTarget: true });
});

els.archiveBackBtn?.addEventListener('click', () => {
  setArchiveView(false, { focusTarget: true });
});

els.starredBtn?.addEventListener('click', async () => {
  if (!els.starredDialog) return;
  if (els.starredSearch) els.starredSearch.value = '';
  renderStarredDialogList();
  if (!els.starredDialog.open) {
    els.starredDialog.showModal();
  }
  await refreshStarredMessages();
});

els.starredClose?.addEventListener('click', () => {
  els.starredDialog?.close();
});

els.starredSearch?.addEventListener('input', () => {
  renderStarredDialogList();
});

els.searchToggle?.addEventListener('click', () => {
  const willShow = els.searchBox.hidden;
  els.searchBox.hidden = !willShow;
  if (willShow) {
    els.searchInput.focus();
    els.searchInput.select();
  } else {
    els.searchInput.value = '';
    state.searchQuery = '';
    const restored = workspaceMemory.setSearchOverlay(false);
    fullTextSearch.clear();
    renderChatList();
    const scroller = els.chatListScroll || els.chatList;
    if (restored && scroller) scroller.scrollTop = restored.scrollTop;
  }
});

let searchRenderRaf = 0;
els.searchInput.addEventListener('input', () => {
  const nextQ = els.searchInput.value;
  const restored = workspaceMemory.setSearchOverlay(nextQ.trim().length > 0);
  state.searchQuery = nextQ;
  fullTextSearch.schedule(state.searchQuery);
  if (searchRenderRaf) return;
  searchRenderRaf = requestAnimationFrame(() => {
    searchRenderRaf = 0;
    renderChatList();
    if (restored) {
      const scroller = els.chatListScroll || els.chatList;
      if (scroller) scroller.scrollTop = restored.scrollTop;
    }
  });
});

els.searchInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    els.searchInput.value = '';
    state.searchQuery = '';
    const restored = workspaceMemory.setSearchOverlay(false);
    if (els.searchBox.dataset.alwaysVisible !== 'true') {
      els.searchBox.hidden = true;
    }
    fullTextSearch.clear();
    renderChatList();
    const scroller = els.chatListScroll || els.chatList;
    if (restored && scroller) scroller.scrollTop = restored.scrollTop;
    if (els.searchToggle && !els.searchToggle.hidden) {
      els.searchToggle.focus({ preventScroll: true });
    } else {
      const activeRow = els.chatList.querySelector('.chat-row-main[tabindex="0"]') || els.chatList.querySelector('.chat-row-main');
      if (activeRow instanceof HTMLElement) activeRow.focus({ preventScroll: true });
    }
  }
});

els.backBtn.addEventListener('click', () => closeConversation());

els.messagesScroll.addEventListener(
  'scroll',
  () => {
    scheduleScrollCheck();
    if (state.activeChatId) {
      workspaceMemory.captureChatScroll(state.activeChatId);
    }
  },
  { passive: true },
);

// Ensure mutually exclusive inline playback: starting any audio/video pauses other active players
els.messagesScroll.addEventListener(
  'play',
  (ev) => {
    const active = ev.target;
    if (!(active instanceof HTMLMediaElement)) return;
    for (const media of els.messagesScroll.querySelectorAll('audio, video')) {
      if (media !== active && !media.paused) {
        media.pause();
      }
    }
  },
  { capture: true },
);

els.scrollBottomBtn.addEventListener('click', () => scrollToBottom({ trim: true }));

els.composerInput.addEventListener('input', (ev) => {
  if (state.activeChatId && !messageActions.isEditing()) {
    setDraft(state.activeChatId, els.composerInput.value);
  }
  updateSendButtonState();
  const val = els.composerInput.value;
  if (!val.trim()) {
    state.dismissedLinkPreviewUrl = null;
    state.lastPastedLinkPreview = null;
  }
  if (state.lastPastedLinkPreview && !val.includes(state.lastPastedLinkPreview.url)) {
    state.lastPastedLinkPreview = null;
  }
  if (state.pendingLinkPreview && !val.includes(state.pendingLinkPreview.url)) {
    clearPendingLinkPreview();
  }
  if (
    ev.inputType === 'insertFromPaste' &&
    state.linkPreviewEnabled &&
    !state.pendingLinkPreview
  ) {
    const pastedUrl = extractFirstHttpUrl(val);
    if (pastedUrl) {
      state.lastPastedLinkPreview = { chatId: state.activeChatId, url: pastedUrl };
      void requestLinkPreview(pastedUrl);
    }
  }
  if (!ev.isComposing) {
    handleComposerEmojiInput();
    void mentionAutocomplete.handleInput();
    typingCtrl.notifyInput(val.trim().length > 0);
    wordPredict.refresh();
  }
});

els.composerInput.addEventListener('keyup', (ev) => {
  if (ev.key.startsWith('Arrow') || ev.key === 'Home' || ev.key === 'End') {
    wordPredict.refresh();
  }
});

els.composerInput.addEventListener('mouseup', () => {
  wordPredict.refresh();
});

els.composerInput.addEventListener('select', () => {
  wordPredict.refresh();
});

els.composerInput.addEventListener('focus', () => {
  if (els.composerInput.value.length === 0 && !wordPredict.activeGhost) {
    wordPredict.triggerReplyPrediction();
  } else {
    wordPredict.refresh();
  }
});

els.composerInput.addEventListener('blur', () => {
  closeEmojiMenu();
  mentionAutocomplete.close();
  wordPredict.clear();
});

// IME-safe Enter-to-submit + Emoji menu + Esc cancels attachment
els.composerInput.addEventListener('keydown', (ev) => {
  if (mentionAutocomplete.isOpen() && mentionAutocomplete.handleKeydown(ev)) {
    return;
  }
  if (ev.key === 'Escape' && voiceRecorder.isRecording()) {
    ev.preventDefault();
    voiceRecorder.cancel();
    return;
  }
  if (state.emojiMenu.open) {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      state.emojiMenu.selectedIndex = (state.emojiMenu.selectedIndex + 1) % state.emojiMenu.matches.length;
      renderEmojiMenu();
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      state.emojiMenu.selectedIndex =
        (state.emojiMenu.selectedIndex - 1 + state.emojiMenu.matches.length) % state.emojiMenu.matches.length;
      renderEmojiMenu();
      return;
    }
    if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.shiftKey)) {
      ev.preventDefault();
      if (ev.isComposing || ev.keyCode === 229) {
        return;
      }
      applyEmojiSelection(state.emojiMenu.selectedIndex);
      return;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeEmojiMenu();
      return;
    }
  }
  if (wordPredict.activeGhost && !ev.isComposing && ev.keyCode !== 229) {
    const noMods = !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
    const wordMod = (ev.ctrlKey || ev.altKey) && !ev.shiftKey && !ev.metaKey;
    const caretAtEnd =
      els.composerInput.selectionStart === els.composerInput.value.length &&
      els.composerInput.selectionEnd === els.composerInput.value.length;
    if (noMods && wordPredict.hasMultipleReplyChoices && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
      if (wordPredict.cycleReplyChoice(ev.key === 'ArrowDown' ? 1 : -1)) {
        ev.preventDefault();
        return;
      }
    }
    if (wordMod && ev.key === 'ArrowRight' && caretAtEnd) {
      if (wordPredict.accept({ wordOnly: true })) {
        ev.preventDefault();
        return;
      }
    }
    if (noMods && (ev.key === 'Tab' || (ev.key === 'ArrowRight' && caretAtEnd))) {
      if (wordPredict.accept()) {
        ev.preventDefault();
        return;
      }
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      wordPredict.dismiss();
      return;
    }
  }
  if (ev.key === 'Escape' && messageActions.getComposerMode() !== 'idle') {
    ev.preventDefault();
    messageActions.cancelComposerAction({ restoreDraft: true });
    return;
  }
  if (ev.key === 'Escape' && state.pendingAttachment) {
    ev.preventDefault();
    clearPendingAttachment();
    return;
  }
  if (ev.key === 'Escape' && state.pendingLinkPreview) {
    ev.preventDefault();
    clearPendingLinkPreview({ rememberDismissed: true });
    return;
  }
  if (ev.key === 'Enter' && !ev.shiftKey) {
    // On Android / touch keyboards, Enter inserts a newline and the Send button submits.
    if (isCoarsePointer()) {
      return;
    }
    ev.preventDefault();
    if (ev.isComposing || ev.keyCode === 229) {
      return;
    }
    els.composerForm.requestSubmit();
  }
});

// Clipboard paste of screenshots/images/files (works anywhere in an open chat!)
document.addEventListener('paste', (ev) => {
  if (!state.authenticated || !state.activeChatId) return;
  const dt = ev.clipboardData;
  if (!dt) return;
  let pastedFile = null;
  if (dt.items && dt.items.length > 0) {
    for (const item of dt.items) {
      if (item.kind === 'file') {
        pastedFile = item.getAsFile();
        if (pastedFile) break;
      }
    }
  }
  if (!pastedFile && dt.files && dt.files.length > 0) {
    pastedFile = dt.files[0];
  }
  if (pastedFile) {
    ev.preventDefault();
    void stageFileAttachment(pastedFile);
    return;
  }
  if (ev.target === els.composerInput) {
    const pastedText = dt.getData('text/plain') || '';
    let effectivePastedText = pastedText;
    let cleanedInsertedSynchronously = false;
    if (state.cleanLinksOnPaste && pastedText) {
      const cleaned = cleanLinksInText(pastedText);
      if (cleaned.changed) {
        ev.preventDefault();
        const input = els.composerInput;
        const insertedStart = input.selectionStart ?? input.value.length;
        const insertedText = cleaned.text;
        const originalText = pastedText;
        const targetChatId = state.activeChatId;
        insertComposerText(input, insertedText);
        cleanedInsertedSynchronously = true;
        effectivePastedText = insertedText;
        const toastLabel =
          cleaned.cleanedCount === 1
            ? 'Tracking-Parameter aus Link entfernt'
            : `Tracking-Parameter aus ${cleaned.cleanedCount} Links entfernt`;
        messageActions.showToast(toastLabel, {
          actionLabel: 'Original',
          durationMs: 4500,
          onAction: () => {
            if (state.activeChatId !== targetChatId) return;
            const cur = input.value;
            let replaceStart = -1;
            if (cur.slice(insertedStart, insertedStart + insertedText.length) === insertedText) {
              replaceStart = insertedStart;
            } else {
              replaceStart = cur.indexOf(insertedText);
            }
            if (replaceStart !== -1) {
              input.focus();
              input.setSelectionRange(replaceStart, replaceStart + insertedText.length);
              insertComposerText(input, originalText);
            }
          },
        });
      }
    }
    if (state.linkPreviewEnabled) {
      const pastedUrl = extractFirstHttpUrl(effectivePastedText);
      if (pastedUrl) {
        if (!isLinkPreviewUrlDismissed(pastedUrl)) {
          state.dismissedLinkPreviewUrl = null;
        }
        state.lastPastedLinkPreview = { chatId: state.activeChatId, url: pastedUrl };
        if (cleanedInsertedSynchronously) {
          void requestLinkPreview(pastedUrl);
        } else {
          queueMicrotask(() => {
            void requestLinkPreview(pastedUrl);
          });
        }
      }
    }
  }
});

// Paperclip file picker + clear button + poll + emoji picker + link preview actions
els.attachBtn.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  if (els.fileInput.files && els.fileInput.files.length > 0) {
    void stageFileAttachment(Array.from(els.fileInput.files));
  }
});
els.attachmentSendAsFile?.addEventListener('change', () => {
  state.sendAttachmentAsFile = Boolean(els.attachmentSendAsFile.checked);
});
els.pollBtn?.addEventListener('click', () => pollCreator.open());
els.emojiPickerBtn?.addEventListener('click', () => {
  const rect = els.emojiPickerBtn.getBoundingClientRect();
  messageActions.openEmojiPicker({
    sourceEl: els.emojiPickerBtn,
    anchorRect: rect,
    onSelectEmoji: (em) => {
      const start = els.composerInput.selectionStart ?? els.composerInput.value.length;
      const end = els.composerInput.selectionEnd ?? start;
      replaceComposerRange(start, end, em);
    },
  });
});
els.attachmentClear.addEventListener('click', clearPendingAttachment);
els.linkPreviewClear?.addEventListener('click', () => {
  clearPendingLinkPreview({ rememberDismissed: true });
  els.composerInput.focus();
});
els.linkPreviewInsert?.addEventListener('click', insertPendingLinkPreviewIntoComposer);

// Drag & Drop images/files onto chat pane
let dragDepth = 0;
function hasDraggedFiles(ev) {
  const dt = ev.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes('Files')) return true;
  if (dt.items && Array.from(dt.items).some((item) => item.kind === 'file')) return true;
  return Boolean(dt.files && dt.files.length > 0);
}
function extractDroppedFiles(dt) {
  if (!dt) return [];
  if (dt.files && dt.files.length > 0) {
    return Array.from(dt.files);
  }
  const out = [];
  if (dt.items && dt.items.length > 0) {
    for (const item of dt.items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) out.push(file);
      }
    }
  }
  return out;
}
function canAcceptFileDrop() {
  if (!state.authenticated || !state.activeChatId) return false;
  const activeConv = state.conversations.find((c) => c.chatId === state.activeChatId);
  return !isConversationReadOnly(activeConv);
}
function resetDropOverlay() {
  dragDepth = 0;
  els.dropOverlay.hidden = true;
}

els.chatPane.addEventListener('dragenter', (ev) => {
  if (!canAcceptFileDrop() || !hasDraggedFiles(ev)) return;
  ev.preventDefault();
  dragDepth++;
  els.dropOverlay.hidden = false;
});
els.chatPane.addEventListener('dragover', (ev) => {
  if (!canAcceptFileDrop() || !hasDraggedFiles(ev)) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
});
els.chatPane.addEventListener('dragleave', (ev) => {
  if (ev.relatedTarget === null || !els.chatPane.contains(ev.relatedTarget)) {
    resetDropOverlay();
    return;
  }
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    els.dropOverlay.hidden = true;
  }
});
els.chatPane.addEventListener('drop', (ev) => {
  if (!hasDraggedFiles(ev)) return;
  ev.preventDefault();
  resetDropOverlay();
  if (!canAcceptFileDrop()) return;
  const files = extractDroppedFiles(ev.dataTransfer);
  if (files.length > 0) {
    void stageFileAttachment(files);
  }
});
// Prevent browser/WebView navigation to file:// when a file is dropped outside #chat-pane or with no chat open.
window.addEventListener('dragover', (ev) => {
  if (!hasDraggedFiles(ev)) return;
  if (!ev.defaultPrevented) {
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none';
  }
});
window.addEventListener('drop', (ev) => {
  if (!hasDraggedFiles(ev)) return;
  if (!ev.defaultPrevented) {
    ev.preventDefault();
  }
  resetDropOverlay();
});
window.addEventListener('dragend', resetDropOverlay);
window.addEventListener('blur', resetDropOverlay);

els.composerForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  void sendCurrentMessage();
});

// Accessible copy buttons via Invoker Commands + fallback
const copyButtonTimers = new WeakMap();
let lastCopyAnnouncement = '';

function reportCopyFeedback(button, ok) {
  const tip = button.nextElementSibling;
  clearTimeout(copyButtonTimers.get(button));
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let message = ok ? 'Kopiert' : 'Kopieren fehlgeschlagen';
  if (message === lastCopyAnnouncement) message += '\u00A0';
  lastCopyAnnouncement = message;
  if (tip) tip.textContent = '';
  void button.offsetWidth;
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => {
    if (tip) tip.textContent = message;
  });
  copyButtonTimers.set(
    button,
    setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      if (tip) tip.textContent = '';
    }, 2000),
  );
}

async function copyTargetText(button, target) {
  const raw = target.dataset.copyValue ?? (target.matches('input, textarea') ? target.value : target.textContent ?? '');
  const text = raw.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopyFeedback(button, true);
  } catch {
    reportCopyFeedback(button, false);
  }
}

if ('CommandEvent' in window) {
  document.addEventListener(
    'command',
    (event) => {
      if (typeof event.command === 'string' && event.command.startsWith('--copy')) {
        void copyTargetText(event.source, event.target);
      }
    },
    true,
  );
} else {
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('button[command^="--copy"]');
    if (!button) return;
    const targetId = button.getAttribute('commandfor');
    const target = targetId ? document.getElementById(targetId) : null;
    if (target) void copyTargetText(button, target);
  });
}

// ---------- Contact & Group Info Dialog ----------
const FMT_FULL_DATETIME = new Intl.DateTimeFormat('de-DE', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function formatFullDateTime(iso) {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return FMT_FULL_DATETIME.format(new Date(ms));
}

function formatPublicKeyFingerprint(hex) {
  const clean = String(hex ?? '').replace(/\s+/g, '').toLowerCase();
  if (!clean) return '';
  return clean.match(/.{1,4}/g)?.join(' ') ?? clean;
}

function formatPublicKeyPreview(hex) {
  const groups = formatPublicKeyFingerprint(hex).split(' ').filter(Boolean);
  if (groups.length <= 3) return groups.join(' ');
  return `${groups[0]} ${groups[1]} … ${groups[groups.length - 1]}`;
}

function deriveContactNameDraft(details) {
  const hasExplicitParts =
    (typeof details?.firstName === 'string' && details.firstName.length > 0) ||
    (typeof details?.lastName === 'string' && details.lastName.length > 0);
  if (hasExplicitParts) {
    return {
      firstName: typeof details.firstName === 'string' ? details.firstName : '',
      lastName: typeof details.lastName === 'string' ? details.lastName : '',
    };
  }
  const display = typeof details?.displayName === 'string' ? details.displayName.trim() : '';
  const nick = typeof details?.nickname === 'string' ? details.nickname.trim() : '';
  const id = typeof details?.identity === 'string' ? details.identity.trim() : '';
  if (!display || display === nick || display === id || display === details?.chatId) {
    return { firstName: '', lastName: '' };
  }
  return { firstName: display, lastName: '' };
}

function makeEditPencilIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M12 20h9');
  const p2 = document.createElementNS(SVG_NS, 'path');
  p2.setAttribute('d', 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z');
  svg.append(p, p2);
  return svg;
}

function formatNotificationPolicy(policy) {
  if (!policy || !policy.type || policy.type === 'default') return 'Standard';
  if (policy.type === 'never') return policy.expiresAt ? `Stumm bis ${formatFullDateTime(policy.expiresAt)}` : 'Stumm';
  if (policy.type === 'mentioned') return 'Nur Erwähnungen';
  return policy.type;
}

function formatPolicyToggle(val) {
  if (!val || val === 'default') return 'Standard';
  if (val === 'send') return 'Senden';
  if (val === 'do-not-send') return 'Nicht senden';
  return String(val);
}

function createCopyControl(targetId, ariaLabel) {
  const wrap = document.createElement('span');
  wrap.className = 'info-copy-wrap';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'info-copy-btn';
  btn.setAttribute('command', '--copy');
  btn.setAttribute('commandfor', targetId);
  btn.setAttribute('aria-label', ariaLabel);
  btn.title = ariaLabel;

  const copyIcon = document.createElementNS(SVG_NS, 'svg');
  copyIcon.setAttribute('class', 'copy-icon-copy');
  copyIcon.setAttribute('viewBox', '0 0 24 24');
  copyIcon.setAttribute('width', '14');
  copyIcon.setAttribute('height', '14');
  copyIcon.setAttribute('fill', 'none');
  copyIcon.setAttribute('stroke', 'currentColor');
  copyIcon.setAttribute('stroke-width', '2');
  copyIcon.setAttribute('stroke-linecap', 'round');
  copyIcon.setAttribute('stroke-linejoin', 'round');
  copyIcon.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('x', '9');
  rect.setAttribute('y', '9');
  rect.setAttribute('width', '13');
  rect.setAttribute('height', '13');
  rect.setAttribute('rx', '2');
  const path1 = document.createElementNS(SVG_NS, 'path');
  path1.setAttribute('d', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1');
  copyIcon.append(rect, path1);

  const checkIcon = document.createElementNS(SVG_NS, 'svg');
  checkIcon.setAttribute('class', 'copy-icon-check');
  checkIcon.setAttribute('viewBox', '0 0 24 24');
  checkIcon.setAttribute('width', '14');
  checkIcon.setAttribute('height', '14');
  checkIcon.setAttribute('fill', 'none');
  checkIcon.setAttribute('stroke', 'currentColor');
  checkIcon.setAttribute('stroke-width', '2.4');
  checkIcon.setAttribute('stroke-linecap', 'round');
  checkIcon.setAttribute('stroke-linejoin', 'round');
  checkIcon.setAttribute('aria-hidden', 'true');
  const poly = document.createElementNS(SVG_NS, 'polyline');
  poly.setAttribute('points', '20 6 9 17 4 12');
  checkIcon.append(poly);

  btn.append(copyIcon, checkIcon);

  const tip = document.createElement('span');
  tip.className = 'info-copy-tip';
  tip.setAttribute('role', 'status');

  wrap.append(btn, tip);
  return wrap;
}

function makeInfoBadge(text, variant = '') {
  const span = document.createElement('span');
  span.className = 'info-badge' + (variant ? ` info-badge-${variant}` : '');
  span.textContent = text;
  return span;
}

function makeInfoRow(label, valueNodeOrText) {
  const row = document.createElement('div');
  row.className = 'info-row';
  const lbl = document.createElement('span');
  lbl.className = 'info-row-label';
  lbl.textContent = label;
  const val = document.createElement('span');
  val.className = 'info-row-value';
  if (typeof valueNodeOrText === 'string') {
    val.textContent = valueNodeOrText;
  } else if (valueNodeOrText instanceof Node) {
    val.appendChild(valueNodeOrText);
  }
  row.append(lbl, val);
  return row;
}

function makeInfoSection(title, contentNode) {
  const section = document.createElement('section');
  section.className = 'info-section';
  const h3 = document.createElement('h3');
  h3.className = 'info-section-title';
  h3.textContent = title;
  section.append(h3, contentNode);
  return section;
}

function renderChatInfoDialogBody(details, { loading = false, error = null } = {}) {
  if (!els.chatInfoBody || !els.chatInfoTitle) return;
  const isGroup = details?.type === 'group';
  const canEdit = Boolean(details?.chatId && (!isGroup || !details?.isLeft));
  if (!canEdit && state.chatInfoEditing) {
    state.chatInfoEditing = false;
  }
  els.chatInfoTitle.textContent = isGroup ? 'Gruppeninfo' : 'Kontaktinfo';

  const frag = document.createDocumentFragment();

  // Hero block (single place for name, inline edit trigger, and public nickname)
  const hero = document.createElement('div');
  hero.className = 'info-hero';
  const avatar = document.createElement('div');
  avatar.className = 'avatar avatar-lg';
  setAvatarElement(avatar, details, false);
  const heroMeta = document.createElement('div');
  heroMeta.className = 'info-hero-meta';

  const titleRow = document.createElement('div');
  titleRow.className = 'info-hero-title-row';
  const heroName = document.createElement('h3');
  heroName.className = 'info-hero-name';
  setEmojifiedText(heroName, details?.displayName || details?.chatId || '');
  titleRow.appendChild(heroName);

  if (canEdit && !state.chatInfoEditing) {
    const editBtn = document.createElement('button');
    editBtn.id = 'chat-info-edit-btn';
    editBtn.type = 'button';
    editBtn.className = 'info-edit-toggle-btn';
    editBtn.setAttribute('aria-expanded', 'false');
    editBtn.setAttribute('aria-controls', 'chat-info-edit-form');
    editBtn.append(makeEditPencilIcon(), document.createTextNode('Bearbeiten'));
    editBtn.addEventListener('click', () => {
      state.chatInfoEditing = true;
      renderChatInfoDialogBody(details, { loading: false });
      const firstField = els.chatInfoBody?.querySelector(
        isGroup ? '#chat-info-group-name-input' : '#chat-info-first-input',
      );
      if (firstField instanceof HTMLInputElement) {
        firstField.focus();
        if (firstField.value) firstField.select();
      } else if (firstField instanceof HTMLElement) {
        firstField.focus();
      }
    });
    titleRow.appendChild(editBtn);
  }
  heroMeta.appendChild(titleRow);

  const heroSub = document.createElement('div');
  heroSub.className = 'info-hero-sub';
  if (isGroup) {
    const count = Array.isArray(details?.members) ? details.members.length : Number(details?.memberCount ?? 0);
    heroSub.textContent = count > 0 ? `Gruppe · ${count} ${count === 1 ? 'Mitglied' : 'Mitglieder'}` : 'Gruppe';
  } else {
    setEmojifiedText(
      heroSub,
      details?.nickname ? `Öffentlicher Spitzname: ${details.nickname}` : 'Threema-Kontakt',
    );
  }
  heroMeta.appendChild(heroSub);

  const badges = document.createElement('div');
  badges.className = 'info-badges';
  if (isGroup) {
    badges.appendChild(
      details?.isLeft ? makeInfoBadge('Verlassen', 'warn') : makeInfoBadge('Aktive Gruppe', 'accent'),
    );
  }
  if (details?.badge === 'contact-work') badges.appendChild(makeInfoBadge('Threema Work', 'accent'));
  if (details?.pinned) badges.appendChild(makeInfoBadge('Angepinnt'));
  if (details?.archived) badges.appendChild(makeInfoBadge('Archiviert'));
  if (details?.isBlocked) badges.appendChild(makeInfoBadge('Blockiert', 'warn'));
  if (details?.isInactive) badges.appendChild(makeInfoBadge('Inaktiv', 'warn'));
  if (details?.isInvalid) badges.appendChild(makeInfoBadge('Ungültige ID', 'warn'));
  if (badges.childNodes.length > 0) {
    heroMeta.appendChild(badges);
  }

  hero.append(avatar, heroMeta);
  frag.appendChild(hero);

  // Inline edit form (in-place inside the same dialog — replaces separate Manage modal)
  if (canEdit && state.chatInfoEditing) {
    const form = document.createElement('form');
    form.id = 'chat-info-edit-form';
    form.className = 'info-card info-edit-form';
    form.setAttribute('aria-label', isGroup ? 'Gruppennamen bearbeiten' : 'Kontaktnamen bearbeiten');

    const markDirty = () => {
      form.dataset.dirty = 'true';
    };

    const exitEdit = () => {
      state.chatInfoEditing = false;
      const latest = state.chatDetailsCache.get(details.chatId) ?? details;
      renderChatInfoDialogBody(latest, { loading: false });
      const toggle = document.getElementById('chat-info-edit-btn');
      if (toggle instanceof HTMLElement) toggle.focus();
    };

    const actions = document.createElement('div');
    actions.className = 'info-edit-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.id = 'chat-info-edit-cancel';
    cancelBtn.type = 'button';
    cancelBtn.className = 'info-btn-secondary';
    cancelBtn.textContent = 'Abbrechen';
    cancelBtn.addEventListener('click', exitEdit);

    const saveBtn = document.createElement('button');
    saveBtn.id = 'chat-info-edit-submit';
    saveBtn.type = 'submit';
    saveBtn.className = 'info-btn-primary';
    saveBtn.textContent = 'Speichern';
    actions.append(saveBtn, cancelBtn);

    if (!isGroup) {
      const draft = deriveContactNameDraft(details);

      const firstWrap = document.createElement('div');
      firstWrap.className = 'info-edit-field';
      const firstLbl = document.createElement('label');
      firstLbl.className = 'info-edit-label';
      firstLbl.htmlFor = 'chat-info-first-input';
      firstLbl.textContent = 'Vorname';
      const firstInput = document.createElement('input');
      firstInput.id = 'chat-info-first-input';
      firstInput.name = 'firstName';
      firstInput.type = 'text';
      firstInput.className = 'forward-search-input';
      firstInput.maxLength = 80;
      firstInput.autocomplete = 'given-name';
      firstInput.enterKeyHint = 'next';
      firstInput.placeholder = 'Vorname';
      firstInput.value = draft.firstName;
      firstInput.addEventListener('input', markDirty);
      firstWrap.append(firstLbl, firstInput);

      const lastWrap = document.createElement('div');
      lastWrap.className = 'info-edit-field';
      const lastLbl = document.createElement('label');
      lastLbl.className = 'info-edit-label';
      lastLbl.htmlFor = 'chat-info-last-input';
      lastLbl.textContent = 'Nachname';
      const lastInput = document.createElement('input');
      lastInput.id = 'chat-info-last-input';
      lastInput.name = 'lastName';
      lastInput.type = 'text';
      lastInput.className = 'forward-search-input';
      lastInput.maxLength = 80;
      lastInput.autocomplete = 'family-name';
      lastInput.enterKeyHint = 'done';
      lastInput.placeholder = 'Nachname (optional)';
      lastInput.value = draft.lastName;
      lastInput.addEventListener('input', markDirty);
      lastWrap.append(lastLbl, lastInput);

      form.append(firstWrap, lastWrap);

      if (details.nickname) {
        const hint = document.createElement('p');
        hint.className = 'info-edit-hint';
        setEmojifiedText(
          hint,
          `Der öffentliche Spitzname („${details.nickname}“) wird vom Kontakt selbst festgelegt.`,
        );
        form.appendChild(hint);
      }

      form.appendChild(actions);
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        setChatInfoError('');
        saveBtn.disabled = true;
        try {
          const res = await apiFetch(`/v1/conversations/${encodeURIComponent(details.chatId)}/contact`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              firstName: firstInput.value.trim(),
              lastName: lastInput.value.trim(),
            }),
          });
          if (!res.ok) {
            setChatInfoError('Kontakt konnte nicht gespeichert werden — bitte erneut versuchen.');
            return;
          }
          state.chatInfoEditing = false;
          state.chatDetailsCache.delete(details.chatId);
          messageActions.showToast('Kontakt aktualisiert');
          await refreshConversations();
          if (els.chatInfoDialog?.open && state.chatInfoChatId === details.chatId) {
            await loadChatInfoDetails(details.chatId, { force: true });
          }
        } catch {
          setChatInfoError('Server nicht erreichbar — Kontakt wurde nicht gespeichert.');
        } finally {
          saveBtn.disabled = false;
        }
      });
    } else {
      const nameWrap = document.createElement('div');
      nameWrap.className = 'info-edit-field';
      const nameLbl = document.createElement('label');
      nameLbl.className = 'info-edit-label';
      nameLbl.htmlFor = 'chat-info-group-name-input';
      nameLbl.textContent = 'Gruppenname';
      const nameInput = document.createElement('input');
      nameInput.id = 'chat-info-group-name-input';
      nameInput.name = 'name';
      nameInput.type = 'text';
      nameInput.className = 'forward-search-input';
      nameInput.maxLength = 100;
      nameInput.required = true;
      nameInput.enterKeyHint = 'done';
      nameInput.value = details.displayName || '';
      nameInput.addEventListener('input', () => {
        setChatInfoError('');
        nameInput.setAttribute('aria-invalid', 'false');
        markDirty();
      });
      nameWrap.append(nameLbl, nameInput);

      form.append(nameWrap, actions);
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const nextName = nameInput.value.trim();
        if (!nextName) {
          setChatInfoError('Bitte gib einen Gruppennamen ein.');
          nameInput.setAttribute('aria-invalid', 'true');
          nameInput.focus();
          return;
        }
        setChatInfoError('');
        saveBtn.disabled = true;
        try {
          const res = await apiFetch(`/v1/conversations/${encodeURIComponent(details.chatId)}/group`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: nextName }),
          });
          if (!res.ok) {
            setChatInfoError('Gruppe konnte nicht umbenannt werden — bitte erneut versuchen.');
            return;
          }
          state.chatInfoEditing = false;
          state.chatDetailsCache.delete(details.chatId);
          messageActions.showToast('Gruppenname aktualisiert');
          await refreshConversations();
          if (els.chatInfoDialog?.open && state.chatInfoChatId === details.chatId) {
            await loadChatInfoDetails(details.chatId, { force: true });
          }
        } catch {
          setChatInfoError('Server nicht erreichbar — Gruppenname wurde nicht gespeichert.');
        } finally {
          saveBtn.disabled = false;
        }
      });
    }

    frag.appendChild(form);
  }

  if (loading) {
    const note = document.createElement('div');
    note.className = 'info-status-note';
    note.textContent = 'Lade Details…';
    frag.appendChild(note);
  }

  if (error) {
    const errBox = document.createElement('div');
    errBox.className = 'info-status-note';
    const txt = document.createElement('span');
    txt.textContent = error;
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'info-copy-btn';
    retryBtn.textContent = 'Erneut laden';
    retryBtn.addEventListener('click', () => {
      if (state.chatInfoChatId) {
        void loadChatInfoDetails(state.chatInfoChatId, { force: true });
      }
    });
    errBox.append(txt, retryBtn);
    frag.appendChild(errBox);
  }

  if (!isGroup && details) {
    const idCard = document.createElement('div');
    idCard.className = 'info-card';

    if (details.identity) {
      const idValWrap = document.createElement('span');
      idValWrap.className = 'info-row-value';
      const idCode = document.createElement('code');
      idCode.id = 'chat-info-id-val';
      idCode.className = 'info-mono';
      idCode.textContent = details.identity;
      idValWrap.append(idCode, createCopyControl('chat-info-id-val', 'Threema-ID kopieren'));
      idCard.appendChild(makeInfoRow('Threema-ID', idValWrap));
    }

    const verInfo = parseVerificationInfo(details.verificationLevel);
    const verWrap = document.createElement('span');
    verWrap.className = 'info-row-value';
    const dots = document.createElement('span');
    dots.className = 'verify-dots';
    dots.appendChild(buildVerifyDotsFragment(details.verificationLevel));
    const verLabel = document.createElement('span');
    verLabel.textContent = verInfo.label;
    verWrap.append(dots, verLabel);
    idCard.appendChild(makeInfoRow('Verifizierung', verWrap));

    if (details.publicKeyHex) {
      const pkDetails = document.createElement('details');
      pkDetails.className = 'info-disclosure';
      const pkSummary = document.createElement('summary');
      pkSummary.className = 'info-disclosure-summary';
      const lbl = document.createElement('span');
      lbl.className = 'info-row-label';
      lbl.textContent = 'Öffentlicher Schlüssel';
      const preview = document.createElement('span');
      preview.className = 'info-disclosure-preview';
      const previewCode = document.createElement('code');
      previewCode.className = 'info-mono';
      previewCode.textContent = formatPublicKeyPreview(details.publicKeyHex);
      const chev = document.createElementNS(SVG_NS, 'svg');
      chev.setAttribute('class', 'info-disclosure-chevron');
      chev.setAttribute('viewBox', '0 0 24 24');
      chev.setAttribute('width', '15');
      chev.setAttribute('height', '15');
      chev.setAttribute('fill', 'none');
      chev.setAttribute('stroke', 'currentColor');
      chev.setAttribute('stroke-width', '2');
      chev.setAttribute('stroke-linecap', 'round');
      chev.setAttribute('stroke-linejoin', 'round');
      chev.setAttribute('aria-hidden', 'true');
      const chevPath = document.createElementNS(SVG_NS, 'polyline');
      chevPath.setAttribute('points', '6 9 12 15 18 9');
      chev.appendChild(chevPath);
      preview.append(previewCode, chev);
      pkSummary.append(lbl, preview);

      const pkBody = document.createElement('div');
      pkBody.className = 'info-disclosure-body';
      const code = document.createElement('code');
      code.id = 'chat-info-pubkey-val';
      code.className = 'info-pubkey';
      code.dataset.copyValue = details.publicKeyHex;
      code.textContent = formatPublicKeyFingerprint(details.publicKeyHex);
      const copyRow = document.createElement('div');
      copyRow.className = 'info-disclosure-actions';
      copyRow.appendChild(createCopyControl('chat-info-pubkey-val', 'Öffentlichen Schlüssel kopieren'));
      pkBody.append(code, copyRow);

      pkDetails.append(pkSummary, pkBody);
      idCard.appendChild(pkDetails);
    }

    frag.appendChild(makeInfoSection('Identität', idCard));

    const statusCard = document.createElement('div');
    statusCard.className = 'info-card';
    if (details.notificationPolicy) {
      statusCard.appendChild(makeInfoRow('Benachrichtigungen', formatNotificationPolicy(details.notificationPolicy)));
    }
    if (details.readReceiptPolicy) {
      statusCard.appendChild(makeInfoRow('Lesebestätigungen', formatPolicyToggle(details.readReceiptPolicy)));
    }
    if (details.typingIndicatorPolicy) {
      statusCard.appendChild(makeInfoRow('Tipp-Anzeige', formatPolicyToggle(details.typingIndicatorPolicy)));
    }
    statusCard.appendChild(makeInfoRow('Nachrichten (seit Verknüpfung)', String(Number(details.totalMessageCount ?? 0))));
    statusCard.appendChild(makeInfoRow('Letzte Aktivität', formatFullDateTime(details.lastActivityAt)));
    frag.appendChild(makeInfoSection('Status', statusCard));

    if (details.identity) {
      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'info-actions-section';
      const isBlocked = Boolean(details.isBlocked);
      const blockBtn = document.createElement('button');
      blockBtn.id = 'chat-info-block-btn';
      blockBtn.type = 'button';
      blockBtn.setAttribute('role', 'switch');
      blockBtn.setAttribute('aria-checked', String(isBlocked));
      blockBtn.className = isBlocked ? 'info-action-btn info-action-btn-switch is-checked' : 'info-action-btn info-action-btn-switch info-action-btn-danger';
      const blockLabel = document.createElement('span');
      blockLabel.textContent = 'Kontakt blockieren';
      const blockState = document.createElement('span');
      blockState.className = 'info-switch-state';
      blockState.textContent = isBlocked ? 'Aktiv' : 'Aus';
      blockBtn.append(blockLabel, blockState);

      const applyBlockState = async (targetBlocked) => {
        setChatInfoError('');
        blockBtn.disabled = true;
        try {
          const curRes = await apiFetch('/v1/threema-settings');
          if (!curRes.ok) {
            setChatInfoError('Privatsphäre-Einstellungen sind momentan nicht verfügbar.');
            return;
          }
          const cur = await curRes.json();
          const list = new Set(Array.isArray(cur.blockedIdentities) ? cur.blockedIdentities : []);
          const willBlock = typeof targetBlocked === 'boolean' ? targetBlocked : !list.has(details.identity);
          if (willBlock) list.add(details.identity);
          else list.delete(details.identity);
          const upd = await apiFetch('/v1/threema-settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ blockedIdentities: Array.from(list) }),
          });
          if (!upd.ok) {
            setChatInfoError('Blockierstatus konnte nicht geändert werden — bitte erneut versuchen.');
            return;
          }
          const updatedDetails = { ...details, isBlocked: willBlock };
          state.chatDetailsCache.set(details.chatId, updatedDetails);
          messageActions.showToast(willBlock ? `${details.identity} blockiert` : `${details.identity} entblockt`, {
            actionLabel: 'Rückgängig',
            durationMs: 5000,
            onAction: () => void applyBlockState(!willBlock),
          });
          renderChatInfoDialogBody(updatedDetails, { loading: false });
          document.getElementById('chat-info-block-btn')?.focus({ preventScroll: true });
          await refreshConversations();
          if (els.chatInfoDialog?.open && state.chatInfoChatId === details.chatId) {
            void loadChatInfoDetails(details.chatId, { force: true });
          }
        } finally {
          blockBtn.disabled = false;
        }
      };

      blockBtn.addEventListener('click', () => void applyBlockState());
      actionsWrap.appendChild(blockBtn);
      frag.appendChild(actionsWrap);
    }
  }

  if (isGroup && details) {
    const metaCard = document.createElement('div');
    metaCard.className = 'info-card';
    metaCard.appendChild(makeInfoRow('Status', details.isLeft ? 'Gruppe verlassen' : 'Aktives Mitglied'));
    if (details.creator) {
      const creatorLabel = details.creator.isSelf
        ? `${details.creator.displayName} (Du)`
        : details.creator.identity
          ? `${details.creator.displayName} (${details.creator.identity})`
          : details.creator.displayName;
      metaCard.appendChild(makeInfoRow('Ersteller', creatorLabel));
    }
    if (details.notificationPolicy) {
      metaCard.appendChild(makeInfoRow('Benachrichtigungen', formatNotificationPolicy(details.notificationPolicy)));
    }
    metaCard.appendChild(makeInfoRow('Nachrichten (seit Verknüpfung)', String(Number(details.totalMessageCount ?? 0))));
    metaCard.appendChild(makeInfoRow('Letzte Aktivität', formatFullDateTime(details.lastActivityAt)));
    frag.appendChild(makeInfoSection('Gruppeninfos', metaCard));

    const members = Array.isArray(details.members) ? details.members : [];
    const list = document.createElement('ul');
    list.className = 'info-member-list';
    if (members.length === 0 && !loading) {
      const li = document.createElement('li');
      li.className = 'info-row';
      const emptyTxt = document.createElement('span');
      emptyTxt.className = 'info-row-label';
      emptyTxt.textContent = 'Keine Mitgliederinformationen verfügbar.';
      li.appendChild(emptyTxt);
      list.appendChild(li);
    } else {
      for (const m of members) {
        const li = document.createElement('li');
        li.className = 'info-member-item';
        const clickable = Boolean(!m.isSelf && m.chatId && state.conversations.some((c) => c.chatId === m.chatId));
        const row = document.createElement(clickable ? 'button' : 'div');
        row.className = 'info-member-row';
        if (clickable) {
          row.type = 'button';
          row.addEventListener('click', () => {
            state.chatInfoNavigatingToMember = true;
            if (els.chatInfoDialog?.open) {
              els.chatInfoDialog.close();
            }
            void openConversation(m.chatId);
          });
        }

        const av = document.createElement('span');
        av.className = 'avatar avatar-sm';
        setAvatarElement(
          av,
          {
            chatId: m.chatId || '',
            type: 'contact',
            displayName: m.displayName,
            initials: m.initials,
            color: m.color,
            hasAvatar: Boolean(m.hasAvatar && m.chatId),
          },
          true,
        );

        const meta = document.createElement('span');
        meta.className = 'info-member-meta';

        const top = document.createElement('span');
        top.className = 'info-member-top';
        const nameEl = document.createElement('span');
        nameEl.className = 'info-member-name';
        setEmojifiedText(nameEl, m.displayName || m.identity || 'Unbekannt');
        top.appendChild(nameEl);
        if (m.isSelf) top.appendChild(makeInfoBadge('Du', 'accent'));
        if (m.isCreator) top.appendChild(makeInfoBadge('Ersteller'));
        if (m.isBlocked) top.appendChild(makeInfoBadge('Blockiert', 'warn'));
        if (m.isInactive) top.appendChild(makeInfoBadge('Inaktiv', 'warn'));

        const sub = document.createElement('span');
        sub.className = 'info-member-sub';
        if (m.identity) {
          const idSpan = document.createElement('span');
          idSpan.textContent = m.identity;
          sub.appendChild(idSpan);
        }
        if (!m.isSelf && m.verificationLevel !== undefined) {
          const dots = document.createElement('span');
          dots.className = 'verify-dots';
          const vi = parseVerificationInfo(m.verificationLevel);
          dots.title = vi.label;
          dots.appendChild(buildVerifyDotsFragment(m.verificationLevel));
          sub.appendChild(dots);
        }

        meta.append(top, sub);
        row.append(av, meta);

        if (clickable) {
          const chev = document.createElementNS(SVG_NS, 'svg');
          chev.setAttribute('class', 'chat-header-chevron');
          chev.setAttribute('viewBox', '0 0 24 24');
          chev.setAttribute('width', '16');
          chev.setAttribute('height', '16');
          chev.setAttribute('fill', 'none');
          chev.setAttribute('stroke', 'currentColor');
          chev.setAttribute('stroke-width', '2');
          chev.setAttribute('stroke-linecap', 'round');
          chev.setAttribute('stroke-linejoin', 'round');
          chev.setAttribute('aria-hidden', 'true');
          const p = document.createElementNS(SVG_NS, 'polyline');
          p.setAttribute('points', '9 18 15 12 9 6');
          chev.appendChild(p);
          row.appendChild(chev);
        }

        li.appendChild(row);
        list.appendChild(li);
      }
    }
    frag.appendChild(makeInfoSection(`Mitglieder (${members.length})`, list));

    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'info-actions-section';

    if (!details.isLeft) {
      const leaveBtn = document.createElement('button');
      leaveBtn.id = 'chat-info-group-leave-btn';
      leaveBtn.type = 'button';
      leaveBtn.className = 'info-action-btn info-action-btn-danger';
      leaveBtn.textContent = 'Gruppe verlassen';
      leaveBtn.addEventListener('click', () => {
        chatActions.openConfirm({
          title: 'Gruppe verlassen',
          desc: `Möchtest du „${details.displayName || 'diese Gruppe'}“ wirklich verlassen? Du kannst danach keine Nachrichten mehr senden.`,
          okLabel: 'Gruppe verlassen',
          onConfirm: async () => {
            setChatInfoError('');
            leaveBtn.disabled = true;
            try {
              const res = await apiFetch(`/v1/conversations/${encodeURIComponent(details.chatId)}/group/leave`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ deleteAfter: false }),
              });
              if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                return { error: err?.error?.message || 'Gruppe konnte nicht verlassen werden.' };
              }
              state.chatInfoEditing = false;
              state.chatDetailsCache.delete(details.chatId);
              messageActions.showToast('Gruppe verlassen');
              await refreshConversations();
              if (els.chatInfoDialog?.open && state.chatInfoChatId === details.chatId) {
                await loadChatInfoDetails(details.chatId, { force: true });
              }
            } finally {
              leaveBtn.disabled = false;
            }
          },
        });
      });
      actionsWrap.appendChild(leaveBtn);

      if (details.creator?.isSelf) {
        const disbandBtn = document.createElement('button');
        disbandBtn.id = 'chat-info-group-disband-btn';
        disbandBtn.type = 'button';
        disbandBtn.className = 'info-action-btn info-action-btn-danger';
        disbandBtn.textContent = 'Gruppe auflösen';
        disbandBtn.addEventListener('click', () => {
          chatActions.openConfirm({
            title: 'Gruppe auflösen',
            desc: `„${details.displayName || 'Diese Gruppe'}“ wird für alle Mitglieder unwiderruflich aufgelöst.`,
            okLabel: 'Gruppe auflösen',
            onConfirm: async () => {
              setChatInfoError('');
              disbandBtn.disabled = true;
              try {
                const res = await apiFetch(`/v1/conversations/${encodeURIComponent(details.chatId)}/group/disband`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ deleteAfter: false }),
                });
                if (!res.ok) {
                  const err = await res.json().catch(() => ({}));
                  return { error: err?.error?.message || 'Gruppe konnte nicht aufgelöst werden.' };
                }
                state.chatInfoEditing = false;
                state.chatDetailsCache.delete(details.chatId);
                messageActions.showToast('Gruppe aufgelöst');
                await refreshConversations();
                if (els.chatInfoDialog?.open && state.chatInfoChatId === details.chatId) {
                  await loadChatInfoDetails(details.chatId, { force: true });
                }
              } finally {
                disbandBtn.disabled = false;
              }
            },
          });
        });
        actionsWrap.appendChild(disbandBtn);
      }
    } else {
      const delBtn = document.createElement('button');
      delBtn.id = 'chat-info-group-delete-btn';
      delBtn.type = 'button';
      delBtn.className = 'info-action-btn info-action-btn-danger';
      delBtn.textContent = 'Gruppe entfernen';
      delBtn.addEventListener('click', () => {
        chatActions.openConfirm({
          title: 'Gruppe entfernen',
          desc: `„${details.displayName || 'Diese Gruppe'}“ und den lokalen Verlauf dauerhaft entfernen?`,
          okLabel: 'Gruppe entfernen',
          onConfirm: async () => {
            setChatInfoError('');
            delBtn.disabled = true;
            try {
              const res = await apiFetch(`/v1/conversations/${encodeURIComponent(details.chatId)}/group`, {
                method: 'DELETE',
              });
              if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                return { error: err?.error?.message || 'Gruppe konnte nicht entfernt werden.' };
              }
              state.chatInfoEditing = false;
              state.chatDetailsCache.delete(details.chatId);
              messageActions.showToast('Gruppe entfernt');
              suppressChatInfoHistoryPop = true;
              els.chatInfoDialog?.close();
              closeConversation();
              await refreshConversations();
            } finally {
              delBtn.disabled = false;
            }
          },
        });
      });
      actionsWrap.appendChild(delBtn);
    }

    frag.appendChild(actionsWrap);
  }

  els.chatInfoBody.replaceChildren(frag);
}

async function loadChatInfoDetails(chatId, { force = false } = {}) {
  const reqId = ++state.chatInfoReqId;
  const cached = !force ? state.chatDetailsCache.get(chatId) : null;
  const baseSummary = state.conversations.find((c) => c.chatId === chatId) ?? null;

  if (cached) {
    renderChatInfoDialogBody(cached, { loading: false });
  } else if (baseSummary) {
    renderChatInfoDialogBody(baseSummary, { loading: true });
  }

  try {
    const res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/details`);
    if (reqId !== state.chatInfoReqId || !els.chatInfoDialog?.open || state.chatInfoChatId !== chatId) return;
    if (!res.ok) {
      if (!state.chatInfoEditing) {
        renderChatInfoDialogBody(cached ?? baseSummary, {
          loading: false,
          error: `Details konnten nicht geladen werden (HTTP ${res.status}).`,
        });
      }
      return;
    }
    const data = await res.json();
    if (reqId !== state.chatInfoReqId || !els.chatInfoDialog?.open || state.chatInfoChatId !== chatId) return;
    if (data?.details) {
      state.chatDetailsCache.set(chatId, data.details);
      const dirtyForm = els.chatInfoBody?.querySelector('#chat-info-edit-form[data-dirty="true"]');
      if (!dirtyForm) {
        renderChatInfoDialogBody(data.details, { loading: false });
      }
    }
  } catch {
    if (reqId !== state.chatInfoReqId || !els.chatInfoDialog?.open || state.chatInfoChatId !== chatId) return;
    if (!state.chatInfoEditing) {
      renderChatInfoDialogBody(cached ?? baseSummary, {
        loading: false,
        error: 'Server momentan nicht erreichbar.',
      });
    }
  }
}

function openChatInfoDialog(chatId) {
  if (!chatId || !els.chatInfoDialog) return;
  const conv = state.conversations.find((c) => c.chatId === chatId);
  if (!conv) return;
  state.chatInfoChatId = chatId;
  state.chatInfoEditing = false;
  state.chatInfoNavigatingToMember = false;
  setChatInfoError('');
  if (!els.chatInfoDialog.open) {
    if (history.state?.view !== 'chat-info') {
      history.pushState({ view: 'chat-info', chatId, navSession: NAV_SESSION_ID }, '', '#info=' + encodeURIComponent(chatId));
    }
    els.chatInfoDialog.showModal();
  }
  void loadChatInfoDetails(chatId);
}

els.chatHeaderInfoBtn?.addEventListener('click', () => {
  if (state.activeChatId) {
    openChatInfoDialog(state.activeChatId);
  }
});

els.chatInfoClose?.addEventListener('click', () => els.chatInfoDialog?.close());
els.chatInfoDialog?.addEventListener('cancel', (ev) => {
  if (state.chatInfoEditing) {
    ev.preventDefault();
    state.chatInfoEditing = false;
    const latest = state.chatInfoChatId
      ? state.chatDetailsCache.get(state.chatInfoChatId) || state.conversations.find((c) => c.chatId === state.chatInfoChatId)
      : null;
    if (latest) {
      renderChatInfoDialogBody(latest, { loading: false });
      document.getElementById('chat-info-edit-btn')?.focus({ preventScroll: true });
    }
  }
});
els.chatInfoDialog?.addEventListener('close', () => {
  els.chatInfoDialog.returnValue = '';
  const navigating = state.chatInfoNavigatingToMember;
  const suppressPop = suppressChatInfoHistoryPop;
  suppressChatInfoHistoryPop = false;
  state.chatInfoNavigatingToMember = false;
  state.chatInfoEditing = false;
  state.chatInfoChatId = null;
  if (!navigating && !suppressPop && history.state?.view === 'chat-info') {
    history.back();
  }
});

els.mediaDialogClose.addEventListener('click', () => els.mediaDialog.close());
els.mediaDialog.addEventListener('close', () => {
  const suppressPop = suppressMediaHistoryPop;
  suppressMediaHistoryPop = false;
  if (!suppressPop && history.state?.view === 'media') {
    history.back();
  }
});

// Fallback for browsers without <dialog closedby="any">
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog) && dialog.getAttribute('closedby') === 'any') {
        dialog.close();
      }
    });
  }
}

function handleExternalChatHash(hashChatId) {
  if (!state.authenticated || !hashChatId) return false;
  if (!state.conversations.some((c) => c.chatId === hashChatId)) return false;

  let closedModalEntries = 0;
  if (els.settingsDialog?.open) {
    closedModalEntries += settingsNav?.closeWithoutHistoryPop?.() ?? 1;
  }
  if (els.chatInfoDialog?.open) {
    suppressChatInfoHistoryPop = true;
    els.chatInfoDialog.close();
    closedModalEntries += 1;
  }
  if (els.starredDialog?.open) {
    els.starredDialog.close();
  }
  if (els.mediaDialog.open) {
    suppressMediaHistoryPop = true;
    els.mediaDialog.close();
    closedModalEntries += 1;
  }

  const hadChatOrOverlay = state.activeChatId !== null || closedModalEntries > 0 || navLastDepth > 0;
  void openConversation(hashChatId, { fromPopstate: true });

  if (hadChatOrOverlay) {
    pendingNavSync = { type: 'to-chat', chatId: hashChatId, stepsLeft: 6 };
    history.back();
  } else {
    history.replaceState(makeChatHistoryState(hashChatId), '', '#chat=' + encodeURIComponent(hashChatId));
    navLastDepth = 1;
  }
  return true;
}

// Android / browser Back navigation stays in sync with Settings, Chat Info, Media lightbox, and active chat.
// Back from any open chat ALWAYS returns to the chat list (menu), never to a previously visited chat.
window.addEventListener('popstate', (ev) => {
  const st = ev.state;

  if (pendingNavSync) {
    const sync = pendingNavSync;
    if (sync.type === 'to-list') {
      if (st?.view === 'list' && st?.navSession === NAV_SESSION_ID) {
        pendingNavSync = null;
        navLastDepth = 0;
        if (state.activeChatId !== null) {
          closeConversation({ fromPopstate: true });
        }
        return;
      }
      if (
        sync.stepsLeft > 1 &&
        st?.navSession === NAV_SESSION_ID &&
        (st?.view === 'chat' || st?.view === 'chat-info' || st?.view === 'media' || st?.view === 'settings')
      ) {
        sync.stepsLeft -= 1;
        history.back();
        return;
      }
      pendingNavSync = null;
      navLastDepth = 0;
      if (state.activeChatId !== null) {
        closeConversation({ fromPopstate: true });
      }
      history.replaceState(makeListHistoryState(), '', getListUrl());
      return;
    }

    if (sync.type === 'to-chat') {
      const targetChatId = sync.chatId;
      if (st?.view === 'chat' && st?.navSession === NAV_SESSION_ID) {
        pendingNavSync = null;
        history.replaceState(makeChatHistoryState(targetChatId), '', '#chat=' + encodeURIComponent(targetChatId));
        navLastDepth = 1;
        return;
      }
      if (st?.view === 'list' && st?.navSession === NAV_SESSION_ID) {
        pendingNavSync = null;
        history.pushState(makeChatHistoryState(targetChatId), '', '#chat=' + encodeURIComponent(targetChatId));
        navLastDepth = 1;
        return;
      }
      if (
        sync.stepsLeft > 1 &&
        (st?.view === 'chat-info' || st?.view === 'media' || st?.view === 'settings')
      ) {
        sync.stepsLeft -= 1;
        history.back();
        return;
      }
      pendingNavSync = null;
      history.replaceState(makeListHistoryState(), '', getListUrl());
      history.pushState(makeChatHistoryState(targetChatId), '', '#chat=' + encodeURIComponent(targetChatId));
      navLastDepth = 1;
      return;
    }
  }

  if (st === null) {
    const hashChatId = parseChatIdFromHash();
    if (hashChatId && handleExternalChatHash(hashChatId)) {
      return;
    }
  }

  if (els.settingsDialog?.open) {
    settingsNav.handlePopstate(st);
    navLastDepth = typeof st?.navDepth === 'number' ? st.navDepth : state.activeChatId ? 1 : 0;
    return;
  }
  if (els.chatInfoDialog?.open) {
    els.chatInfoDialog.close();
    navLastDepth = typeof st?.navDepth === 'number' ? st.navDepth : state.activeChatId ? 1 : 0;
    return;
  }
  if (els.starredDialog?.open) {
    els.starredDialog.close();
    navLastDepth = typeof st?.navDepth === 'number' ? st.navDepth : state.activeChatId ? 1 : 0;
    return;
  }
  if (els.mediaDialog.open) {
    els.mediaDialog.close();
    navLastDepth = typeof st?.navDepth === 'number' ? st.navDepth : state.activeChatId ? 1 : 0;
    return;
  }

  if (st?.view === 'chat' && typeof st.chatId === 'string') {
    if (state.activeChatId === st.chatId) {
      navLastDepth = 1;
      return;
    }
    if (
      state.activeChatId === null &&
      state.authenticated &&
      st.navSession === NAV_SESSION_ID &&
      (st.navDepth ?? 1) > navLastDepth
    ) {
      navLastDepth = 1;
      void openConversation(st.chatId, { fromPopstate: true });
      return;
    }
    navLastDepth = 0;
    if (state.activeChatId !== null) {
      closeConversation({ fromPopstate: true });
    }
    history.replaceState(makeListHistoryState(), '', getListUrl());
    return;
  }

  navLastDepth = 0;
  if (state.activeChatId !== null) {
    closeConversation({ fromPopstate: true });
  }
  if (st?.view !== 'list' || st?.navSession !== NAV_SESSION_ID || location.hash) {
    history.replaceState(makeListHistoryState(), '', getListUrl());
  }
});

function parseChatIdFromHash(hash = location.hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#chat=')) return null;
  try {
    const id = decodeURIComponent(hash.slice('#chat='.length)).trim();
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function openInitialChatFromHash() {
  if (!state.authenticated) return;
  const hashChatId = parseChatIdFromHash();
  const targetChatId =
    (hashChatId && state.conversations.some((c) => c.chatId === hashChatId) ? hashChatId : null) ||
    (!location.hash &&
    workspaceMemory.getSavedActiveChatId() &&
    state.conversations.some((c) => c.chatId === workspaceMemory.getSavedActiveChatId())
      ? workspaceMemory.getSavedActiveChatId()
      : null);
  if (targetChatId) {
    history.replaceState(makeListHistoryState(), '', getListUrl());
    history.pushState(makeChatHistoryState(targetChatId), '', '#chat=' + encodeURIComponent(targetChatId));
    navLastDepth = 1;
    void openConversation(targetChatId, { fromPopstate: true });
    return;
  }
  history.replaceState(makeListHistoryState(), '', getListUrl());
  navLastDepth = 0;
}

window.addEventListener('hashchange', () => {
  if (!state.authenticated || pendingNavSync) return;
  if (history.state !== null) return;
  const hashChatId = parseChatIdFromHash();
  if (!hashChatId || hashChatId === state.activeChatId) return;
  handleExternalChatHash(hashChatId);
});

// Unified Declarative Theme, Mode, Font & Device-Local Text Scale Engine
// Source of truth: theme + colorScheme + font sync via /v1/ui-prefs (core-meta.sqlite);
// localStorage serves as synchronous boot cache; textScale stays device-local.
const uiPrefs = (function createUiPrefsEngine() {
  const KEYS = {
    scheme: 'threema.color-scheme',
    theme: 'threema.theme',
    font: 'threema.font',
    scale: 'threema.text-scale',
    themeCss: 'threema.theme-css',
    fontCss: 'threema.font-css',
    themeColorLight: 'threema.theme-color-light',
    themeColorDark: 'threema.theme-color-dark',
  };
  const ASSET_V = '14';
  const VALID_SCALES = new Set(['compact', 'normal', 'large', 'xlarge']);
  const FALLBACK_REGISTRY = {
    defaultTheme: 'threema',
    defaultFont: 'system',
    defaultColorScheme: 'system',
    themes: [
      {
        id: 'threema',
        name: 'Threema',
        description: 'Offizielle Threema-Optik',
        css: null,
        themeColor: { light: '#424242', dark: '#242422' },
        swatches: { light: ['#efebe9', '#dff0d8', '#05a63f'], dark: ['#151513', '#134731', '#40e692'] },
      },
    ],
    fonts: [
      {
        id: 'system',
        name: 'System (Roboto / Segoe)',
        description: 'Native Systemschrift',
        css: null,
        stack: '"Roboto", "Segoe UI", system-ui, sans-serif',
        chatStack: '"Roboto", "Segoe UI", system-ui, sans-serif',
      },
    ],
  };

  let registry = FALLBACK_REGISTRY;
  let current = {
    colorScheme: readLocalScheme(),
    theme: readLocal(KEYS.theme, 'threema'),
    font: readLocal(KEYS.font, 'system'),
    textScale: readLocalScale(),
    revision: 0,
  };

  const schemeMeta = document.querySelector('meta[name="color-scheme"]');
  const themeColorMeta = document.getElementById('theme-color-meta');
  const darkQuery = window.matchMedia?.('(prefers-color-scheme: dark)');

  function readLocal(key, fallback) {
    try {
      return localStorage.getItem(key) || fallback;
    } catch {
      return fallback;
    }
  }

  function readLocalScheme() {
    const raw = readLocal(KEYS.scheme, '');
    return raw === 'light' || raw === 'dark' ? raw : 'system';
  }

  function getDefaultScale() {
    try {
      if (
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(max-width: 720px), (pointer: coarse)').matches
      ) {
        return 'compact';
      }
    } catch {
      // Ignore matchMedia errors
    }
    return 'normal';
  }

  function readStoredScale() {
    const raw = readLocal(KEYS.scale, '');
    return VALID_SCALES.has(raw) ? raw : null;
  }

  function readLocalScale() {
    return readStoredScale() || getDefaultScale();
  }

  let hasExplicitScale = Boolean(readStoredScale());

  function writeLocal(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // Storage unavailable
    }
  }

  function getSystemScheme() {
    return darkQuery?.matches ? 'dark' : 'light';
  }

  function getResolvedScheme() {
    return current.colorScheme === 'system' ? getSystemScheme() : current.colorScheme;
  }

  function findTheme(id) {
    return registry.themes.find((t) => t.id === id) || registry.themes[0];
  }

  function findFont(id) {
    return registry.fonts.find((f) => f.id === id) || registry.fonts[0];
  }

  function syncLinkTag(id, href) {
    const existing = document.getElementById(id);
    if (!href) {
      if (existing) existing.remove();
      return;
    }
    const versioned = `${href}?v=${ASSET_V}`;
    if (existing && existing.getAttribute('href') === versioned) return;
    const link = existing || document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href = versioned;
    if (!existing) document.head.appendChild(link);
  }

  function applyDom() {
    const themeObj = findTheme(current.theme);
    const fontObj = findFont(current.font);
    current.theme = themeObj.id;
    current.font = fontObj.id;

    const root = document.documentElement;
    root.dataset.theme = themeObj.id;
    root.dataset.font = fontObj.id;
    root.dataset.textScale = current.textScale;

    if (schemeMeta) {
      schemeMeta.setAttribute('content', current.colorScheme === 'system' ? 'light dark' : current.colorScheme);
    }

    syncLinkTag('theme-stylesheet', themeObj.css);
    syncLinkTag('font-stylesheet', fontObj.css);

    const resolved = getResolvedScheme();
    if (themeColorMeta && themeObj.themeColor) {
      themeColorMeta.setAttribute('content', themeObj.themeColor[resolved] || '#242422');
    }

    // Update synchronous FOUC-free boot cache (consumed by theme-init.js without hardcoded lists)
    writeLocal(KEYS.scheme, current.colorScheme === 'system' ? null : current.colorScheme);
    writeLocal(KEYS.theme, themeObj.id);
    writeLocal(KEYS.font, fontObj.id);
    if (hasExplicitScale) {
      writeLocal(KEYS.scale, current.textScale);
    }
    writeLocal(KEYS.themeCss, themeObj.css || null);
    writeLocal(KEYS.fontCss, fontObj.css || null);
    writeLocal(KEYS.themeColorLight, themeObj.themeColor?.light || null);
    writeLocal(KEYS.themeColorDark, themeObj.themeColor?.dark || null);

    renderSettingsState();
  }

  function renderSettingsState() {
    if (els.schemeSystemLabel) {
      els.schemeSystemLabel.textContent = getSystemScheme() === 'dark' ? 'System (Dunkel)' : 'System (Hell)';
    }
    if (els.schemeSegmented) {
      for (const btn of els.schemeSegmented.querySelectorAll('.seg-btn')) {
        btn.setAttribute('aria-checked', String(btn.dataset.scheme === current.colorScheme));
      }
    }
    if (els.scaleSegmented) {
      for (const btn of els.scaleSegmented.querySelectorAll('.seg-btn')) {
        btn.setAttribute('aria-checked', String(btn.dataset.scale === current.textScale));
      }
    }
    if (els.themeGrid) {
      const focusedThemeId =
        document.activeElement instanceof HTMLElement && els.themeGrid.contains(document.activeElement)
          ? document.activeElement.dataset.themeId || null
          : null;
      const resolved = getResolvedScheme();
      const frag = document.createDocumentFragment();
      for (const t of registry.themes) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'theme-card';
        card.setAttribute('role', 'radio');
        card.setAttribute('aria-checked', String(t.id === current.theme));
        card.dataset.themeId = t.id;

        const top = document.createElement('div');
        top.className = 'theme-card-top';
        const name = document.createElement('span');
        name.className = 'theme-card-name';
        name.textContent = t.name;
        top.appendChild(name);

        const swatches = document.createElement('span');
        swatches.className = 'theme-swatches';
        swatches.setAttribute('aria-hidden', 'true');
        const cols = (t.swatches && (t.swatches[resolved] || t.swatches.dark)) || [];
        for (const hex of cols) {
          const dot = document.createElement('span');
          dot.className = 'theme-swatch';
          dot.style.background = hex;
          swatches.appendChild(dot);
        }
        top.appendChild(swatches);
        card.appendChild(top);

        const desc = document.createElement('span');
        desc.className = 'theme-card-desc';
        desc.textContent = t.description || '';
        card.appendChild(desc);

        card.addEventListener('click', () => void setSyncedPref({ theme: t.id }));
        frag.appendChild(card);
      }
      els.themeGrid.replaceChildren(frag);
      syncRadioGroupTabindex(els.themeGrid);
      if (focusedThemeId) {
        const nextCard = els.themeGrid.querySelector(`[data-theme-id="${CSS.escape(focusedThemeId)}"]`);
        if (nextCard instanceof HTMLElement) nextCard.focus({ preventScroll: true });
      }
    }
    if (els.fontGrid) {
      const focusedFontId =
        document.activeElement instanceof HTMLElement && els.fontGrid.contains(document.activeElement)
          ? document.activeElement.dataset.fontId || null
          : null;
      const frag = document.createDocumentFragment();
      let lastCategory = null;
      for (const f of registry.fonts) {
        if (f.category && f.category !== lastCategory) {
          const heading = document.createElement('div');
          heading.className = 'font-group-label';
          heading.textContent = f.category;
          frag.appendChild(heading);
          lastCategory = f.category;
        }
        const opt = document.createElement('button');
        opt.type = 'button';
        opt.className = 'font-option';
        opt.setAttribute('role', 'radio');
        opt.setAttribute('aria-checked', String(f.id === current.font));
        opt.dataset.fontId = f.id;

        const meta = document.createElement('span');
        meta.className = 'font-option-meta';
        const name = document.createElement('span');
        name.className = 'font-option-name';
        name.textContent = f.name;
        const desc = document.createElement('span');
        desc.className = 'font-option-desc';
        desc.textContent = f.description || '';
        meta.appendChild(name);
        meta.appendChild(desc);

        const sample = document.createElement('span');
        sample.className = 'font-option-sample';
        sample.textContent = 'Aa Bb 123';
        if (f.chatStack) sample.style.fontFamily = f.chatStack;

        opt.appendChild(meta);
        opt.appendChild(sample);
        opt.addEventListener('click', () => void setSyncedPref({ font: f.id }));
        frag.appendChild(opt);
      }
      els.fontGrid.replaceChildren(frag);
      syncRadioGroupTabindex(els.fontGrid);
      if (focusedFontId) {
        const nextOpt = els.fontGrid.querySelector(`[data-font-id="${CSS.escape(focusedFontId)}"]`);
        if (nextOpt instanceof HTMLElement) nextOpt.focus({ preventScroll: true });
      }
    }
    syncRadioGroupTabindex(els.schemeSegmented);
    syncRadioGroupTabindex(els.scaleSegmented);
    if (els.appearanceThemesCount) {
      els.appearanceThemesCount.textContent = `(${registry.themes.length})`;
    }
    if (els.appearanceFontsCount) {
      els.appearanceFontsCount.textContent = `(${registry.fonts.length})`;
    }
    settingsNav?.updateOverviewSubtitles({
      scheme: current.colorScheme,
      resolvedScheme: getResolvedScheme(),
      themeName: findTheme(current.theme)?.name || 'Threema',
      fontName: findFont(current.font)?.name || 'System',
    });
  }

  async function patchUserPrefs(patch) {
    if (!state.authenticated || !patch || typeof patch !== 'object') return;
    try {
      const res = await apiFetch('/v1/ui-prefs', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data.revision === 'number' && data.revision > current.revision) {
          current.revision = data.revision;
        }
      }
    } catch {
      // Offline or transient failure: local boot cache keeps UI consistent
    }
  }

  async function setSyncedPref(patch) {
    if (patch.theme) current.theme = patch.theme;
    if (patch.font) current.font = patch.font;
    if (patch.colorScheme) current.colorScheme = patch.colorScheme;
    applyDom();
    await patchUserPrefs({
      theme: current.theme,
      font: current.font,
      colorScheme: current.colorScheme,
    });
  }

  function applyRemote(payload) {
    if (!payload || typeof payload !== 'object') return;
    const rev = typeof payload.revision === 'number' ? payload.revision : 0;
    if (rev > 0 && rev < current.revision) return;
    if (rev > 0) current.revision = rev;
    if (typeof payload.theme === 'string' && registry.themes.some((t) => t.id === payload.theme)) {
      current.theme = payload.theme;
    }
    if (typeof payload.font === 'string' && registry.fonts.some((f) => f.id === payload.font)) {
      current.font = payload.font;
    }
    if (payload.colorScheme === 'system' || payload.colorScheme === 'light' || payload.colorScheme === 'dark') {
      current.colorScheme = payload.colorScheme;
    }
    if (typeof payload.dictationProvider === 'string' && payload.dictationProvider.trim()) {
      dictation.setPreferredProvider(payload.dictationProvider.trim());
    }
    if (payload.dictationLanguage === 'auto' || payload.dictationLanguage === 'de' || payload.dictationLanguage === 'en') {
      dictation.setPreferredLanguage(payload.dictationLanguage);
    }
    if (payload.dictationCleanup === 'clean' || payload.dictationCleanup === 'verbatim') {
      dictation.setPreferredCleanup(payload.dictationCleanup);
    }
    if (typeof payload.linkPreviewEnabled === 'boolean') {
      writeLinkPreviewEnabled(payload.linkPreviewEnabled);
    }
    if (typeof payload.cleanLinksOnPaste === 'boolean') {
      writeCleanLinksOnPaste(payload.cleanLinksOnPaste);
    }
    if (typeof payload.wordPredictEnabled === 'boolean') {
      writeWordPredictEnabled(payload.wordPredictEnabled);
    }
    if (
      payload.wordPredictSensitivity === 'conservative' ||
      payload.wordPredictSensitivity === 'balanced' ||
      payload.wordPredictSensitivity === 'active'
    ) {
      writeWordPredictSensitivity(payload.wordPredictSensitivity);
    }
    if (payload.wordPredictReplyBackend === 'agy' || payload.wordPredictReplyBackend === 'local') {
      writeWordPredictReplyBackend(payload.wordPredictReplyBackend);
    }
    applyDom();
  }

  async function loadRegistry() {
    try {
      const res = await fetch(`/themes/registry.json?v=${ASSET_V}`, { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.themes) && Array.isArray(data.fonts)) {
          registry = data;
        }
      }
    } catch {
      // Keep fallback registry
    }
    applyDom();
  }

  async function syncFromServer() {
    if (!state.authenticated) return;
    await registryReady;
    try {
      const res = await apiFetch('/v1/ui-prefs');
      if (res.ok) {
        const data = await res.json();
        applyRemote(data);
      }
    } catch {
      // Offline — local cache remains active
    }
  }

  // Responsive Settings Navigation (Desktop 2-Pane Split / Mobile Master-Detail + Account Dirty-Guard)
  const CATEGORY_TITLES = {
    appearance: 'Darstellung',
    input: 'Eingabe & Diktat',
    account: 'Konto & Privatsphäre',
    app: 'App & Gerät',
  };
  const VALID_CATEGORIES = new Set(Object.keys(CATEGORY_TITLES));
  const mobileSettingsQuery = window.matchMedia?.('(max-width: 720px)');

  settingsNav = (function createSettingsNavController() {
    let viewport = mobileSettingsQuery?.matches ? 'mobile' : 'desktop';
    let depth = viewport === 'mobile' ? 'list' : 'detail';
    let category = 'appearance';
    let appearanceTab = 'themes';
    let discardOpen = false;
    let pendingAction = null;
    let backDepth = 0;
    let closingFromPopstate = false;
    let lastAppearanceMeta = null;

    function isDirty() {
      return Boolean(manageDialogs.isAccountDirty?.());
    }

    function updateOverviewSubtitles(appearanceMeta) {
      if (appearanceMeta) lastAppearanceMeta = appearanceMeta;
      if (els.settingsSubAppearance && lastAppearanceMeta) {
        const modeLabel =
          lastAppearanceMeta.scheme === 'system'
            ? lastAppearanceMeta.resolvedScheme === 'dark'
              ? 'System (Dunkel)'
              : 'System (Hell)'
            : lastAppearanceMeta.scheme === 'dark'
              ? 'Dunkel'
              : 'Hell';
        els.settingsSubAppearance.textContent = `${lastAppearanceMeta.themeName} · ${modeLabel} · ${lastAppearanceMeta.fontName}`;
      }
      if (els.settingsSubInput) {
        const parts = [];
        const dictBadge = els.dictationSettingsBadge?.textContent?.trim() || '';
        if (dictBadge.startsWith('Bereit')) {
          parts.push(dictBadge.replace(/^Bereit\s*·\s*/, ''));
        } else if (dictBadge) {
          parts.push('Diktat aus');
        }
        parts.push(state.wordPredictEnabled ? 'Vorschläge ein' : 'Vorschläge aus');
        els.settingsSubInput.textContent = parts.join(' · ');
      }
      if (els.settingsSubAccount) {
        els.settingsSubAccount.textContent = manageDialogs.getAccountSummary?.() || 'Threema-ID & Datenschutz';
      }
      if (els.settingsSubApp) {
        if (isDesktopAppHost()) {
          els.settingsSubApp.textContent = 'Desktop-App · Sitzung';
        } else {
          const notifOn =
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted' &&
            document.querySelector('#web-notif-segmented .seg-btn[data-web-notif="on"]')?.getAttribute('aria-checked') === 'true';
          els.settingsSubApp.textContent = notifOn ? 'Benachrichtigungen ein' : 'Benachrichtigungen aus';
        }
      }
    }

    function syncDom() {
      const dlg = els.settingsDialog;
      if (!dlg) return;
      const dirty = isDirty();
      dlg.dataset.settingsViewport = viewport;
      dlg.dataset.settingsDepth = viewport === 'desktop' ? 'detail' : depth;
      dlg.dataset.settingsCategory = category;
      dlg.dataset.appearanceTab = appearanceTab;
      dlg.dataset.accountDirty = String(dirty);
      dlg.dataset.discardOpen = String(discardOpen);
      dlg.setAttribute('closedby', dirty ? 'closerequest' : 'any');

      const showMobileBack = viewport === 'mobile' && depth === 'detail';
      if (els.settingsBack) {
        els.settingsBack.hidden = !showMobileBack;
      }
      if (els.settingsTitle) {
        els.settingsTitle.textContent = showMobileBack ? CATEGORY_TITLES[category] || 'Einstellungen' : 'Einstellungen';
      }
      if (els.settingsAccountDirtyDot) {
        els.settingsAccountDirtyDot.hidden = !dirty;
      }
      if (els.settingsDiscardBar) {
        els.settingsDiscardBar.hidden = !discardOpen;
      }

      if (els.settingsNav) {
        for (const btn of els.settingsNav.querySelectorAll('.settings-nav-item')) {
          const isActive = btn.dataset.settingsNav === category;
          if (viewport === 'desktop' && isActive) {
            btn.setAttribute('aria-current', 'page');
          } else {
            btn.removeAttribute('aria-current');
          }
        }
      }

      if (els.settingsDetail) {
        for (const pane of els.settingsDetail.querySelectorAll('.settings-pane')) {
          pane.hidden = pane.dataset.settingsPane !== category;
        }
      }

      if (els.appearanceTabThemes && els.appearanceTabFonts) {
        const themesActive = appearanceTab === 'themes';
        els.appearanceTabThemes.setAttribute('aria-selected', String(themesActive));
        els.appearanceTabThemes.tabIndex = themesActive ? 0 : -1;
        els.appearanceTabFonts.setAttribute('aria-selected', String(!themesActive));
        els.appearanceTabFonts.tabIndex = themesActive ? -1 : 0;
      }
      if (els.appearancePanelThemes) {
        els.appearancePanelThemes.hidden = appearanceTab !== 'themes';
      }
      if (els.appearancePanelFonts) {
        els.appearancePanelFonts.hidden = appearanceTab !== 'fonts';
      }
    }

    function clearDiscard() {
      discardOpen = false;
      pendingAction = null;
    }

    function openDiscardPrompt(action) {
      pendingAction = action;
      discardOpen = true;
      syncDom();
      els.settingsDiscardCancel?.focus();
    }

    function executeAction(action) {
      if (!action) return;
      if (action.type === 'category') {
        const target = action.category;
        if (!VALID_CATEGORIES.has(target)) return;
        const wasList = viewport === 'mobile' && depth === 'list';
        category = target;
        depth = 'detail';
        if (wasList && backDepth === 1) {
          backDepth = 2;
          history.pushState({ view: 'settings', depth: 2, category, chatId: state.activeChatId, navSession: NAV_SESSION_ID }, '', `#settings-${category}`);
        }
        syncDom();
        if (els.settingsDetail) els.settingsDetail.scrollTop = 0;
        if (wasList) els.settingsBack?.focus();
        return;
      }
      if (action.type === 'mobile-back') {
        if (viewport !== 'mobile' || depth !== 'detail') return;
        const prevCat = category;
        depth = 'list';
        syncDom();
        if (history.state?.view === 'settings' && history.state?.depth === 2) {
          backDepth = 1;
          history.back();
        } else {
          backDepth = Math.min(backDepth, 1);
        }
        els.settingsNav?.querySelector(`.settings-nav-item[data-settings-nav="${prevCat}"]`)?.focus();
        return;
      }
      if (action.type === 'close') {
        if (els.settingsDialog?.open) {
          els.settingsDialog.close();
        }
      }
    }

    function guardOrRun(action) {
      const leavingDirtyAccount =
        isDirty() &&
        category === 'account' &&
        (action.type === 'close' ||
          action.type === 'mobile-back' ||
          (action.type === 'category' && action.category !== 'account'));
      if (leavingDirtyAccount) {
        openDiscardPrompt(action);
        return;
      }
      clearDiscard();
      executeAction(action);
    }

    function open() {
      viewport = mobileSettingsQuery?.matches ? 'mobile' : 'desktop';
      depth = viewport === 'mobile' ? 'list' : 'detail';
      clearDiscard();
      updateOverviewSubtitles();
      syncDom();
      if (!els.settingsDialog.open) {
        if (history.state?.view !== 'settings') {
          history.pushState({ view: 'settings', depth: 1, chatId: state.activeChatId, navSession: NAV_SESSION_ID }, '', '#settings');
        }
        backDepth = 1;
        els.settingsDialog.showModal();
      }
    }

    function setAppearanceTab(tab) {
      if (tab !== 'themes' && tab !== 'fonts') return;
      appearanceTab = tab;
      syncDom();
    }

    function handlePopstate(histState) {
      if (!els.settingsDialog?.open) return;
      if (isDirty()) {
        // Re-push history entry so browser Back cannot silently discard unsaved edits
        if (viewport === 'mobile' && depth === 'detail') {
          backDepth = 2;
          history.pushState({ view: 'settings', depth: 2, category, chatId: state.activeChatId, navSession: NAV_SESSION_ID }, '', `#settings-${category}`);
          openDiscardPrompt({ type: 'mobile-back' });
        } else {
          backDepth = 1;
          history.pushState({ view: 'settings', depth: 1, chatId: state.activeChatId, navSession: NAV_SESSION_ID }, '', '#settings');
          openDiscardPrompt({ type: 'close' });
        }
        return;
      }
      if (histState?.view === 'settings' && histState?.depth === 1) {
        clearDiscard();
        if (viewport === 'mobile' && depth === 'detail') {
          const prevCat = category;
          depth = 'list';
          syncDom();
          els.settingsNav?.querySelector(`.settings-nav-item[data-settings-nav="${prevCat}"]`)?.focus();
        }
        backDepth = 1;
        return;
      }
      closingFromPopstate = true;
      backDepth = 0;
      els.settingsDialog.close();
      closingFromPopstate = false;
    }

    function closeWithoutHistoryPop() {
      const popped = backDepth;
      closingFromPopstate = true;
      backDepth = 0;
      clearDiscard();
      if (els.settingsDialog?.open) {
        els.settingsDialog.close();
      }
      closingFromPopstate = false;
      return popped;
    }

    function handleDialogClose() {
      els.settingsDialog.returnValue = '';
      clearDiscard();
      const pendingPop = !closingFromPopstate ? backDepth : 0;
      backDepth = 0;
      syncDom();
      if (pendingPop > 0 && history.state?.view === 'settings') {
        history.go(-pendingPop);
      }
    }

    function handleViewportChange() {
      const nextViewport = mobileSettingsQuery?.matches ? 'mobile' : 'desktop';
      if (nextViewport === viewport) return;
      viewport = nextViewport;
      if (els.settingsDialog?.open) {
        if (viewport === 'desktop') {
          depth = 'detail';
        } else {
          // Desktop -> Mobile preserves active category and any unsaved edits
          depth = 'detail';
          if (backDepth === 1) {
            backDepth = 2;
            history.pushState({ view: 'settings', depth: 2, category, chatId: state.activeChatId, navSession: NAV_SESSION_ID }, '', `#settings-${category}`);
          }
        }
      } else {
        depth = viewport === 'mobile' ? 'list' : 'detail';
      }
      syncDom();
    }

    mobileSettingsQuery?.addEventListener('change', handleViewportChange);
    window.addEventListener('resize', handleViewportChange);

    els.settingsNav?.addEventListener('click', (ev) => {
      const btn = ev.target.closest?.('.settings-nav-item');
      const target = btn?.dataset?.settingsNav;
      if (target && VALID_CATEGORIES.has(target)) {
        guardOrRun({ type: 'category', category: target });
      }
    });

    els.settingsBack?.addEventListener('click', () => {
      guardOrRun({ type: 'mobile-back' });
    });

    els.settingsClose?.addEventListener('click', () => {
      guardOrRun({ type: 'close' });
    });

    els.settingsNavLogout?.addEventListener('click', () => {
      els.logoutBtn?.click();
    });

    els.settingsDiscardCancel?.addEventListener('click', () => {
      clearDiscard();
      syncDom();
    });

    els.settingsDiscardConfirm?.addEventListener('click', () => {
      const action = pendingAction;
      clearDiscard();
      manageDialogs.resetAccountDraft?.();
      syncDom();
      executeAction(action);
    });

    els.settingsDialog?.addEventListener('cancel', (ev) => {
      if (discardOpen) {
        ev.preventDefault();
        clearDiscard();
        syncDom();
        return;
      }
      if (els.dictationProviderForm && !els.dictationProviderForm.hidden) {
        ev.preventDefault();
        closeSttProviderForm();
        return;
      }
      if (isDirty()) {
        ev.preventDefault();
        openDiscardPrompt({ type: 'close' });
      }
    });

    els.settingsDialog?.addEventListener('close', handleDialogClose);

    els.appearanceTabs?.addEventListener('click', (ev) => {
      const btn = ev.target.closest?.('.settings-tab-btn');
      const tab = btn?.dataset?.appearanceTab;
      if (tab === 'themes' || tab === 'fonts') {
        setAppearanceTab(tab);
      }
    });

    els.appearanceTabs?.addEventListener('keydown', (ev) => {
      const tabs = [els.appearanceTabThemes, els.appearanceTabFonts].filter(Boolean);
      if (tabs.length < 2) return;
      const idx = tabs.indexOf(document.activeElement);
      if (idx === -1) return;
      let nextIdx = -1;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') nextIdx = (idx + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        const nextTab = tabs[nextIdx];
        setAppearanceTab(nextTab.dataset.appearanceTab);
        nextTab.focus();
      }
    });

    syncDom();

    return {
      open,
      handlePopstate,
      closeWithoutHistoryPop,
      setAppearanceTab,
      updateOverviewSubtitles,
      onAccountDirtyChange() {
        if (!isDirty() && discardOpen) {
          clearDiscard();
        }
        syncDom();
      },
    };
  })();

  // Wire UI listeners
  els.settingsBtn?.addEventListener('click', () => {
    void manageDialogs.loadAccountSettings();
    renderSettingsState();
    void dictation.refreshStatus(apiFetch);
    void wordPredict.refreshLocalStatus(apiFetch);
    renderLinkPreviewSetting();
    renderCleanLinksSetting();
    renderWordPredictSetting();
    settingsNav.open();
  });

  els.schemeSegmented?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('.seg-btn');
    const scheme = btn?.dataset?.scheme;
    if (scheme === 'system' || scheme === 'light' || scheme === 'dark') {
      void setSyncedPref({ colorScheme: scheme });
    }
  });

  els.scaleSegmented?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('.seg-btn');
    const scale = btn?.dataset?.scale;
    if (scale && VALID_SCALES.has(scale)) {
      hasExplicitScale = true;
      current.textScale = scale;
      applyDom();
    }
  });

  els.linkPreviewSegmented?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('.seg-btn');
    const pref = btn?.dataset?.linkPreview;
    if (pref === 'on' || pref === 'off') {
      const enabled = pref === 'on';
      writeLinkPreviewEnabled(enabled);
      void patchUserPrefs({ linkPreviewEnabled: enabled });
    }
  });

  els.cleanLinksSegmented?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('.seg-btn');
    const pref = btn?.dataset?.cleanLinks;
    if (pref === 'on' || pref === 'off') {
      const enabled = pref === 'on';
      writeCleanLinksOnPaste(enabled);
      void patchUserPrefs({ cleanLinksOnPaste: enabled });
    }
  });

  els.wordPredictSegmented?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('.seg-btn');
    const pref = btn?.dataset?.wordPredict;
    if (pref === 'on' || pref === 'off') {
      const enabled = pref === 'on';
      writeWordPredictEnabled(enabled);
      void patchUserPrefs({ wordPredictEnabled: enabled });
    }
  });

  els.wordPredictSensitivitySegmented?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('.seg-btn');
    const level = btn?.dataset?.wordPredictSensitivity;
    if (level === 'conservative' || level === 'balanced' || level === 'active') {
      writeWordPredictSensitivity(level);
      void patchUserPrefs({ wordPredictSensitivity: level });
    }
  });

  els.wordPredictReplyBackendSegmented?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('.seg-btn');
    const mode = btn?.dataset?.wordPredictReplyBackend;
    if (mode === 'local') {
      writeWordPredictReplyBackend(mode);
      void patchUserPrefs({ wordPredictReplyBackend: mode });
    }
  });

  els.wordPredictKpiReset?.addEventListener('click', () => {
    wordPredict.resetMetrics();
    renderWordPredictMetrics();
  });

  darkQuery?.addEventListener('change', () => applyDom());
  window.addEventListener('storage', (ev) => {
    if (ev.key === LINK_PREVIEW_PREF_KEY || ev.key === null) {
      state.linkPreviewEnabled = readLinkPreviewEnabled();
      if (!state.linkPreviewEnabled) clearPendingLinkPreview();
      renderLinkPreviewSetting();
    }
    if (ev.key === CLEAN_LINKS_PREF_KEY || ev.key === null) {
      state.cleanLinksOnPaste = readCleanLinksOnPaste();
      renderCleanLinksSetting();
    }
    if (
      ev.key === WORD_PREDICT_PREF_KEY ||
      ev.key === WORD_PREDICT_SENSITIVITY_KEY ||
      ev.key === WORD_PREDICT_REPLY_BACKEND_KEY ||
      ev.key === null
    ) {
      state.wordPredictEnabled = readWordPredictEnabled();
      state.wordPredictSensitivity = readWordPredictSensitivity();
      state.wordPredictReplyBackend = readWordPredictReplyBackend();
      wordPredict.setSensitivity(state.wordPredictSensitivity);
      wordPredict.setReplyBackend(state.wordPredictReplyBackend);
      if (!state.wordPredictEnabled) wordPredict.clear();
      renderWordPredictSetting();
    }
    if (ev.key === KEYS.scheme || ev.key === KEYS.theme || ev.key === KEYS.font || ev.key === KEYS.scale || ev.key === null) {
      hasExplicitScale = Boolean(readStoredScale());
      current.colorScheme = readLocalScheme();
      current.theme = readLocal(KEYS.theme, 'threema');
      current.font = readLocal(KEYS.font, 'system');
      current.textScale = readLocalScale();
      applyDom();
    }
  });

  const registryReady = loadRegistry();

  return { syncFromServer, applyRemote, patchUserPrefs };
})();

// Progressive-enhancement PWA install control (Web Install API + beforeinstallprompt fallback)
(function setupPwaInstall() {
  const btn = els.installBtn;
  if (!btn || isStandalonePwa() || isDesktopAppHost()) return;

  const supportsWebInstall = typeof Navigator.prototype.install === 'function';
  let deferredPrompt = null;

  if (supportsWebInstall) {
    btn.hidden = false;
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    if (!supportsWebInstall && !isStandalonePwa()) {
      btn.hidden = false;
    }
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    btn.hidden = true;
  });

  btn.addEventListener('click', async () => {
    if (btn.getAttribute('aria-disabled') === 'true') return;
    btn.setAttribute('aria-disabled', 'true');
    try {
      if (supportsWebInstall) {
        await navigator.install();
        btn.hidden = true;
      } else if (deferredPrompt) {
        const promptEvent = deferredPrompt;
        deferredPrompt = null;
        await promptEvent.prompt();
        await promptEvent.userChoice;
        if (!deferredPrompt) {
          btn.hidden = true;
        }
      }
    } catch {
      // User canceled or environment refused — leave install affordance available on next prompt
    } finally {
      btn.removeAttribute('aria-disabled');
    }
  });
})();

// Mobile composer overflow popover (+ menu keeps touch targets >= 44x44 px with >= 8px gaps)
if (els.composerMorePopover) {
  els.composerMorePopover.addEventListener('beforetoggle', (ev) => {
    if (ev.newState === 'open') {
      const voiceItem = els.composerMorePopover.querySelector('[data-composer-more="voice"]');
      if (voiceItem) voiceItem.hidden = Boolean(els.voiceRecordBtn?.hidden);
    }
  });
  els.composerMorePopover.addEventListener('click', (ev) => {
    const item = ev.target.closest?.('[data-composer-more]');
    if (!item) return;
    const action = item.dataset.composerMore;
    try {
      els.composerMorePopover.hidePopover();
    } catch {
      // ignore
    }
    if (action === 'attach') els.attachBtn?.click();
    else if (action === 'poll') els.pollBtn?.click();
    else if (action === 'emoji') els.emojiPickerBtn?.click();
    else if (action === 'voice') els.voiceRecordBtn?.click();
  });
}

// Synchronous draft & workspace flush on unload/pagehide/tab-hide (never lose unsent text or scroll across reload/tray-unload)
window.addEventListener('pagehide', () => {
  flushDraftsNow();
  workspaceMemory.flushNow();
});
window.addEventListener('beforeunload', () => {
  flushDraftsNow();
  workspaceMemory.flushNow();
});

// Visibility read sync + instant mobile resume reconnect
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushDraftsNow();
    workspaceMemory.flushNow();
    if (isCoarsePointer() && document.activeElement === els.composerInput) {
      els.composerInput.blur();
    }
    return;
  }
  if (document.visibilityState !== 'visible') {
    return;
  }
  if (!state.authenticated) {
    const bootSnap = sessionBoot.getState();
    if (bootSnap.phase === 'reconnecting' || (bootSnap.phase === 'booting' && bootSnap.view === 'reconnect_card')) {
      sessionBoot.retryNow({ resetBackoff: true, abortInFlight: true });
    }
    return;
  }
  if (!state.ws || (state.ws.readyState !== WebSocket.OPEN && state.ws.readyState !== WebSocket.CONNECTING)) {
    clearTimeout(state.wsReconnectTimer);
    state.wsRetryMs = 1000;
    connectEventsWs();
    void refreshConversations();
    if (state.activeChatId) {
      void loadMessages(state.activeChatId, {
        stickBottom: isNearBottom(els.messagesScroll),
        gen: state.fetchGen,
      });
    }
  }
  if (!state.activeChatId) {
    return;
  }
  const active = state.conversations.find((c) => c.chatId === state.activeChatId);
  if (active && Number(active.unreadCount) > 0) {
    active.unreadCount = 0;
    renderChatList();
    void apiFetch(`/v1/conversations/${encodeURIComponent(state.activeChatId)}/read`, { method: 'POST' })
      .then(() => refreshConversations())
      .catch(() => undefined);
  }
});

window.addEventListener('online', () => {
  if (!state.authenticated) {
    const bootSnap = sessionBoot.getState();
    if (bootSnap.phase === 'reconnecting' || (bootSnap.phase === 'booting' && bootSnap.view === 'reconnect_card')) {
      sessionBoot.retryNow({ resetBackoff: true, abortInFlight: true });
    }
    return;
  }
  void localOutbox.flushAll();
  if (!state.ws || (state.ws.readyState !== WebSocket.OPEN && state.ws.readyState !== WebSocket.CONNECTING)) {
    clearTimeout(state.wsReconnectTimer);
    state.wsRetryMs = 1000;
    connectEventsWs();
    void refreshConversations();
  }
});

updateComposerPlaceholder();

function renderBootView(snap) {
  if (!els.bootView) return;
  els.bootView.hidden = !snap.visible;
  els.bootView.dataset.phase = snap.phase;
  if (!snap.visible) return;
  if (els.bootProgress) {
    els.bootProgress.hidden = !snap.inFlight && snap.phase === 'reconnecting';
  }
  if (els.bootStatusText) {
    els.bootStatusText.textContent =
      snap.phase === 'reconnecting' && !snap.inFlight
        ? 'Server gerade nicht erreichbar'
        : 'Verbinde mit Threema-Server…';
  }
  if (els.bootDetailText) {
    els.bootDetailText.textContent = snap.lastReason
      ? describeTransientReason(snap.lastReason)
      : 'Sitzung bleibt gespeichert — kein erneuter Login nötig.';
  }
}

const sessionBoot = createSessionBootController({
  onAuthenticated: async (result) => {
    await enterApp(result.displayName);
  },
  onUnauthenticated: () => {
    showLogin();
  },
  onBootViewChange: (snap) => {
    renderBootView(snap);
  },
});

function renderShareTargetBanner() {
  const share = state.pendingShare;
  if (els.shareTargetBanner) {
    els.shareTargetBanner.hidden = !share;
  }
  if (els.shareTargetPreview) {
    if (share) {
      setEmojifiedText(els.shareTargetPreview, share.preview || share.composedText);
    } else {
      els.shareTargetPreview.replaceChildren();
    }
  }
  els.appView?.classList.toggle('is-share-picking', Boolean(share));
}

function clearPendingShare() {
  state.pendingShare = null;
  try {
    sessionStorage.removeItem(SHARE_STORAGE_KEY);
  } catch {
    // ignore storage restrictions
  }
  renderShareTargetBanner();
}

function loadPendingShareFromBoot() {
  const incoming = extractIncomingShareFromLocation(window.location);
  if (incoming) {
    state.pendingShare = incoming;
    try {
      sessionStorage.setItem(SHARE_STORAGE_KEY, JSON.stringify(incoming));
    } catch {
      // ignore storage restrictions
    }
    try {
      history.replaceState(null, '', '/');
    } catch {
      // ignore
    }
    return;
  }
  try {
    const raw = sessionStorage.getItem(SHARE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.composedText === 'string' && parsed.composedText.trim()) {
      state.pendingShare = {
        title: typeof parsed.title === 'string' ? parsed.title : '',
        text: typeof parsed.text === 'string' ? parsed.text : '',
        url: typeof parsed.url === 'string' ? parsed.url : '',
        composedText: parsed.composedText,
        preview: typeof parsed.preview === 'string' ? parsed.preview : parsed.composedText,
      };
    } else {
      sessionStorage.removeItem(SHARE_STORAGE_KEY);
    }
  } catch {
    // ignore corrupt/unavailable sessionStorage
  }
}

function consumePendingShareIntoComposer(chatId, conv) {
  const share = state.pendingShare;
  if (!share) return false;
  if (conv?.isLeft || conv?.isDisabled) {
    messageActions.showToast('In diesen Chat kann nicht gesendet werden — bitte anderen Chat wählen');
    return false;
  }
  clearPendingShare();

  const existingDraft = els.composerInput.value;
  let textToInsert = share.composedText;
  let cleanedResult = null;
  if (state.cleanLinksOnPaste && textToInsert) {
    cleanedResult = cleanLinksInText(textToInsert);
    if (cleanedResult.changed) {
      textToInsert = cleanedResult.text;
    }
  }

  const nextValue = mergeSharedTextIntoDraft(existingDraft, textToInsert);
  els.composerInput.value = nextValue;
  state.draftsByChat.set(chatId, nextValue);
  updateSendButtonState();

  if (state.linkPreviewEnabled && !state.pendingLinkPreview) {
    const sharedUrl = extractFirstHttpUrl(textToInsert);
    if (sharedUrl) {
      void requestLinkPreview(sharedUrl);
    }
  }

  if (cleanedResult?.changed) {
    const originalMerged = mergeSharedTextIntoDraft(existingDraft, share.composedText);
    const toastLabel =
      cleanedResult.cleanedCount === 1
        ? 'Tracking-Parameter aus Link entfernt'
        : `Tracking-Parameter aus ${cleanedResult.cleanedCount} Links entfernt`;
    messageActions.showToast(toastLabel, {
      actionLabel: 'Original',
      durationMs: 6000,
      onAction: () => {
        if (state.activeChatId !== chatId || els.composerInput.value !== nextValue) return;
        els.composerInput.value = originalMerged;
        state.draftsByChat.set(chatId, originalMerged);
        updateSendButtonState();
        const origUrl = extractFirstHttpUrl(share.composedText);
        if (state.linkPreviewEnabled && origUrl) {
          clearPendingLinkPreview();
          void requestLinkPreview(origUrl);
        }
      },
    });
  }
  return true;
}

els.shareTargetCancel?.addEventListener('click', () => {
  clearPendingShare();
});

document.addEventListener('keydown', (ev) => {
  if (
    ev.key === 'Escape' &&
    !ev.defaultPrevented &&
    state.authenticated &&
    state.pendingShare &&
    !document.querySelector('dialog[open], [popover]:popover-open')
  ) {
    clearPendingShare();
  }
});

loadPendingShareFromBoot();
registerServiceWorker();
sessionBoot.start();
