// Deep UI module for Threema 2.0 contact creation/editing, group creation/management,
// and Threema account/privacy/devices settings.
//
// Zero innerHTML — strict CSP + Trusted Types compliant.

import { setEmojifiedText } from './emoji-render.js';

function installDialogFallback(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!inside) dialog.close();
  });
}

export function createManageDialogsController({
  apiFetch,
  getConversations,
  onConversationsMutated,
  onOpenChat,
  showToast,
  onAccountDirtyChange,
  onAccountStateChange,
}) {
  // ---------- 1. New Contact / New Group Dialog ----------
  const newChatBtn = document.getElementById('new-chat-btn');
  const newDialog = document.getElementById('new-chat-dialog');
  const newCloseBtn = document.getElementById('new-chat-close');
  const newTabContact = document.getElementById('new-tab-contact');
  const newTabGroup = document.getElementById('new-tab-group');
  const newContactPane = document.getElementById('new-contact-pane');
  const newGroupPane = document.getElementById('new-group-pane');

  const contactIdInput = document.getElementById('new-contact-id');
  const contactLookupBtn = document.getElementById('new-contact-lookup-btn');
  const contactStatusEl = document.getElementById('new-contact-status');
  const contactFirstInput = document.getElementById('new-contact-first');
  const contactLastInput = document.getElementById('new-contact-last');
  const contactForm = document.getElementById('new-contact-form');
  const contactSubmitBtn = document.getElementById('new-contact-submit');

  const groupForm = document.getElementById('new-group-form');
  const groupNameInput = document.getElementById('new-group-name');
  const groupMemberSearch = document.getElementById('new-group-member-search');
  const groupMembersList = document.getElementById('new-group-members-list');
  const groupErrorEl = document.getElementById('new-group-error');
  const groupSubmitBtn = document.getElementById('new-group-submit');

  function setGroupError(msg, focusField = false) {
    if (groupNameInput) {
      groupNameInput.setAttribute('aria-invalid', msg ? 'true' : 'false');
      if (msg && groupErrorEl?.id) groupNameInput.setAttribute('aria-describedby', groupErrorEl.id);
      else groupNameInput.removeAttribute('aria-describedby');
    }
    if (!groupErrorEl) {
      if (msg) showToast?.(msg);
      return;
    }
    groupErrorEl.textContent = msg || '';
    groupErrorEl.hidden = !msg;
    if (focusField) groupNameInput?.focus();
  }

  function setContactInvalid(isInvalid) {
    if (!contactIdInput) return;
    contactIdInput.setAttribute('aria-invalid', isInvalid ? 'true' : 'false');
    if (isInvalid && contactStatusEl?.id) contactIdInput.setAttribute('aria-describedby', contactStatusEl.id);
    else contactIdInput.removeAttribute('aria-describedby');
  }

  groupNameInput?.addEventListener('input', () => {
    if (groupErrorEl && !groupErrorEl.hidden) setGroupError('');
  });
  contactIdInput?.addEventListener('input', () => {
    setContactInvalid(false);
  });

  installDialogFallback(newDialog);
  const selectedNewGroupMembers = new Set();

  function normalizeThreemaId(raw) {
    let s = String(raw || '').trim();
    // Accept pasted Threema links (https://threema.id/JSUF7EHX) and formatting quirks (spaces, hyphens)
    const urlMatch = s.match(/threema\.id\/([A-Za-z0-9*-]+)/i);
    if (urlMatch) s = urlMatch[1];
    return s.replace(/[\s-]+/g, '').toUpperCase();
  }

  function setNewDialogTab(tab, { focus = false } = {}) {
    const isGroup = tab === 'group';
    if (newTabContact) {
      newTabContact.classList.toggle('is-active', !isGroup);
      newTabContact.setAttribute('aria-selected', String(!isGroup));
      newTabContact.tabIndex = isGroup ? -1 : 0;
    }
    if (newTabGroup) {
      newTabGroup.classList.toggle('is-active', isGroup);
      newTabGroup.setAttribute('aria-selected', String(isGroup));
      newTabGroup.tabIndex = isGroup ? 0 : -1;
    }
    if (newContactPane) newContactPane.hidden = isGroup;
    if (newGroupPane) newGroupPane.hidden = !isGroup;
    if (isGroup) renderNewGroupMemberPicker();
    if (focus) {
      (isGroup ? newTabGroup : newTabContact)?.focus({ preventScroll: true });
    }
  }

  const newTabList = newTabContact?.closest('[role="tablist"]');
  newTabList?.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft' || ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault();
      const currentlyGroup = newTabGroup?.getAttribute('aria-selected') === 'true';
      if (ev.key === 'Home') setNewDialogTab('contact', { focus: true });
      else if (ev.key === 'End') setNewDialogTab('group', { focus: true });
      else setNewDialogTab(currentlyGroup ? 'contact' : 'group', { focus: true });
    }
  });

  function renderNewGroupMemberPicker() {
    if (!groupMembersList) return;
    const focusedId =
      document.activeElement instanceof HTMLElement && groupMembersList.contains(document.activeElement)
        ? document.activeElement.dataset.identity || null
        : null;
    const q = (groupMemberSearch?.value || '').trim().toLowerCase();
    const contacts = (getConversations?.() || []).filter((c) => c.type === 'contact' && c.identity);
    const filtered = q
      ? contacts.filter(
          (c) =>
            (c.displayName || '').toLowerCase().includes(q) ||
            (c.identity || '').toLowerCase().includes(q),
        )
      : contacts;

    const frag = document.createDocumentFragment();
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'forward-empty';
      empty.textContent = 'Keine Kontakte gefunden.';
      frag.appendChild(empty);
    } else {
      for (const c of filtered) {
        const id = c.identity;
        const selected = selectedNewGroupMembers.has(id);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'forward-row' + (selected ? ' is-selected' : '');
        btn.setAttribute('aria-pressed', String(selected));
        btn.dataset.identity = id;

        const chk = document.createElement('span');
        chk.className = 'forward-check';
        chk.textContent = selected ? '✓' : '';

        const wrap = document.createElement('span');
        wrap.className = 'forward-name-wrap';
        const name = document.createElement('span');
        name.className = 'forward-name';
        setEmojifiedText(name, c.displayName || id);
        const sub = document.createElement('span');
        sub.className = 'forward-sub';
        sub.textContent = id;
        wrap.append(name, sub);

        btn.append(chk, wrap);
        btn.addEventListener('click', () => {
          if (selectedNewGroupMembers.has(id)) selectedNewGroupMembers.delete(id);
          else selectedNewGroupMembers.add(id);
          renderNewGroupMemberPicker();
        });
        frag.appendChild(btn);
      }
    }
    groupMembersList.replaceChildren(frag);
    if (focusedId) {
      const nextFocus = groupMembersList.querySelector(`[data-identity="${CSS.escape(focusedId)}"]`);
      if (nextFocus instanceof HTMLElement) nextFocus.focus({ preventScroll: true });
    }
  }

  function openNewDialog(defaultTab = 'contact') {
    if (!newDialog) return;
    selectedNewGroupMembers.clear();
    if (contactIdInput) contactIdInput.value = '';
    if (contactFirstInput) contactFirstInput.value = '';
    if (contactLastInput) contactLastInput.value = '';
    if (contactStatusEl) contactStatusEl.textContent = '';
    if (groupNameInput) groupNameInput.value = '';
    if (groupMemberSearch) groupMemberSearch.value = '';
    setNewDialogTab(defaultTab);
    if (!newDialog.open) newDialog.showModal();
    if (defaultTab === 'contact') contactIdInput?.focus();
    else groupNameInput?.focus();
  }

  newChatBtn?.addEventListener('click', () => openNewDialog('contact'));
  newCloseBtn?.addEventListener('click', () => newDialog?.close());
  newTabContact?.addEventListener('click', () => setNewDialogTab('contact'));
  newTabGroup?.addEventListener('click', () => setNewDialogTab('group'));
  groupMemberSearch?.addEventListener('input', () => renderNewGroupMemberPicker());

  contactLookupBtn?.addEventListener('click', async () => {
    const id = normalizeThreemaId(contactIdInput?.value);
    if (contactIdInput) contactIdInput.value = id;
    if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(id)) {
      if (contactStatusEl) contactStatusEl.textContent = 'Bitte gültige 8-stellige Threema-ID eingeben.';
      setContactInvalid(true);
      contactIdInput?.focus();
      return;
    }
    setContactInvalid(false);
    if (contactStatusEl) contactStatusEl.textContent = 'Prüfe ID…';
    try {
      const res = await apiFetch('/v1/contacts/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identity: id }),
      });
      if (!res.ok) {
        if (contactStatusEl) contactStatusEl.textContent = 'Nachschlagen fehlgeschlagen.';
        return;
      }
      const data = await res.json();
      const map = {
        new: '✓ ID gefunden — kann hinzugefügt werden.',
        'exists-direct': 'Kontakt existiert bereits.',
        'exists-in-group': 'Aus Gruppe bekannt — kann direkt als Kontakt gespeichert werden.',
        me: 'Das ist deine eigene Threema-ID.',
        invalid: 'Threema-ID nicht gefunden oder ungültig.',
      };
      if (contactStatusEl) contactStatusEl.textContent = map[data.status] || String(data.status);
    } catch {
      if (contactStatusEl) contactStatusEl.textContent = 'Verbindungsfehler beim Prüfen.';
    }
  });

  contactForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const identity = normalizeThreemaId(contactIdInput?.value);
    if (contactIdInput && identity) contactIdInput.value = identity;
    if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(identity)) {
      if (contactStatusEl) contactStatusEl.textContent = 'Bitte gültige 8-stellige Threema-ID eingeben.';
      setContactInvalid(true);
      contactIdInput?.focus();
      return;
    }
    setContactInvalid(false);
    if (contactSubmitBtn) contactSubmitBtn.disabled = true;
    try {
      const res = await apiFetch('/v1/contacts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identity,
          firstName: contactFirstInput?.value?.trim() || undefined,
          lastName: contactLastInput?.value?.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (contactStatusEl) contactStatusEl.textContent = data?.error?.message || 'Kontakt konnte nicht angelegt werden.';
        setContactInvalid(true);
        contactIdInput?.focus();
        return;
      }
      newDialog?.close();
      showToast?.('Kontakt gespeichert');
      await onConversationsMutated?.();
      if (data.chatId) await onOpenChat?.(data.chatId);
    } finally {
      if (contactSubmitBtn) contactSubmitBtn.disabled = false;
    }
  });

  groupForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = (groupNameInput?.value || '').trim();
    if (!name) {
      setGroupError('Bitte gib einen Gruppennamen ein.', true);
      return;
    }
    setGroupError('');
    if (groupSubmitBtn) groupSubmitBtn.disabled = true;
    try {
      const res = await apiFetch('/v1/groups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name,
          memberIdentities: Array.from(selectedNewGroupMembers),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setGroupError(data?.error?.message || 'Gruppe konnte nicht erstellt werden — bitte erneut versuchen.', true);
        return;
      }
      newDialog?.close();
      showToast?.('Gruppe erstellt');
      await onConversationsMutated?.();
      if (data.chatId) await onOpenChat?.(data.chatId);
    } finally {
      if (groupSubmitBtn) groupSubmitBtn.disabled = false;
    }
  });

  // ---------- 2. Threema Account / Privacy / Devices Settings Panel ----------
  const accSection = document.getElementById('threema-account-settings');
  const accUnavailable = document.getElementById('threema-account-unavailable');
  const accIdBadge = document.getElementById('threema-account-id-badge');
  const accNicknameInput = document.getElementById('threema-nickname-input');
  const accDeviceInput = document.getElementById('threema-device-input');
  const accReadReceipts = document.getElementById('threema-read-receipts');
  const accTypingInd = document.getElementById('threema-typing-indicator');
  const accBlockUnknown = document.getElementById('threema-block-unknown');
  const accBlockedList = document.getElementById('threema-blocked-list');
  const accDirtyHint = document.getElementById('threema-account-dirty-hint');
  const accErrorEl = document.getElementById('threema-account-error');
  const accSaveBtn = document.getElementById('threema-account-save-btn');

  function setAccountError(msg) {
    if (!accErrorEl) {
      if (msg) showToast?.(msg);
      return;
    }
    accErrorEl.textContent = msg || '';
    accErrorEl.hidden = !msg;
  }

  let currentAccountSettings = null;
  let accountSnapshot = null;
  let accountDirty = false;

  function readAccountFormValues() {
    return {
      nickname: accNicknameInput?.value ?? '',
      deviceName: accDeviceInput?.value ?? '',
      sendReadReceipts: Boolean(accReadReceipts?.checked),
      sendTypingIndicator: Boolean(accTypingInd?.checked),
      blockUnknown: Boolean(accBlockUnknown?.checked),
    };
  }

  function setAccountDirty(next) {
    const val = Boolean(next);
    if (accDirtyHint) accDirtyHint.hidden = !val;
    if (accountDirty === val) return;
    accountDirty = val;
    onAccountDirtyChange?.(accountDirty);
  }

  function recomputeAccountDirty() {
    if (!accountSnapshot || !accSection || accSection.hidden) {
      setAccountDirty(false);
      return;
    }
    const cur = readAccountFormValues();
    const dirty =
      cur.nickname !== accountSnapshot.nickname ||
      cur.deviceName !== accountSnapshot.deviceName ||
      cur.sendReadReceipts !== accountSnapshot.sendReadReceipts ||
      cur.sendTypingIndicator !== accountSnapshot.sendTypingIndicator ||
      cur.blockUnknown !== accountSnapshot.blockUnknown;
    setAccountDirty(dirty);
  }

  for (const el of [accNicknameInput, accDeviceInput]) {
    el?.addEventListener('input', recomputeAccountDirty);
  }
  for (const el of [accReadReceipts, accTypingInd, accBlockUnknown]) {
    el?.addEventListener('change', recomputeAccountDirty);
  }

  function renderBlockedList(identities) {
    if (!accBlockedList) return;
    if (!Array.isArray(identities) || identities.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'settings-hint';
      empty.textContent = 'Keine blockierten Threema-IDs';
      accBlockedList.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const id of identities) {
      const chip = document.createElement('span');
      chip.className = 'attachment-chip';
      const lbl = document.createElement('span');
      lbl.textContent = id;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'attachment-chip-rm';
      rm.title = `${id} entblocken`;
      rm.setAttribute('aria-label', `${id} entblocken`);
      rm.textContent = '×';
      rm.addEventListener('click', async () => {
        const next = identities.filter((x) => x !== id);
        const res = await apiFetch('/v1/threema-settings', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ blockedIdentities: next }),
        });
        if (res.ok) {
          setAccountError('');
          currentAccountSettings = await res.json();
          renderBlockedList(currentAccountSettings.blockedIdentities || []);
          onAccountStateChange?.(currentAccountSettings);
          showToast?.(`${id} entblockt`);
        } else {
          setAccountError(`${id} konnte nicht entblockt werden — bitte erneut versuchen.`);
        }
      });
      chip.append(lbl, rm);
      frag.appendChild(chip);
    }
    accBlockedList.replaceChildren(frag);
  }

  function renderAccountSettings(data) {
    if (!accSection || !data) return;
    accSection.hidden = false;
    if (accUnavailable) accUnavailable.hidden = true;
    if (accIdBadge) {
      const parts = [];
      if (data.identity) parts.push(`ID ${data.identity}`);
      if (data.d2mDeviceId) parts.push(`Gerät ${String(data.d2mDeviceId).slice(0, 8)}`);
      accIdBadge.textContent = parts.join(' · ') || 'Verbunden';
    }
    const snap = {
      nickname: data.nickname || '',
      deviceName: data.deviceName || '',
      sendReadReceipts: Boolean(data.sendReadReceipts),
      sendTypingIndicator: Boolean(data.sendTypingIndicator),
      blockUnknown: Boolean(data.blockUnknown),
    };
    if (accNicknameInput) accNicknameInput.value = snap.nickname;
    if (accDeviceInput) accDeviceInput.value = snap.deviceName;
    if (accReadReceipts) accReadReceipts.checked = snap.sendReadReceipts;
    if (accTypingInd) accTypingInd.checked = snap.sendTypingIndicator;
    if (accBlockUnknown) accBlockUnknown.checked = snap.blockUnknown;
    accountSnapshot = snap;
    setAccountDirty(false);
    renderBlockedList(data.blockedIdentities || []);
    onAccountStateChange?.(data);
  }

  async function loadAccountSettings() {
    if (!accSection) return;
    try {
      const res = await apiFetch('/v1/threema-settings');
      if (!res.ok) {
        accSection.hidden = true;
        if (accUnavailable) accUnavailable.hidden = false;
        accountSnapshot = null;
        setAccountDirty(false);
        onAccountStateChange?.(null);
        return;
      }
      currentAccountSettings = await res.json();
      renderAccountSettings(currentAccountSettings);
    } catch {
      accSection.hidden = true;
      if (accUnavailable) accUnavailable.hidden = false;
      accountSnapshot = null;
      setAccountDirty(false);
      onAccountStateChange?.(null);
    }
  }

  function resetAccountDraft() {
    if (currentAccountSettings) {
      renderAccountSettings(currentAccountSettings);
    } else {
      accountSnapshot = null;
      setAccountDirty(false);
    }
  }

  function getAccountSummary() {
    if (!currentAccountSettings) return 'Threema-ID & Datenschutz';
    const parts = [];
    if (currentAccountSettings.nickname) parts.push(currentAccountSettings.nickname);
    if (currentAccountSettings.identity) parts.push(currentAccountSettings.identity);
    return parts.join(' · ') || 'Verbunden';
  }

  accSaveBtn?.addEventListener('click', async () => {
    if (!accSaveBtn) return;
    setAccountError('');
    accSaveBtn.disabled = true;
    try {
      const patch = {
        nickname: accNicknameInput?.value ?? '',
        ...(accDeviceInput?.value?.trim() ? { deviceName: accDeviceInput.value.trim() } : {}),
        sendReadReceipts: Boolean(accReadReceipts?.checked),
        sendTypingIndicator: Boolean(accTypingInd?.checked),
        blockUnknown: Boolean(accBlockUnknown?.checked),
      };
      const res = await apiFetch('/v1/threema-settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        setAccountError('Threema-Einstellungen konnten nicht gespeichert werden — bitte erneut versuchen.');
        return;
      }
      currentAccountSettings = await res.json();
      renderAccountSettings(currentAccountSettings);
      showToast?.('Threema-Einstellungen gespeichert');
    } catch {
      setAccountError('Verbindung zum Server fehlgeschlagen — Einstellungen wurden nicht gespeichert.');
    } finally {
      accSaveBtn.disabled = false;
    }
  });

  return {
    openNewDialog,
    loadAccountSettings,
    isAccountDirty: () => accountDirty,
    resetAccountDraft,
    getAccountSummary,
  };
}
