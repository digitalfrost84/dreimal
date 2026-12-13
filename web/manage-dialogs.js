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
  getActiveConversation,
  onConversationsMutated,
  onOpenChat,
  onCloseChat,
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
  const groupSubmitBtn = document.getElementById('new-group-submit');

  installDialogFallback(newDialog);
  const selectedNewGroupMembers = new Set();

  function setNewDialogTab(tab) {
    const isGroup = tab === 'group';
    if (newTabContact) {
      newTabContact.classList.toggle('is-active', !isGroup);
      newTabContact.setAttribute('aria-selected', String(!isGroup));
    }
    if (newTabGroup) {
      newTabGroup.classList.toggle('is-active', isGroup);
      newTabGroup.setAttribute('aria-selected', String(isGroup));
    }
    if (newContactPane) newContactPane.hidden = isGroup;
    if (newGroupPane) newGroupPane.hidden = !isGroup;
    if (isGroup) renderNewGroupMemberPicker();
  }

  function renderNewGroupMemberPicker() {
    if (!groupMembersList) return;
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
    const id = (contactIdInput?.value || '').trim().toUpperCase();
    if (contactIdInput) contactIdInput.value = id;
    if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(id)) {
      if (contactStatusEl) contactStatusEl.textContent = 'Bitte gültige 8-stellige Threema-ID eingeben.';
      return;
    }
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
    const identity = (contactIdInput?.value || '').trim().toUpperCase();
    if (!/^[A-Z0-9*][A-Z0-9]{7}$/.test(identity)) {
      if (contactStatusEl) contactStatusEl.textContent = 'Bitte gültige 8-stellige Threema-ID eingeben.';
      return;
    }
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
    if (!name) return;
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
        showToast?.(data?.error?.message || 'Gruppe konnte nicht erstellt werden');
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

  // ---------- 2. Manage Active Chat (Contact Edit / Block or Group Admin) ----------
  const manageBtn = document.getElementById('chat-manage-btn');
  const manageDialog = document.getElementById('manage-chat-dialog');
  const manageTitle = document.getElementById('manage-chat-title');
  const manageBody = document.getElementById('manage-chat-body');
  const manageCloseBtn = document.getElementById('manage-chat-close');

  installDialogFallback(manageDialog);
  manageCloseBtn?.addEventListener('click', () => manageDialog?.close());

  async function openManageChatDialog() {
    const conv = getActiveConversation?.();
    if (!conv || !manageDialog || !manageBody) return;
    if (manageTitle) {
      manageTitle.textContent = conv.type === 'group' ? 'Gruppe verwalten' : 'Kontakt verwalten';
    }
    const frag = document.createDocumentFragment();

    if (conv.type === 'contact') {
      const form = document.createElement('form');
      form.className = 'manage-form';

      const idInfo = document.createElement('div');
      idInfo.className = 'manage-id-row';
      idInfo.textContent = conv.identity ? `Threema-ID: ${conv.identity}` : conv.chatId;
      form.appendChild(idInfo);

      const firstLbl = document.createElement('label');
      firstLbl.className = 'poll-field-label';
      firstLbl.textContent = 'Vorname';
      const firstInput = document.createElement('input');
      firstInput.type = 'text';
      firstInput.id = 'manage-contact-first';
      firstInput.className = 'forward-search-input';
      firstInput.placeholder = 'Vorname';
      firstInput.value = conv.displayName || '';

      const lastLbl = document.createElement('label');
      lastLbl.className = 'poll-field-label';
      lastLbl.textContent = 'Nachname';
      const lastInput = document.createElement('input');
      lastInput.type = 'text';
      lastInput.id = 'manage-contact-last';
      lastInput.className = 'forward-search-input';
      lastInput.placeholder = 'Nachname (optional)';

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'action-btn action-btn-primary';
      saveBtn.textContent = 'Namen speichern';

      form.append(firstLbl, firstInput, lastLbl, lastInput, saveBtn);
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        saveBtn.disabled = true;
        try {
          const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/contact`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              firstName: firstInput.value.trim(),
              lastName: lastInput.value.trim(),
            }),
          });
          if (!res.ok) {
            showToast?.('Speichern fehlgeschlagen');
            return;
          }
          manageDialog.close();
          showToast?.('Kontakt aktualisiert');
          await onConversationsMutated?.();
        } finally {
          saveBtn.disabled = false;
        }
      });
      frag.appendChild(form);

      // Block / Unblock toggle using account privacy settings
      if (conv.identity) {
        const blockBtn = document.createElement('button');
        blockBtn.type = 'button';
        blockBtn.className = 'action-btn action-btn-danger';
        blockBtn.textContent = 'Kontakt blockieren / entblocken';
        blockBtn.addEventListener('click', async () => {
          blockBtn.disabled = true;
          try {
            const curRes = await apiFetch('/v1/threema-settings');
            if (!curRes.ok) {
              showToast?.('Privatsphäre-Einstellungen nicht verfügbar');
              return;
            }
            const cur = await curRes.json();
            const list = new Set(Array.isArray(cur.blockedIdentities) ? cur.blockedIdentities : []);
            const willBlock = !list.has(conv.identity);
            if (willBlock) list.add(conv.identity);
            else list.delete(conv.identity);
            const upd = await apiFetch('/v1/threema-settings', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ blockedIdentities: Array.from(list) }),
            });
            if (upd.ok) {
              showToast?.(willBlock ? `${conv.identity} blockiert` : `${conv.identity} entblockt`);
              manageDialog.close();
            }
          } finally {
            blockBtn.disabled = false;
          }
        });
        frag.appendChild(blockBtn);
      }
    } else if (conv.type === 'group') {
      // Rename group
      const renameForm = document.createElement('form');
      renameForm.className = 'manage-form';
      const nameLbl = document.createElement('label');
      nameLbl.className = 'poll-field-label';
      nameLbl.textContent = 'Gruppenname';
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.id = 'manage-group-name';
      nameInput.className = 'forward-search-input';
      nameInput.value = conv.displayName || '';
      nameInput.required = true;
      const renameBtn = document.createElement('button');
      renameBtn.type = 'submit';
      renameBtn.className = 'action-btn action-btn-primary';
      renameBtn.textContent = 'Gruppennamen speichern';
      renameForm.append(nameLbl, nameInput, renameBtn);
      renameForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const nextName = nameInput.value.trim();
        if (!nextName) return;
        renameBtn.disabled = true;
        try {
          const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/group`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: nextName }),
          });
          if (!res.ok) {
            showToast?.('Umbenennen fehlgeschlagen');
            return;
          }
          showToast?.('Gruppenname aktualisiert');
          manageDialog.close();
          await onConversationsMutated?.();
        } finally {
          renameBtn.disabled = false;
        }
      });
      frag.appendChild(renameForm);

      // Group danger zone: Leave / Disband / Delete
      const actions = document.createElement('div');
      actions.className = 'action-dialog-stack';

      const leaveBtn = document.createElement('button');
      leaveBtn.type = 'button';
      leaveBtn.className = 'action-btn action-btn-danger';
      leaveBtn.textContent = 'Gruppe verlassen';
      leaveBtn.addEventListener('click', async () => {
        leaveBtn.disabled = true;
        try {
          const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/group/leave`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ deleteAfter: false }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            showToast?.(err?.error?.message || 'Verlassen nicht möglich (bist du der Ersteller?)');
            return;
          }
          showToast?.('Gruppe verlassen');
          manageDialog.close();
          await onConversationsMutated?.();
        } finally {
          leaveBtn.disabled = false;
        }
      });

      const disbandBtn = document.createElement('button');
      disbandBtn.type = 'button';
      disbandBtn.className = 'action-btn action-btn-danger';
      disbandBtn.textContent = 'Gruppe auflösen (Ersteller)';
      disbandBtn.addEventListener('click', async () => {
        disbandBtn.disabled = true;
        try {
          const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/group/disband`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ deleteAfter: false }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            showToast?.(err?.error?.message || 'Nur der Gruppen-Ersteller kann auflösen');
            return;
          }
          showToast?.('Gruppe aufgelöst');
          manageDialog.close();
          await onConversationsMutated?.();
        } finally {
          disbandBtn.disabled = false;
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'action-btn';
      delBtn.textContent = 'Verlassene Gruppe entfernen';
      delBtn.addEventListener('click', async () => {
        delBtn.disabled = true;
        try {
          const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/group`, {
            method: 'DELETE',
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            showToast?.(err?.error?.message || 'Gruppe muss zuerst verlassen werden');
            return;
          }
          showToast?.('Gruppe entfernt');
          manageDialog.close();
          onCloseChat?.();
          await onConversationsMutated?.();
        } finally {
          delBtn.disabled = false;
        }
      });

      actions.append(leaveBtn, disbandBtn, delBtn);
      frag.appendChild(actions);
    }

    manageBody.replaceChildren(frag);
    if (!manageDialog.open) manageDialog.showModal();
  }

  manageBtn?.addEventListener('click', () => void openManageChatDialog());

  // ---------- 3. Threema Account / Privacy / Devices Settings Panel ----------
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
  const accSaveBtn = document.getElementById('threema-account-save-btn');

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
          currentAccountSettings = await res.json();
          renderBlockedList(currentAccountSettings.blockedIdentities || []);
          onAccountStateChange?.(currentAccountSettings);
          showToast?.(`${id} entblockt`);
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
        showToast?.('Threema-Einstellungen konnten nicht gespeichert werden');
        return;
      }
      currentAccountSettings = await res.json();
      renderAccountSettings(currentAccountSettings);
      showToast?.('Threema-Einstellungen gespeichert');
    } finally {
      accSaveBtn.disabled = false;
    }
  });

  return {
    openNewDialog,
    openManageChatDialog,
    loadAccountSettings,
    isAccountDirty: () => accountDirty,
    resetAccountDraft,
    getAccountSummary,
  };
}
