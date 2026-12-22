/* global localStorage, performance, document, window, indexedDB, Blob, URL, TextEncoder, confirm, FileReader, fetch, AbortSignal, getComputedStyle, setInterval, clearInterval, crypto, matchMedia, AbortController, setTimeout, clearTimeout, navigator */
import * as cmd from '../server/commands.mjs';
import * as routing from '../server/routing.mjs';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';

const screenshotMarkerText = '[image attached]';

export function isScreenshotMarker(row) {
  return (
    typeof row.id === 'string' &&
    !!row.id &&
    row.kind === 'chat' &&
    row.assistant === false &&
    row.presentation === 'screenshot' &&
    typeof row.text === 'string' &&
    (row.text === screenshotMarkerText || row.text.endsWith('\n' + screenshotMarkerText))
  );
}

export function createIrc(board, history, selectRoom) {
  const localNick = 'rob';
  let currentChannel = localStorage.getItem('pi_troutline_channel') || 'lobby';
  let plainView = localStorage.getItem('pi_troutline_view') === 'plain';
  let channels = [];
  let closedRooms = [];
  let cwdLookup;
  const offersCwdSuggestions = board.cwds.value.length > 0;
  const openArgsPrefix = cmd.OPEN_ARGS_PREFIX;
  const validOpenCwdName = cmd.validOpenCwdName;
  let controlToken, logRoomId;
  let disconnected = false,
    reconciling = false;
  const drafts = new Map();
  const localPrompts = new Map();
  const ordinarySends = new Map();
  const sentPromptHistory = [];
  let promptBrowse;
  const addressPrompt = routing.addressPrompt;
  const compactNick = cmd.compactNick;
  const exportArgs = cmd.exportArgs;
  const isPlainPrompt = routing.isPlainPrompt;
  const noticePrompt = cmd.noticePrompt;
  const noticeRoomHelp = cmd.NOTICE_ROOM_HELP;
  const noticeStale =
    'The room roster changed. Check the recipients, then clear and rewrite /notice.';
  const quotePrompt = cmd.quotePrompt;
  function startupClock(startup, previous) {
    if (!startup) return;
    const { id, nick, elapsedMs } = startup;
    const startedAt = performance.now() - elapsedMs;
    // A delayed sample must not move the same launch's clock backwards.
    return {
      id,
      nick,
      startedAt:
        previous && previous.id === id ? Math.min(previous.startedAt, startedAt) : startedAt,
    };
  }
  function setChannels(list) {
    cwdLookup = undefined;
    const previous = new Map(channels.map((ch) => [ch.name, ch.startup]));
    list = list.map((ch) => ({ ...ch, startup: startupClock(ch.startup, previous.get(ch.name)) }));
    closedRooms = list.filter((c) => c.closed);
    channels = list.filter((c) => !c.closed);
    for (const [name, cached] of historyCache) {
      const room = channels.find((c) => c.name === name);
      if (!room || !sameHistoryFence(room, cached)) historyCache.delete(name);
    }
    rosterNeedsRefresh = false;
    renderQueuedPrompts();
    if (logChannel === 'lobby' && currentChannel === 'lobby') renderLocalPrompts();
  }
  function currentRoom() {
    return channels.find((c) => c.name === currentChannel);
  }
  function memberTarget(room, member) {
    return {
      ...member,
      type: member?.attached ? 'attached' : 'owned',
      name: room.name,
      nick: member?.nick,
      memberId: member?.id,
      roomId: room.roomId,
      revision: room.revision,
    };
  }
  function primaryTarget(room = currentRoom()) {
    if (!room?.members) return room;
    return memberTarget(
      room,
      room.members.find((m) => m.id === room.defaultMemberId),
    );
  }
  function targetFence(target) {
    return target?.roomId
      ? { roomId: target.roomId, memberId: target.memberId, targetToken: target.targetToken }
      : {};
  }
  function promptFence({ memberId, targetToken, controlView, generation }) {
    return { memberId, targetToken, view: controlView ?? null, generation: generation ?? null };
  }

  function openPromptText(text) {
    const argument = /^\/open\s+([\s\S]+)$/i.exec(text.trim())?.[1];
    if (!argument || /^--nick(?:\s|$)/.test(argument)) return;
    return /^\S+(?:\s+--cwd\s+(?:"[^"]+"|\S+))?(?:\s+([\s\S]+))?$/.exec(argument)?.[1];
  }

  function sharedOpenPrompt(room, text, previousDraft) {
    if (!room?.members) return;
    const previous = previousDraft?.roomId === room.roomId ? previousDraft.openPrompt : undefined;
    const prompt = openPromptText(text);
    if (!prompt) return previous;
    const { nick, nicks, escaped } = addressPrompt(prompt);
    const single = nick ?? primaryTarget(room).nick;
    if (previous && !nicks && (previous.multiple || previous.members[0].nick !== single)) {
      // As with ordinary chat, deleting a list or a stale direct address is not a new choice.
      const canChangeAddress = nick
        ? room.members.some((m) => m.nick === nick)
        : previous.multiple
          ? escaped
          : room.members.some((m) => m.id === previous.members[0].fence?.memberId);
      if (!canChangeAddress) return { ...previous, blocked: true };
    }
    const members = (nicks ?? [single]).map((name) => {
      const pinned = previous?.members.find((m) => m.nick === name);
      if (pinned) return pinned;
      const member = room.members.find((m) => m.nick === name);
      return { nick: name, fence: member?.targetToken && promptFence(memberTarget(room, member)) };
    });
    return { multiple: !!nicks, members };
  }

  function openPromptFields(prompt) {
    // An absent fence is a prompt refusal, not permission to pick a different member.
    if (!prompt || prompt.blocked || prompt.members.some((m) => !m.fence)) return;
    const fences = prompt.members.map((m) => m.fence);
    return prompt.multiple ? { recipients: fences } : fences[0];
  }
  // A fresh channel snapshot has new objects, so its first status is always applied.

  let startupTimer;
  let channelUpdates = 0;
  let rosterNeedsRefresh = false;
  let logChannel;
  let logGeneration;
  let tailSequence = 0,
    connectionEpoch = 0;
  let navigation = 0;
  let displayed = new Map();
  let queuedPromptIds = new Set();
  let queueOutcomes = [];
  const nativeQueueReceipts = new Map();
  let loadingHistory,
    historyFailed = false;
  let previewIds = new Set();
  const historyCache = new Map();
  const historyCacheRows = 120,
    historyCacheChannels = 8;
  let showedStartup = false;
  let controlsConnected = false;
  let controlView = null;
  let controlEpoch = 0;
  let controlNoticeRevision = 0;
  let composing = false;
  let draftRevision = 0;
  let draftFor;
  let screenshot,
    screenshotNotice = '',
    queuedScreenshot;
  let slashMatches = [];
  let slashKind;
  let slashIndex = 0;
  let slashNavigated = false;
  let slashDismissed;
  let slashRequest;
  let pendingDraft;
  const activeCommands = new Map();
  let primaryUiSelection, primaryUiFetch;
  let uiSelection;
  let replyJump;
  let pasteState;
  let recalledDraft;
  let uiForm;
  let uiFetch;
  let uiSubmission;
  const uiDeliveryUnknown =
    'Could not confirm delivery. Check the current request before answering again.';
  const boardNames = cmd.BOARD_NAMES;
  const browserChatCommands = Object.keys(cmd.BROWSER_CHAT_COMMANDS);
  const workerSessionNames = cmd.workerSessionNames;
  const openAllCommand = cmd.OPEN_ALL_COMMAND;
  let sessionDialogGuard;
  const settingsPickerAction = cmd.settingsPickerAction;
  const settingOutcomeUnknown = 'Pi did not confirm the change. Check the session before retrying.';
  const slapCommand = '/slap';
  const multilineCommandNotice =
    'Commands starting with / or ! must be on one line. Remove the line breaks, or start a prompt with plain text.';
  const commandUsage = cmd.COMMAND_USAGE;
  const bitchxNoticeBanner = cmd.BITCHX_NOTICE_BANNER;
  const joinDuration = cmd.joinDuration;
  const commandReference = { text: cmd.BOARD_HELP, html: cmd.COMMAND_REFERENCE_HTML };
  const sanitizeTarget = cmd.sanitizeChannel;
  const resolveSlap = cmd.resolveSlap;
  const sessionAliases = cmd.SESSION_ALIASES;
  const el = (id) => document.getElementById(id);
  const composer = el('input');
  const log = el('log');
  const localRows = el('localPrompts');
  const historyNotice = el('historyNotice'),
    historyStatus = el('historyStatus'),
    historyRetry = el('historyRetry');
  const workerStartupPhase = el('workerStartupPhase');
  const workerStartupTime = el('workerStartupTime');
  const screenshotFile = el('screenshotFile');
  const screenshotViewer = el('screenshotViewer');
  const screenshotImage = el('screenshotImage');
  let screenshotView;
  el('screenshotClose').onclick = () => screenshotViewer.close();
  screenshotViewer.addEventListener('close', () => {
    if (screenshotView?.opened && !screenshotViewer.open) clearScreenshotViewer();
  });
  window.addEventListener('pagehide', clearScreenshotViewer);
  window.addEventListener('pageshow', refreshScreenshotMarkers);
  window.addEventListener('focus', refreshScreenshotMarkers);
  let pickTarget;
  el('screenshotPick').onclick = () => {
    pickTarget = screenshotPlacement();
    if (pickTarget) screenshotFile.click();
  };
  screenshotFile.onchange = () => {
    if (screenshotFile.files.length) stageScreenshot(screenshotFile.files, pickTarget);
    screenshotFile.value = '';
  };
  el('screenshotRemove').onclick = removeScreenshot;
  composer.addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard?.files.length || clipboard.getData('text/plain')) return;
    event.preventDefault();
    stageScreenshot(clipboard.files, screenshotPlacement());
  });
  const form = composer.form;
  form.addEventListener('dragover', (event) => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
  });
  form.addEventListener('drop', (event) => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    stageScreenshot(event.dataTransfer.files, screenshotPlacement());
  });
  composer.addEventListener('compositionstart', () => {
    draftRevision++;
    composing = true;
    updateComposer();
    closeSlash();
  });
  composer.addEventListener('compositionend', (event) => {
    composing = false;
    updateScreenshotRecipient(composer.value);
    if (promptBrowse) {
      if (event.data || composer.value !== promptBrowse.entries[promptBrowse.index].text)
        promptBrowse = undefined;
      else if (restoreStalePromptPreview()) return;
    }
    updateComposer();
    renderSlash();
  });
  composer.addEventListener('beforeinput', (event) => {
    if (!event.isComposing && event.cancelable && restoreStalePromptPreview())
      event.preventDefault();
  });
  window.addEventListener('resize', updateComposer);

  // A delayed response must not take focus after a newer interaction.
  let focusActivity = 0;
  let composerActivity = 0;
  const recordFocusActivity = (event) => {
    focusActivity++;
    if (event.target === composer && event.type !== 'wheel') composerActivity++;
  };
  for (const event of ['pointerdown', 'wheel', 'focusin', 'input']) {
    document.addEventListener(event, recordFocusActivity, { capture: true, passive: true });
  }
  window.addEventListener('blur', recordFocusActivity);

  document.addEventListener('keydown', (event) => {
    if (
      event.defaultPrevented ||
      !event.altKey ||
      !event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.key === 'Dead' ||
      composing ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.getModifierState('AltGraph')
    )
      return;
    const digit = /^Digit([1-9])$/.exec(event.code);
    const channel = digit && channels[Number(digit[1]) - 1];
    if (!channel) return;
    event.preventDefault();
    if (!event.repeat) void switchChannel(channel.name, { focusComposer: true });
  });

  function composerFocusIfUnchanged() {
    const activity = focusActivity;
    const active = document.activeElement;
    return () =>
      activity === focusActivity &&
      active === document.activeElement &&
      document.hasFocus() &&
      !document.querySelector(':modal') &&
      document.getSelection()?.isCollapsed !== false;
  }

  function updateComposer() {
    const pinned = logPinned();
    el('bitchxCursor').hidden = composing || !!composer.value;
    composer.style.height = 'auto';
    if (composer.value) {
      const borders = composer.offsetHeight - composer.clientHeight;
      composer.style.height = composer.scrollHeight + borders + 'px';
    }
    if (pinned) log.scrollTop = log.scrollHeight;
  }

  function formatLocalTime(date) {
    return Number.isNaN(date.getTime()) ? '' : date.toTimeString().slice(0, 5);
  }

  function updateClock() {
    const time = formatLocalTime(new Date());
    el('bitchxClock').dateTime = time;
    el('bitchxClock').textContent = '[' + time + ']';
  }

  const escapeHtml = cmd.escapeHtml;

  const formatTokens = cmd.formatTokens;

  function formatReadoutFields(readout) {
    const fields = [`[M:${readout.modelId}(+${readout.level})]`, `[P:${readout.provider}]`];
    if (readout.contextUsage) {
      const { percent, contextWindow } = readout.contextUsage;
      const fullness = percent === null ? '?' : percent.toFixed(1) + '%';
      fields.push(`[Ctx:${fullness}/${formatTokens(contextWindow)}]`);
    }
    return fields;
  }

  function canOpenReply(target) {
    return (
      controlsConnected &&
      !reconciling &&
      target?.type === 'owned' &&
      target.online &&
      target.waiting &&
      target.controlView &&
      Number.isInteger(target.uiRevision)
    );
  }

  function waitingTarget(room) {
    if (!room?.members) return canOpenReply(room) ? room : undefined;
    // Roster order is stable; select one request before leaving the source room.
    return room.members.map((member) => memberTarget(room, member)).find(canOpenReply);
  }

  function destinationLabel(target) {
    return '#' + target.name + (target.nick ? ' / ' + target.nick : '');
  }

  function replyTargetKey(target) {
    return [target.controlView, target.generation, target.targetToken, target.uiRevision].join(':');
  }

  function jumpToReply(name, key) {
    const target = waitingTarget(channels.find((room) => room.name === name));
    if (!target || replyTargetKey(target) !== key)
      return showControlResult('That Pi request is no longer available.');
    openReply(target);
  }

  function openReply(target) {
    void switchChannel(target.name, { jump: { target, focus: composerFocusIfUnchanged() } });
  }

  function renderBitchx(cur, primary, status) {
    const number = channels.indexOf(cur) + 1;
    const target = '#' + currentChannel;
    const top = el('bitchxTop');
    el('bitchxTopChannel').textContent = target;
    const topic = cur?.topic;
    const generatedTopic =
      (cur?.type === 'owned' && topic === 'RPC worker ' + target) ||
      (cur?.type === 'attached' &&
        (topic === 'Terminal session in ' + cur.cwd ||
          topic === 'Attached terminal session (' + cur.cwd + ')' ||
          topic === 'Attached terminal session ()'));
    el('bitchxTopTopic').textContent = topic && !generatedTopic ? ' ' + topic : '';
    top.title = top.textContent;
    el('bitchxPrompt').textContent = '[' + target + '] >';
    const identity = el('bitchxIdentity');
    identity.textContent = `[${localNick}] [${target}]`;
    identity.title = identity.textContent;

    const windows = el('bitchxWindows');
    const existing = new Map(Array.from(windows.children, (button) => [button.value, button]));
    const buttons = channels.flatMap((c, i) => {
      const button = existing.get(c.name) || document.createElement('button');
      button.type = 'button';
      button.value = c.name;
      button.title = '#' + c.name;
      button.onclick = () => switchChannel(c.name, { focusComposer: true });
      const label = `[${i + 1}${controlsConnected && c.busy ? '*' : ''}:#${c.name}]`;
      if (button.textContent !== label) button.textContent = label;
      button.setAttribute('aria-current', String(c.name === currentChannel));
      button.setAttribute('aria-label', label);
      const waiting = waitingTarget(c);
      if (!waiting) return [button];
      const previous = existing.get('!' + c.name);
      const key = replyTargetKey(waiting);
      const reply =
        previous?.getAttribute('data-request') === key ? previous : workerUiText('button', '!');
      reply.type = 'button';
      reply.value = '!' + c.name;
      reply.className = 'needs-reply';
      reply.title = 'Open Pi reply in ' + destinationLabel(waiting);
      reply.setAttribute('aria-label', reply.title);
      reply.setAttribute('data-request', key);
      reply.onclick = () => jumpToReply(c.name, key);
      return [button, reply];
    });
    if (
      buttons.length !== windows.children.length ||
      buttons.some((button, i) => button !== windows.children[i])
    ) {
      const focused = Array.from(windows.children).find(
        (button) => button === document.activeElement,
      );
      windows.replaceChildren(...buttons);
      if (focused)
        (buttons.includes(focused)
          ? focused
          : buttons.find((button) => button.value === focused.value.replace(/^!/, '')) ||
            existing.get(cur?.name)
        )?.focus();
    }

    el('bitchxWindow').textContent = `[W:${number || '—'}/${target}]`;
    const readout = controlsConnected && primary?.readout;
    const fields = readout ? formatReadoutFields(readout) : ['[M:—]'];
    const title = readout
      ? `${readout.provider}/${readout.modelId} • Thinking: ${readout.level}`
      : '';
    ['bitchxModel', 'bitchxProvider', 'bitchxContext'].forEach((id, i) => {
      const field = el(id);
      field.textContent = fields[i] || '';
      field.hidden = i >= fields.length;
      field.title = title;
    });
    el('bitchxState').textContent = `[State: ${status}]`;
  }

  function screenshotTarget() {
    const channel = currentRoom();
    if (
      !controlsConnected ||
      reconciling ||
      rosterNeedsRefresh ||
      logChannel !== currentChannel ||
      channel?.type !== 'owned' ||
      !channel.online
    )
      return;
    // Readdressing can select another member from the staging roster, not a same-nick replacement.
    if (channel.members)
      return {
        channel: channel.name,
        roomId: channel.roomId,
        memberIds: channel.members.map((m) => m.id),
      };
    if (channel.controlView)
      return {
        channel: channel.name,
        generation: channel.generation ?? null,
        view: channel.controlView,
      };
  }

  function sameScreenshotTarget(fence) {
    const actual = screenshotTarget();
    return (
      actual &&
      fence?.channel === actual.channel &&
      fence.roomId === actual.roomId &&
      fence.generation === actual.generation &&
      fence.view === actual.view
    );
  }

  function screenshotRecipient(nick) {
    const member = currentRoom()?.members?.find((member) => member.nick === nick);
    if (member) return { nick, id: member.id, generation: member.generation };
  }

  function sameScreenshotRecipient(pin, member) {
    return pin && member?.id === pin.id && member.generation === pin.generation;
  }

  function screenshotPlacement() {
    const fence = screenshotTarget();
    if (!fence) return;
    const { nick, nicks } = addressPrompt(composer.value);
    return {
      fence,
      address: nicks ? null : nick,
      recipient: fence.roomId && !nicks ? screenshotRecipient(nick ?? fence.channel) : undefined,
    };
  }

  function updateScreenshotRecipient(text) {
    if (!screenshot?.fence.roomId) return;
    const { nick, nicks, payload } = addressPrompt(text);
    if (payload && !isPlainPrompt(payload)) return;
    const { address, fence, recipient } = screenshot;
    screenshot.address = nicks ? null : nick;
    if (nicks || nick === address || !sameScreenshotTarget(fence)) return;
    const member = screenshotRecipient(nick ?? fence.channel);
    if (!member || !fence.memberIds.includes(member.id) || member.nick === recipient?.nick) return;
    // Removing the prefix is not consent to move an already stale attachment to the default.
    if (
      !nick &&
      recipient &&
      !sameScreenshotRecipient(recipient, screenshotRecipient(recipient.nick))
    )
      return;
    screenshot.recipient = member;
    screenshot.notice = '';
    renderScreenshot();
  }

  function validScreenshotBlob(blob) {
    return (
      blob instanceof Blob &&
      ['image/png', 'image/jpeg'].includes(blob.type) &&
      blob.size > 0 &&
      blob.size <= 4 * 1024 * 1024
    );
  }

  const screenshotAttached =
    'Attached terminals do not support screenshots. Remove the image to send text.';
  const screenshotStarted = 'Pi started a turn with an image.';
  const screenshotQueued = 'Screenshot queued at the board.';
  const screenshotBusyNotice = 'Answer any open Pi dialogs and try again when idle.';
  const screenshotStaleNotice = 'Screenshot not sent: target changed.';
  const screenshotRetryCheck = ' Check the Pi session before resending.';

  function renderScreenshot() {
    const pinned = logPinned();
    const target = screenshotTarget();
    const picker = el('screenshotPick');
    picker.hidden = !target || !!screenshot;
    const recipient = screenshot?.recipient;
    const stale =
      screenshot &&
      !screenshot.unsupported &&
      (!sameScreenshotTarget(screenshot.fence) ||
        (recipient && !sameScreenshotRecipient(recipient, screenshotRecipient(recipient.nick))));
    el('screenshotRemove').hidden = !screenshot;
    if (screenshot) composer.setAttribute('aria-describedby', 'screenshotLabel');
    else composer.removeAttribute('aria-describedby');
    const label = !screenshot
      ? ''
      : screenshot.unsupported
        ? '[Image not supported]'
        : '[' +
          (screenshot.file.type === 'image/png' ? 'PNG' : 'JPEG') +
          ' · ' +
          Math.ceil(screenshot.file.size / 1024) +
          ' KiB → #' +
          screenshot.fence.channel +
          ']';
    if (el('screenshotLabel').textContent !== label) el('screenshotLabel').textContent = label;
    if (
      screenshotNotice === screenshotQueued &&
      queuedScreenshot?.channel === currentChannel &&
      queuedScreenshot.roomId === currentRoom()?.roomId
    ) {
      const label = boardOutcomeLabel(queuedScreenshot.id, queuedScreenshot.memberId);
      if (label !== undefined) {
        screenshotNotice = label ? 'Screenshot: ' + label + '.' : '';
        queuedScreenshot = undefined;
      }
    }
    el('screenshotDraft').hidden = !screenshot && !screenshotNotice;
    const result = screenshot?.notice || screenshotNotice;
    const notice =
      stale || result === screenshotStaleNotice
        ? screenshotStaleNotice + ' Remove and reattach to use the current conversation.'
        : result;
    if (el('screenshotNotice').textContent !== notice) el('screenshotNotice').textContent = notice;
    if (pinned) log.scrollTop = log.scrollHeight;
  }

  function removeScreenshot() {
    screenshotNotice = '';
    screenshot = undefined;
    renderScreenshot();
    composer.focus();
  }

  function stageScreenshot(files, placement) {
    if (screenshot) screenshot.notice = 'Remove the current screenshot first.';
    else if (!placement && currentRoom()?.type === 'attached') {
      screenshot = {
        fence: { channel: currentChannel },
        unsupported: true,
        notice: screenshotAttached,
      };
      draftRevision++;
    } else if (!sameScreenshotTarget(placement?.fence))
      screenshotNotice = 'Open a room with a ready browser worker.';
    else if (files.length !== 1 || !validScreenshotBlob(files[0]))
      screenshotNotice = 'Choose one nonempty PNG or JPEG up to 4 MiB.';
    else {
      promptBrowse = undefined;
      screenshot = { file: files[0], ...placement };
      screenshotNotice = '';
      if (placement.fence.roomId) closeSlash();
      // A pending text receipt must not clear this newly staged caption.
      draftRevision++;
      composer.focus();
    }
    renderScreenshot();
  }

  // Close each connection after its transaction so other tabs can clear the store.
  async function screenshotStorage(mode, run) {
    try {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('pi-troutline-screenshots', 1);
        let blocked = false;
        request.onupgradeneeded = () =>
          request.result
            .createObjectStore('screenshots', { autoIncrement: true })
            .createIndex('messageId', 'messageId', { unique: true });
        request.onblocked = () => {
          blocked = true;
          reject();
        };
        request.onerror = reject;
        request.onsuccess = () => (blocked ? request.result.close() : resolve(request.result));
      });
      try {
        return await new Promise((resolve, reject) => {
          const transaction = db.transaction('screenshots', mode);
          transaction.onabort = reject;
          const request = run(transaction.objectStore('screenshots'));
          transaction.oncomplete = () => resolve(request?.result);
        });
      } finally {
        db.close();
      }
    } catch {
      // The transcript stays usable if storage is denied, full, or unavailable.
    }
  }

  async function saveLocalScreenshot(messageId, file) {
    await screenshotStorage('readwrite', (store) => {
      store.add({ messageId, blob: file.slice(0, file.size, file.type) });
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        // Auto-increment keys order committed writes across tabs without a clock.
        for (const key of keys.result.slice(0, -16)) store.delete(key);
      };
    });
    refreshScreenshotMarkers();
  }

  function refreshScreenshotMarkers() {
    for (const { refreshScreenshotMarker } of displayed.values()) void refreshScreenshotMarker?.();
  }

  function localScreenshotMarker(row, body) {
    const caption = row.text.slice(0, -screenshotMarkerText.length);
    const marker = workerUiText('span', screenshotMarkerText);
    body.replaceChildren(caption, marker);
    const button = workerUiText('button', 'View screenshot');
    button.type = 'button';
    button.className = 'screenshot-link';
    button.setAttribute('aria-haspopup', 'dialog');
    const showMarker = () => {
      if (document.activeElement === button) log.focus({ preventScroll: true });
      marker.textContent = screenshotMarkerText;
    };
    button.onclick = async () => {
      if (screenshotView) return;
      const view = (screenshotView = { button });
      const entry = await screenshotStorage('readonly', (store) =>
        store.index('messageId').get(row.id),
      );
      if (screenshotView !== view) return;
      const blob = entry?.blob;
      if (!button.getClientRects().length) return clearScreenshotViewer();
      try {
        if (!validScreenshotBlob(blob)) throw new Error('Invalid local screenshot');
        const reader = (view.reader = new FileReader());
        const url = await new Promise((resolve, reject) => {
          reader.onload = () => resolve(reader.result);
          reader.onerror = reader.onabort = reject;
          reader.readAsDataURL(blob);
        });
        if (screenshotView !== view) return;
        view.reader = undefined;
        // Chord permits data: images, not blob: URLs. Only use a URL generated from the local blob.
        screenshotImage.src = url;
        await screenshotImage.decode();
        if (screenshotView !== view) return;
        if (!button.getClientRects().length) return clearScreenshotViewer();
        const { naturalWidth: width, naturalHeight: height } = screenshotImage;
        if (!width || !height || width > 4096 || height > 4096 || width * height > 12_000_000)
          throw new Error('Invalid local screenshot dimensions');
        el('screenshotCaption').textContent = caption.slice(0, -1);
        screenshotViewer.showModal();
        view.opened = true;
      } catch {
        if (screenshotView !== view) return;
        clearScreenshotViewer();
        if (button.isConnected) showMarker();
      }
    };
    let check;
    return async () => {
      const pending = (check = screenshotStorage('readonly', (store) =>
        store.index('messageId').getKey(row.id),
      ));
      const found = await pending;
      if (pending !== check || !log.contains(marker)) return;
      if (found === undefined) showMarker();
      else if (!marker.contains(button)) marker.replaceChildren(button);
    };
  }

  function clearScreenshotViewer() {
    const view = screenshotView;
    screenshotView = undefined;
    if (!view) return;
    if (view.reader && view.reader.readyState === FileReader.LOADING) view.reader.abort();
    screenshotViewer.close();
    screenshotImage.removeAttribute('src');
    el('screenshotCaption').textContent = '';
    if (view.opened) {
      const { button } = view;
      (button.getClientRects().length ? button : log).focus({ preventScroll: true });
    }
  }

  async function sendScreenshot(request) {
    const { text } = request;
    const staged = screenshot;
    if (staged.unsupported) staged.notice = screenshotAttached;
    if (staged.unsupported || !sameScreenshotTarget(staged.fence)) return renderScreenshot();
    const imageLimits =
      'Use a supported PNG or JPEG: up to 4 MiB, 4,096 px per side, and 12 MP. Caption: up to 32 KiB.';
    const room = currentRoom();
    const shared = !!room.roomId;
    const { payload, nicks } = shared ? addressPrompt(text, room.name) : { payload: text };
    const { target, error } = shared ? sendTarget(text) : { target: { ...room } };
    const chatRecipient = request.fence?.chatRecipient;
    if (new TextEncoder().encode(text).length > 32768) staged.notice = imageLimits;
    else if (nicks) staged.notice = 'A screenshot caption can address only one recipient.';
    else if (payload.trim() && !isPlainPrompt(payload))
      staged.notice = 'Use a plain caption, not a command.';
    else if (error) staged.notice = error;
    else if (
      shared &&
      (!sameScreenshotRecipient(staged.recipient, target) ||
        (text.trim() && chatRecipient && !sameChatRecipient(chatRecipient, target)))
    )
      staged.notice = screenshotStaleNotice;
    else if (
      shared &&
      request.fence?.retryPrompt &&
      !samePromptTargets(request.fence.retryPrompt, { target })
    )
      staged.notice = screenshotStaleNotice;
    else if (target.type === 'attached') staged.notice = screenshotAttached;
    else if (
      !target.online ||
      !target.controlView ||
      !target.generation ||
      (shared && !target.targetToken)
    )
      staged.notice = controlErrors.offline;
    else if (target.waiting) staged.notice = screenshotBusyNotice;
    else staged.notice = '';
    if (staged.notice) return renderScreenshot();
    const fence = {
      channel: room.name,
      view: target.controlView,
      generation: target.generation ?? null,
      ...targetFence(target),
      ...(!shared && target.targetToken && { targetToken: target.targetToken }),
    };
    const prompt = {
      submissionId: newSubmissionId(),
      channel: room.name,
      roomId: room.roomId,
      generation: fence.generation,
      targetMemberId: target.memberId,
      nickAtWrite: target.nick,
      kind: 'chat',
      assistant: false,
      author: localNick,
      text: (payload ? payload + '\n' : '') + '[image]',
      draft: text,
      ts: new Date().toISOString(),
      status: 'sending',
      image: true,
      imageMarker: (payload.trim() + '\n' + screenshotMarkerText).trim(),
      queueMemberId: target.memberId ?? target.id,
      imageFile: staged.file,
    };
    if (!consumeDraft(request)) return;
    screenshot = undefined;
    screenshotNotice = '';
    renderScreenshot();
    localPrompts.set(prompt.submissionId, prompt);
    renderLocalPrompts();
    log.scrollTop = log.scrollHeight;

    const failures = {
      'image-rejected': 'Pi rejected the screenshot prompt.',
      'image-read': "Couldn't read the screenshot.",
      'image-invalid': imageLimits,
      'image-size': imageLimits,
      'image-command': 'Use a plain caption, not a command.',
      'image-recipient-list': 'A screenshot caption can address only one recipient.',
      'image-upload-timeout': 'Upload timed out.',
      'image-unsupported': "This model doesn't advertise image input. Switch models.",
      ...localSendErrors,
      stale: screenshotStaleNotice,
      'target-changed': screenshotStaleNotice,
      busy: screenshotBusyNotice,
      offline: controlErrors.offline,
      pending: 'Screenshot not sent. Another session action is running.',
      capacity: 'Screenshot not sent. This Pi’s board queue is full.',
      'needs-reply': screenshotBusyNotice,
      origin: 'Send screenshots from the board page.',
    };
    const { data, status, held } = await orderOrdinarySend(target, text, async (gate) => {
      let data,
        uploading = false;
      try {
        let error = gate.error();
        if (!error) {
          const url = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reader.onabort = reject;
            reader.readAsDataURL(staged.file);
          });
          error = gate.error();
          if (!error) {
            gate.dispatch();
            uploading = true;
            const response = await fetch('/troutline/screenshot', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                ...fence,
                text,
                submissionId: prompt.submissionId,
                image: { mimeType: staged.file.type, data: url.slice(url.indexOf(',') + 1) },
              }),
            });
            data = await response.json();
          }
        }
        if (error) data = { ok: false, error };
      } catch {
        if (!uploading) data = { ok: false, error: 'image-read' };
      }
      const held = data?.disposition === 'queued' && data.promptAccepted === false && !data.row;
      const started =
        data?.disposition === 'started' &&
        data.promptAccepted === true &&
        data.row?.id === data.messageId &&
        matchesLocalPrompt(data.row, prompt);
      const status =
        prompt.receipt ||
        !localPrompts.has(prompt.submissionId) ||
        (data?.ok === true &&
          typeof data.messageId === 'string' &&
          data.messageId &&
          (started || held))
          ? 'accepted'
          : data?.ok === false && Object.hasOwn(failures, data.error)
            ? 'not sent'
            : 'delivery unknown';
      return { data, status, held };
    });
    if (prompt.receipt || !localPrompts.has(prompt.submissionId)) {
      if (unchangedImageComposer()) {
        screenshotNotice = held ? '' : screenshotStarted;
        renderScreenshot();
      }
      return;
    }
    if (status === 'accepted') {
      prompt.messageId = data.messageId;
      storePromptImage(prompt, data.messageId);
      if (data.row) prompt.receipt = data.row;
      else prompt.status = data.disposition;
      if (unchangedImageComposer()) {
        queuedScreenshot =
          data.disposition === 'queued'
            ? {
                channel: room.name,
                roomId: room.roomId,
                id: data.messageId,
                memberId: prompt.queueMemberId,
              }
            : undefined;
        screenshotNotice = queuedScreenshot ? screenshotQueued : screenshotStarted;
        renderScreenshot();
      }
    } else {
      const definite = status === 'not sent';
      prompt.status = status;
      prompt.error = definite
        ? failures[data.error]
        : (data?.error === 'image-dropped'
            ? 'Pi started a turn without an image.'
            : "Couldn't confirm Pi started with an image.") + screenshotRetryCheck;
      if (
        definite &&
        !['stale', 'target-changed'].includes(data.error) &&
        unchangedImageComposer()
      ) {
        prompt.restoreImage = () => {
          if (!localPrompts.has(prompt.submissionId)) return;
          if (
            !unchangedImageComposer() ||
            !sameScreenshotTarget(staged.fence) ||
            !sameOwnedTarget(target, submittedTarget(target, text)) ||
            !restoreDraft(request)
          ) {
            delete prompt.restoreImage;
            prompt.error += ' The draft or destination changed. Reattach the image to a new draft.';
            renderLocalPrompts();
            return;
          }
          screenshot = staged;
          staged.notice = '';
          localPrompts.delete(prompt.submissionId);
          renderLocalPrompts();
          renderScreenshot();
          composer.focus();
        };
      }
      if (definite) delete prompt.imageFile;
      // Keep only the four most recent failed attachments for explicit restore or late confirmation.
      const recoverable = [...localPrompts.values()].filter(
        (p) => p.restoreImage || (p.status === 'delivery unknown' && p.imageFile),
      );
      for (const old of recoverable.slice(0, -4)) {
        delete old.restoreImage;
        delete old.imageFile;
        old.error += ' This tab no longer has the original image. Reattach it if you retry.';
      }
    }
    const pinned = logPinned();
    renderLocalPrompts();
    if (pinned) log.scrollTop = log.scrollHeight;

    function unchangedImageComposer() {
      return (
        request.navigation === navigation &&
        request.clearedRevision === draftRevision &&
        !composing &&
        !screenshot &&
        !composer.value
      );
    }
  }

  function closeStaleSessionDialog() {
    const dialog = el('sessionDialog');
    if (dialog.open && sessionDialogGuard && !sessionDialogGuard()) dialog.close();
  }

  function renderBoard() {
    restoreStalePromptPreview();
    closeStaleSessionDialog();
    const cur = currentRoom();
    const partial = (cur?.members ?? [cur])
      .filter((m) => m?.liveText)
      .map((m) => '<' + (m.nick || cur.name) + '> ' + m.liveText)
      .join('\n');
    const live = el('liveResponses');
    if (live.textContent !== partial) live.textContent = partial;
    live.hidden = !partial;
    renderWorkerStartup(cur);
    renderScreenshot();
    renderQueueDraft();
    composer.setAttribute('aria-label', 'Message #' + currentChannel);
    el('lobbyHint').hidden = currentChannel !== 'lobby';
    renderRecipient(cur);
    const target = primaryTarget(cur);
    syncWorkerUi(target);
    const status = target?.status || 'idle';
    const pinned = logPinned();
    renderBitchx(cur, target, controlsConnected ? status : 'disconnected');
    renderControls();
    if (pinned) log.scrollTop = log.scrollHeight;
  }

  function scanRoster(room) {
    if (!room) return 'Roster unavailable.';
    const roster =
      room.members ||
      (room.type === 'lobby'
        ? []
        : [{ nick: room.name, status: room.status, online: room.online, busy: room.busy }]);
    const cached = !controlsConnected || reconciling;
    const labels = roster.map((m) => {
      const primary = room.members ? m.id === room.defaultMemberId : room.type === 'owned';
      return (
        (primary ? '@' : '') +
        m.nick +
        ' [' +
        (cached
          ? 'last known'
          : m.busy && m.status === 'idle'
            ? 'busy'
            : m.status || (m.online ? 'idle' : 'offline')) +
        ']'
      );
    });
    return (
      '#' +
      room.name +
      ' (' +
      roster.length +
      ' agent' +
      (roster.length === 1 ? '' : 's') +
      (cached ? ', last known' : '') +
      '): ' +
      labels.join(', ')
    );
  }
  function insertNick(nick) {
    const prefix = addressPrompt(composer.value).nicks
      ? /^\s*[^:\r\n]*:(?:\s+|$)/.exec(composer.value)
      : /^\s*(?:[A-Za-z0-9_][A-Za-z0-9_-]*:(?:\s+|$)|[A-Za-z0-9_-]+$)/.exec(composer.value);
    composer.value = nick + ': ' + composer.value.slice(prefix?.[0].length || 0);
    composer.focus();
    composer.setSelectionRange(nick.length + 2, nick.length + 2);
    updateDraft();
  }
  function renderRecipient(room = currentRoom()) {
    const line = el('recipient');
    line.hidden = !room?.members;
    if (line.hidden) return;
    const text = composer.value.trimStart();
    const { nick, nicks } = addressPrompt(text, room.name);
    const command = text.startsWith('/') && sendTarget(text);
    const destination = (nick) => {
      const m = room.members.find((m) => m.nick === nick);
      return (
        nick +
        (m?.id === room.defaultMemberId ? ' (default)' : '') +
        ' · ' +
        (!m
          ? 'unknown member'
          : !controlsConnected || reconciling
            ? 'disconnected; last known'
            : m.busy
              ? 'busy'
              : m.status) +
        (m?.readout ? ' · ' + m.readout.modelId : '')
      );
    };
    if (command?.targets) {
      const binding = draftFor?.chatRecipient;
      line.textContent =
        binding && (binding.roomId !== room.roomId || binding.revision !== room.revision)
          ? noticeStale
          : 'To ' + command.targets.map((t) => destination(t.nick)).join('; ');
    } else {
      line.textContent = command
        ? command.error ||
          (command.target.nick ? 'For ' + command.target.nick : 'Channel #' + command.target.name)
        : 'To ' + (nicks ?? [nick]).map(destination).join('; ');
    }
    if (screenshot && nicks) line.textContent += ' · Screenshots can address only one recipient.';
    const opening = activeCommands.get('/open');
    if (
      !text &&
      opening?.text === openAllCommand &&
      opening.navigation === navigation &&
      opening.target.roomId === room.roomId
    )
      line.textContent = 'Opening offline members in #' + room.name;
    else if (composer.value === openAllCommand)
      line.textContent = 'Offline members in #' + room.name;
    const notice = draftFor?.retryNotice;
    if (notice) line.textContent += ' · ' + notice;
  }
  function workerUiText(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }

  function showWorkerUiResult(text) {
    el('workerUiResult').textContent = text;
    updateWorkerUiVisibility();
  }

  function updateWorkerUiVisibility() {
    el('workerUi').hidden =
      !replyJump &&
      el('workerUiHeading').hidden &&
      !el('workerUiFeedback').children.length &&
      !el('workerUiResult').textContent;
  }

  function renderWorkerDialog(dialog) {
    if (uiForm?.token === dialog?.token) return;
    uiForm = undefined;
    const slot = el('workerUiDialog');
    slot.replaceChildren();
    if (!dialog) return;
    const form = document.createElement('form');
    const state = (uiForm = { token: dialog.token, buttons: [], sending: false });
    const actions = document.createElement('div');
    actions.className = 'worker-ui-actions';
    const submit = (answer) => void submitWorkerUi(state, answer);
    const button = (label, reply) => {
      const control = workerUiText('button', label);
      control.className = 'pill';
      control.type = 'button';
      control.onclick = reply;
      state.buttons.push(control);
      actions.appendChild(control);
    };
    const cancel = () => submit({ cancelled: true });
    const editable = dialog.method === 'input' || dialog.method === 'editor';
    const label = workerUiText(editable ? 'label' : 'p', dialog.title || 'Pi extension reply');
    label.id = 'workerUiLabel';
    form.setAttribute('aria-labelledby', label.id);
    form.appendChild(label);
    let field,
      sendText,
      composingReply = false;
    if (dialog.method === 'select') {
      dialog.options.forEach((option, i) =>
        button(option.label.trim() ? option.label : '(blank choice ' + (i + 1) + ')', () =>
          submit({ value: option.value }),
        ),
      );
    } else if (dialog.method === 'confirm') {
      form.appendChild(workerUiText('p', dialog.message));
      button('Yes', () => submit({ confirmed: true }));
      button('No', () => submit({ confirmed: false }));
    } else {
      const multiline = dialog.method === 'editor';
      field = document.createElement(multiline ? 'textarea' : 'input');
      field.id = 'workerUiAnswer';
      label.htmlFor = field.id;
      field.autocomplete = 'off';
      field.maxLength = 16384;
      if (multiline) {
        field.rows = 4;
        field.value = dialog.prefillDisplay;
      } else {
        field.type = 'text';
        field.placeholder = dialog.placeholder;
      }
      let edited = false;
      field.addEventListener('input', () => {
        edited = true;
      });
      field.addEventListener('compositionstart', () => {
        composingReply = true;
      });
      field.addEventListener('compositionend', () => {
        composingReply = false;
      });
      sendText = () => {
        if (!composingReply) submit({ value: multiline && !edited ? dialog.prefill : field.value });
      };
      form.appendChild(field);
      button('Send reply', sendText);
    }
    button('Cancel', cancel);
    form.appendChild(actions);
    form.appendChild(workerUiText('p', 'Another board tab can answer first.'));
    form.addEventListener('submit', (event) => event.preventDefault());
    form.addEventListener('keydown', (event) => {
      if (composingReply || event.isComposing || event.keyCode === 229) return;
      const singleLine = event.target === field && dialog.method === 'input';
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) cancel();
      } else if (
        event.key === 'Enter' &&
        (singleLine || (event.repeat && event.target !== field))
      ) {
        event.preventDefault();
        if (!event.repeat && document.activeElement === field) sendText();
      }
    });
    slot.appendChild(form);
  }

  function renderSettingsChoices(form, dialog, choices) {
    const search = document.createElement('input');
    search.type = 'text';
    search.autocomplete = 'off';
    search.setAttribute('aria-label', 'Search choices');
    search.setAttribute('role', 'combobox');
    search.setAttribute('aria-expanded', 'true');
    search.setAttribute('aria-controls', 'settingsChoices');
    search.placeholder = 'Search choices';
    const list = document.createElement('div');
    list.id = 'settingsChoices';
    list.className = 'settings-choices';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Available choices');
    const empty = workerUiText('p', 'No search results.');
    empty.setAttribute('role', 'status');
    let matches, index;
    function highlight(next) {
      index = next;
      Array.from(list.children).forEach((option, i) =>
        option.setAttribute('aria-selected', String(i === index)),
      );
      const active = list.children[index];
      if (active) {
        search.setAttribute('aria-activedescendant', active.id);
        active.scrollIntoView({ block: 'nearest' });
      } else search.removeAttribute('aria-activedescendant');
    }
    function filter() {
      const query = search.value.trim().toLowerCase();
      matches = choices.filter(({ label }) => label.toLowerCase().includes(query));
      list.replaceChildren();
      for (const [i, choice] of matches.entries()) {
        const option = document.createElement('div');
        option.id = 'settings-choice-' + i;
        option.className = 'settings-choice';
        option.setAttribute('role', 'option');
        option.appendChild(workerUiText('span', choice.label));
        if (choice.current) {
          const marker = workerUiText('span', 'Current');
          marker.className = 'settings-current';
          option.appendChild(marker);
        }
        option.onclick = () => {
          if (list.children[i] === option) dialog.close(choice.value);
        };
        list.appendChild(option);
      }
      empty.hidden = matches.length > 0;
      highlight(
        Math.max(
          0,
          matches.findIndex((choice) => choice.current),
        ),
      );
    }
    search.addEventListener('input', filter);
    search.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        if (matches.length)
          highlight((index + (event.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (!event.repeat && matches[index]) dialog.close(matches[index].value);
      }
    });
    form.append(search, list, empty);
    filter();
    return search;
  }

  function showSessionDialog(title, { choices, copyText }, current, settings = false) {
    const dialog = el('sessionDialog');
    if (sessionDialogGuard) return;
    dialog.replaceChildren();
    const heading = workerUiText('h2', title);
    heading.id = 'sessionDialogTitle';
    const form = document.createElement('form');
    form.method = 'dialog';
    const actions = document.createElement('div');
    actions.className = 'worker-ui-actions';
    let field;
    if (settings) {
      field = renderSettingsChoices(form, dialog, choices);
    } else if (choices) {
      const select = (field = document.createElement('select'));
      select.setAttribute('aria-labelledby', heading.id);
      choices.forEach(({ value, label }, i) => {
        const option = workerUiText('option', i + 1 + '. ' + label);
        option.value = value;
        select.appendChild(option);
      });
      select.size = Math.min(choices.length, 8);
      select.selectedIndex = -1;
      const choose = workerUiText('button', 'Switch conversation');
      choose.className = 'pill';
      choose.disabled = true;
      select.onchange = () => {
        choose.disabled = !select.value;
      };
      choose.onclick = () => {
        choose.value = select.value;
      };
      form.appendChild(select);
      actions.appendChild(choose);
    } else {
      const field = document.createElement('textarea');
      field.readOnly = true;
      field.rows = 6;
      field.setAttribute('aria-label', 'Last assistant text');
      field.value = copyText;
      form.append(
        workerUiText(
          'p',
          'Clipboard access is unavailable. Select the text and copy it with your browser or keyboard.',
        ),
        field,
      );
    }
    const close = workerUiText('button', choices ? 'Cancel' : 'Close');
    close.className = 'pill';
    close.value = '';
    if (settings) {
      close.type = 'button';
      close.onclick = () => dialog.close();
    }
    actions.appendChild(close);
    form.appendChild(actions);
    dialog.append(heading, form);
    dialog.returnValue = '';
    sessionDialogGuard = current;
    return new Promise((resolve) => {
      dialog.addEventListener(
        'close',
        () => {
          const value = current() ? dialog.returnValue : '';
          dialog.replaceChildren();
          sessionDialogGuard = undefined;
          resolve(value);
        },
        { once: true },
      );
      dialog.showModal();
      field?.focus();
      if (settings && field.getAttribute('aria-activedescendant'))
        el(field.getAttribute('aria-activedescendant'))?.scrollIntoView({ block: 'nearest' });
    });
  }

  function renderExtensionStatuses(statuses) {
    const strip = el('extensionStatus');
    if (
      strip.children.length === statuses.length &&
      statuses.every((text, i) => strip.children[i].firstElementChild.textContent === text)
    )
      return;
    const pinned = logPinned();
    strip.replaceChildren(
      ...statuses.flatMap((text, i) => {
        const entry = document.createElement('span');
        entry.title = text;
        entry.append('[', workerUiText('span', text), ']');
        return i ? [' ', entry] : [entry];
      }),
    );
    strip.hidden = statuses.length === 0;
    if (pinned) log.scrollTop = log.scrollHeight;
  }

  function workerUiSelection(channel) {
    return {
      channel: channel.name,
      view: channel.controlView,
      generation: channel.generation ?? null,
      ...targetFence(channel),
      ...(channel.nick ? { nick: channel.nick } : {}),
    };
  }

  function clearReplyJump() {
    replyJump = uiSelection = uiFetch = uiSubmission = undefined;
    renderWorkerDialog(null);
    el('workerUiHeading').hidden = true;
    el('replyJumpDone').hidden = true;
    showWorkerUiResult('');
  }

  function endReplyJump() {
    clearReplyJump();
    primaryUiFetch = undefined;
    renderBoard();
    document.querySelector('#bitchxWindows [aria-current="true"]')?.focus();
  }

  function unavailableReplyJump(
    result = uiSubmission
      ? 'Waiting for reply delivery…'
      : 'That Pi request is no longer available.',
  ) {
    const hadFocus = el('workerUi').contains(document.activeElement);
    replyJump.unavailable = true;
    uiFetch = undefined;
    renderWorkerDialog(null);
    el('workerUiHeading').hidden = true;
    showWorkerUiResult(result);
    if (replyJump.focus?.() || hadFocus) el('replyJumpDone').focus();
    replyJump.focus = undefined;
  }

  function syncReplyJump() {
    const jump = replyJump;
    const initial = jump.target;
    if (jump.unavailable) return;
    const room = currentRoom();
    const member = room?.members?.find((m) => m.id === initial.memberId);
    const current = member ? memberTarget(room, member) : room;
    if (
      !controlsConnected ||
      reconciling ||
      !current?.online ||
      !current.waiting ||
      current.name !== initial.name ||
      current.controlView !== initial.controlView ||
      current.generation !== initial.generation ||
      current.roomId !== initial.roomId ||
      current.memberId !== initial.memberId ||
      current.targetToken !== initial.targetToken ||
      (!jump.token && current.uiRevision !== initial.uiRevision)
    )
      return unavailableReplyJump();
    if (uiFetch?.revision !== current.uiRevision)
      void loadWorkerUi(uiSelection, current.uiRevision, jump);
  }

  function syncPrimaryUi(channel) {
    // Even a guest reply jump uses the primary's fenced snapshot for the bar.
    const selection =
      controlsConnected &&
      !reconciling &&
      channel?.controlView &&
      Number.isInteger(channel.uiRevision)
        ? workerUiSelection(channel)
        : undefined;
    const old = primaryUiSelection;
    if (
      selection?.channel !== old?.channel ||
      selection?.view !== old?.view ||
      selection?.generation !== old?.generation ||
      selection?.roomId !== old?.roomId ||
      selection?.memberId !== old?.memberId ||
      selection?.targetToken !== old?.targetToken
    ) {
      primaryUiSelection = selection;
      primaryUiFetch = undefined;
      renderExtensionStatuses([]);
    }
    if (primaryUiSelection && primaryUiFetch?.revision !== channel.uiRevision) {
      const request = (primaryUiFetch = { revision: channel.uiRevision });
      request.result = readWorkerUi(primaryUiSelection, request.revision).then(
        (data) => {
          if (primaryUiFetch === request && data.ok) renderExtensionStatuses(data.statuses ?? []);
          return data;
        },
        () => null,
      );
    }
  }

  function syncWorkerUi(channel) {
    syncPrimaryUi(channel);
    if (replyJump) return syncReplyJump();
    if (uiSelection !== primaryUiSelection) {
      const lostReply =
        !(controlsConnected && channel?.controlView) &&
        uiSubmission &&
        uiSelection?.channel === channel?.name &&
        uiSelection?.generation === (channel?.generation ?? null);
      uiSelection = primaryUiSelection;
      uiFetch = uiSubmission = undefined;
      renderWorkerDialog(null);
      el('workerUiHeading').hidden = true;
      el('workerUiFeedback').replaceChildren();
      showWorkerUiResult(lostReply ? uiDeliveryUnknown : '');
    }
    if (!uiSelection) return;
    if (!channel.waiting) renderWorkerDialog(null);
    const heading = el('workerUiHeading');
    heading.hidden = !channel.waiting;
    const title =
      '[#' + channel.name + (channel.nick ? ' / ' + channel.nick : '') + '] Pi needs a reply';
    if (channel.waiting && !uiForm && heading.textContent !== title) heading.textContent = title;
    updateWorkerUiVisibility();
    if (uiFetch?.revision !== channel.uiRevision)
      void loadWorkerUi(uiSelection, channel.uiRevision);
  }

  async function readWorkerUi(selection, revision, signal) {
    const { channel, view, generation } = selection;
    signal?.throwIfAborted();
    return board.dialog({ channel, view, generation, revision, ...targetFence(selection) }, ctx);
  }

  async function loadWorkerUi(selection, revision, jump) {
    const request = (uiFetch = { revision });
    try {
      const data = await (jump
        ? readWorkerUi(selection, revision, AbortSignal.timeout(5000))
        : primaryUiFetch.result);
      if (uiFetch !== request || uiSelection !== selection) return;
      if (jump) {
        if (!data.ok || !data.dialog || (jump.token && jump.token !== data.dialog.token))
          return unavailableReplyJump();
        if (!jump.token) showWorkerUiResult('');
        jump.token = data.dialog.token;
      }
      if (!data?.ok) {
        if (data?.error !== 'stale')
          showWorkerUiResult('Could not load extension UI. Switch away and back to check.');
        return;
      }
      renderWorkerDialog(data.dialog);
      const heading = el('workerUiHeading');
      const title =
        '[' +
        destinationLabel({ name: selection.channel, nick: selection.nick }) +
        '] Pi needs a reply' +
        (data.pending > 1 ? ' (' + data.pending + ' pending)' : '');
      if (data.dialog && heading.textContent !== title) heading.textContent = title;
      if (jump) {
        heading.hidden = false;
        updateWorkerUiVisibility();
        if (jump.focus?.()) heading.focus();
        jump.focus = undefined;
        return;
      }
      const feedback = (data.widgets ?? []).map((lines) => workerUiText('pre', lines.join('\n')));
      if (data.notice) {
        const notice = workerUiText('p', '[' + data.notice.severity + '] ' + data.notice.text);
        notice.className = 'worker-ui-notice';
        feedback.push(notice);
      }
      el('workerUiFeedback').replaceChildren(...feedback);
      updateWorkerUiVisibility();
    } catch {
      if (uiFetch === request && uiSelection === selection) {
        if (jump) unavailableReplyJump('Could not load that Pi request.');
        else showWorkerUiResult('Could not load extension UI. Switch away and back to check.');
      }
    }
  }

  async function submitWorkerUi(form, answer) {
    const selection = uiSelection;
    if (!selection || uiForm !== form || form.sending) return;
    uiSubmission = form;
    form.sending = true;
    // Disabling the active button drops native focus. Hand it off now, while
    // the reply UI owns it, rather than reclaiming it after asynchronous delivery.
    if (replyJump && form.buttons.includes(document.activeElement)) el('replyJumpDone').focus();
    for (const button of form.buttons) button.disabled = true;
    showWorkerUiResult('');
    let result = uiDeliveryUnknown;
    try {
      const data = await board.dialog(
        {
          channel: selection.channel,
          view: selection.view,
          generation: selection.generation,
          ...targetFence(selection),
          token: form.token,
          answer,
        },
        ctx,
      );
      if (data.ok) result = '';
      else if (data.error === 'stale') result = 'This request is no longer waiting for this reply.';
      else if (data.error === 'invalid') result = 'Pi needs a valid reply. Check your entry.';
    } catch {
      // A dropped connection is not proof that Pi did not receive the reply.
    }
    if (uiSelection !== selection || uiSubmission !== form) return;
    uiSubmission = undefined;
    if (
      replyJump &&
      (!result || result === uiDeliveryUnknown || result.startsWith('This request'))
    ) {
      return unavailableReplyJump(result || 'Reply sent.');
    }
    showWorkerUiResult(result);
    if (!result) return;
    try {
      await loadChannels();
      if (uiSelection === selection) {
        uiFetch = undefined;
        if (selection === primaryUiSelection) primaryUiFetch = undefined;
      }
      renderBoard();
    } catch {
      /* The event stream can refresh later. */
    }
    if (uiForm === form) {
      form.sending = false;
      for (const button of form.buttons) button.disabled = false;
    }
  }

  function showControlResult(text, commandError = false) {
    controlNoticeRevision++;
    const result = el('controlResult');
    result.textContent = text;
    result.className = commandError ? 'control-result command-rejection' : 'control-result';
    el('controlNotice').hidden = !text;
  }

  function resetControls() {
    closeSlash();
    controlEpoch++;
    closeStaleSessionDialog();
    showControlResult('');
  }

  function renderControls() {
    const channel = primaryTarget();
    const view =
      controlsConnected && !(channel?.roomId && reconciling) ? channel?.controlView || null : null;
    if (view !== controlView || controlToken !== channel?.targetToken) {
      controlView = view;
      controlToken = channel?.targetToken;
      resetControls();
    }
    const room = currentRoom();
    const waitText =
      controlsConnected && !reconciling
        ? (room?.members || [room])
            .filter((target) => target?.newSessionWait)
            .map(
              (target) =>
                (target.nick ? target.nick + ': ' : '') +
                '/new: Still waiting for Pi after ' +
                target.newSessionWait +
                ' seconds.',
            )
            .join(' ')
        : '';
    const wait = el('newSessionWait');
    if (wait.textContent !== waitText) wait.textContent = waitText;
    el('newSessionNotice').hidden = !waitText;
    renderSlash();
  }

  function slashCompletion() {
    if (screenshot?.fence.roomId) return;
    const text = composer.value;
    const cursor = composer.selectionEnd;
    if (text.includes('\n')) return;
    const open = offersCwdSuggestions && /^\/open\s+/i.exec(text);
    if (open) {
      const [prefix, name, flag] = openArgsPrefix.exec(text.slice(open[0].length));
      if (flag && /\s$/.test(prefix) && validOpenCwdName(name)) {
        const start = open[0].length + prefix.length;
        const operand = /^(?:"([^"]*)$|([^\s"]*)(?=\s|$))/.exec(text.slice(start));
        const end = start + (operand?.[0].length ?? 0);
        if (operand && cursor >= start && cursor <= end) {
          const channel = sanitizeTarget(name);
          if (
            channel !== 'lobby' &&
            ![...channels, ...closedRooms].some((c) => c.name === channel)
          ) {
            return { kind: 'cwd', token: operand[1] ?? operand[2], name: channel, start, end };
          }
        }
      }
    }
    const token = text.split(/\s/, 1)[0];
    if (token.toLowerCase() === '/compact' && text.trimEnd() !== token) return;
    if (token.startsWith('/') && cursor <= token.length) return { kind: 'command', token };
  }

  function cwdMatches(name, query) {
    if (cwdLookup?.name !== name) {
      const lookup = (cwdLookup = { name });
      Promise.resolve(board.cwds.value).then((paths) => {
        if (cwdLookup !== lookup) return;
        lookup.paths = paths;
        renderSlash();
      });
    }
    return cwdLookup.paths?.filter((cwd) => cwd.toLowerCase().includes(query)) ?? [];
  }

  function closeSlash() {
    if (!slashMatches.length) return;
    slashMatches = [];
    slashNavigated = false;
    el('slashList').hidden = true;
    el('slashList').replaceChildren();
    composer.removeAttribute('aria-activedescendant');
  }

  function selectSlash(index) {
    slashIndex = index;
    const options = el('slashList').children;
    for (let i = 0; i < options.length; i++) {
      options[i].setAttribute('aria-selected', String(i === index));
    }
    composer.setAttribute('aria-activedescendant', options[index].id);
    options[index].scrollIntoView({ block: 'nearest' });
  }

  function slashRank(name, query) {
    const lower = name.toLowerCase();
    if (lower === query) return 0;
    if (lower.startsWith(query)) return 1;
    let from = 0;
    for (const char of query) {
      from = lower.indexOf(char, from) + 1;
      if (!from) return -1;
    }
    return 2;
  }

  function slashCommandNames() {
    const room = currentRoom();
    const channel = room?.members
      ? memberTarget(
          room,
          room.members.find((m) => m.id === room.defaultMemberId),
        )
      : room;
    const workerNames =
      controlsConnected && channel?.type === 'owned' && channel.controlView
        ? channel.slashNames || []
        : [];
    const aliases =
      (room?.members ? controlsConnected && channel.controlView : controlView) && channel?.controls
        ? Object.keys(sessionAliases).filter((name) => {
            if (room?.members && name === '/compact') return false;
            const { requiresSettings, requiresIdle } = sessionAliases[name];
            return (
              (!requiresSettings || channel.sessionSettings) && (!requiresIdle || !channel.busy)
            );
          })
        : [];
    const workerCommands = workerNames
      .map((name) => '/' + name)
      .filter(
        (name) =>
          name.toLowerCase() !== slapCommand && !browserChatCommands.includes(name.toLowerCase()),
      );
    const sessionAvailable =
      controlsConnected &&
      (room?.members?.some((m) => m.sessionCommands) || channel?.sessionCommands);
    const reloadAvailable =
      controlsConnected && (room?.members?.some((m) => m.reloadReady) || channel?.reloadReady);
    const visibleBoardNames = boardNames.filter((name) => {
      if (name === '/followup' || name === '/notice') return !!room?.members;
      if (name === '/clearqueue') return channel?.type === 'owned';
      if (name === '/reload') return reloadAvailable;
      return sessionAvailable || name === '/new' || !workerSessionNames.includes(name);
    });
    if (controlsConnected && room?.members?.some((m) => m.controls)) aliases.push('/compact');
    return [...visibleBoardNames, slapCommand, ...aliases, ...workerCommands];
  }

  function renderSlash() {
    const target = slashCompletion();
    if (
      !target ||
      composing ||
      document.activeElement !== composer ||
      slashDismissed === composer.value
    ) {
      closeSlash();
      return;
    }
    const { token, kind } = target;
    const query = token.toLowerCase();
    const matches =
      kind === 'cwd'
        ? cwdMatches(target.name, query)
        : slashCommandNames()
            .map((name) => ({ name, rank: slashRank(name, query) }))
            .filter((match) => match.rank >= 0)
            .sort((a, b) => a.rank - b.rank || Number(b.name === token) - Number(a.name === token))
            .map((match) => match.name);
    if (!matches.length) {
      closeSlash();
      return;
    }
    const sameKind = kind === slashKind;
    if (
      sameKind &&
      matches.length === slashMatches.length &&
      matches.every((name, i) => name === slashMatches[i])
    )
      return;
    const selected = sameKind ? matches.indexOf(slashMatches[slashIndex]) : -1;
    if (selected < 0) slashNavigated = false;
    slashKind = kind;
    slashMatches = matches;
    const list = el('slashList');
    list.setAttribute('aria-label', kind === 'cwd' ? 'Host directories' : 'Slash commands');
    list.replaceChildren(
      ...matches.map((name, i) => {
        const option = document.createElement('li');
        option.id = 'slash-option-' + i;
        option.setAttribute('role', 'option');
        option.textContent = kind === 'command' ? (commandUsage[name] ?? name) : name;
        if (kind === 'command' && name === '/paste')
          option.textContent += ' · Paste from scrollback';
        if (kind === 'command' && name === '/compact' && currentRoom()?.members)
          option.textContent += ' [--nick <nick>] · primary by default';
        if (kind === 'command' && settingsPickerAction(name) && currentRoom()?.type === 'owned')
          option.textContent += ' · bare opens picker';
        option.onclick = () => {
          if (list.children[i] === option) insertSlash(name);
        };
        return option;
      }),
    );
    list.hidden = false;
    selectSlash(selected < 0 ? 0 : selected);
  }

  function readDraft() {
    return {
      text: composer.value,
      fence: draftFor,
      channel: currentChannel,
      navigation,
      revision: draftRevision,
    };
  }

  function unchangedDraft(request) {
    return (
      request.navigation === navigation &&
      request.revision === draftRevision &&
      !composing &&
      composer.value === request.text
    );
  }

  function consumeDraft(request, target) {
    if (!unchangedDraft(request)) return false;
    request.clearedRevision = ++draftRevision;
    if (target) {
      request.target = target;
      activeCommands.set(request.commandKey, request);
    }
    composer.value = '';
    draftFor = undefined;
    promptBrowse = undefined;
    slashDismissed = undefined;
    closeSlash();
    closeStaleSessionDialog();
    updateComposer();
    renderRecipient();
    return true;
  }

  function isActiveCommand(request) {
    return activeCommands.get(request.commandKey) === request;
  }

  function restoreDraft(request, retryNotice) {
    if (
      request.navigation !== navigation ||
      request.clearedRevision !== draftRevision ||
      composing ||
      composer.value
    )
      return false;
    draftRevision++;
    composer.value = request.text;
    draftFor = { ...request.fence, retryNotice };
    updateComposer();
    renderRecipient();
    return true;
  }

  function updateDraft(event) {
    if (!event?.isComposing && restoreStalePromptPreview()) return;
    promptBrowse = undefined;
    draftRevision++;
    closeStaleSessionDialog();
    const text = composer.value;
    if (!composing && !event?.isComposing) updateScreenshotRecipient(text);
    const { target, kickAddress } = sendTarget(text);
    const room = currentRoom();
    const plain = /^[^/!]/.test(text.trimStart());
    const notice = text.trimStart().split(/\s/, 1)[0].toLowerCase() === '/notice';
    const previousDraft = text.trim() ? draftFor : undefined;
    let chatRecipient = previousDraft?.chatRecipient;
    // Keep the notice roster if its prefix is removed and then put back.
    const noticeRecipient =
      chatRecipient?.revision !== undefined ? chatRecipient : previousDraft?.noticeRecipient;
    // null records that a draft started before it had a shared destination.
    if ((plain || notice) && !room?.members) chatRecipient ??= null;
    if (notice && noticeRecipient) {
      chatRecipient = noticeRecipient;
    } else if (
      notice &&
      room?.members &&
      chatRecipient !== null &&
      (!chatRecipient || chatRecipient.roomId === room.roomId)
    ) {
      chatRecipient = {
        roomId: room.roomId,
        revision: room.revision,
        multiple: true,
        members: room.members.map(({ nick, id }) => ({ nick, memberId: id })),
      };
    }
    if (plain && room?.members && chatRecipient !== null) {
      const { nick, nicks, escaped } = addressPrompt(text);
      const names = nicks ?? [nick ?? room.name];
      const previous = chatRecipient?.members ?? [];
      const fromNotice = chatRecipient?.revision !== undefined;
      const changed =
        !!nicks !== !!chatRecipient?.multiple ||
        names.join(',') !== previous.map((m) => m.nick).join(',');
      // Switching from /notice explicitly replaces its addressing; removing an ordinary list
      // (or a stale single prefix) still can't silently choose the default.
      const changedAddress =
        changed &&
        (nicks ||
          (target &&
            (nick ||
              (escaped && chatRecipient?.multiple) ||
              (!chatRecipient?.multiple &&
                room.members.some((m) => m.id === previous[0]?.memberId)))));
      if (
        !chatRecipient ||
        (room.roomId === chatRecipient.roomId && (fromNotice || changedAddress))
      ) {
        chatRecipient = {
          roomId: room.roomId,
          multiple: !!nicks,
          members: names.map((nick) => {
            const pinned = previous.find((m) => m.nick === nick);
            const m = room.members.find((m) => m.nick === nick);
            return (
              (!fromNotice && pinned) || {
                nick,
                memberId: m?.id,
                targetToken: m?.targetToken,
                view: m?.controlView,
                generation: m?.generation,
              }
            );
          }),
        };
      }
    }
    // A reason edit must not adopt a replacement guest or a new roster revision.
    const fence =
      kickAddress && kickAddress === previousDraft?.kickAddress
        ? previousDraft
        : {
            name: target?.name,
            generation: target?.generation,
            view: target?.controlView,
            targetToken: target?.targetToken,
            ...targetFence(target),
            revision: target?.revision,
          };
    draftFor = {
      ...fence,
      text,
      kickAddress,
      chatRecipient,
      noticeRecipient,
      openPrompt: sharedOpenPrompt(target, text, previousDraft),
      recalledPrompt: previousDraft?.recalledPrompt,
      retryPrompt: previousDraft?.retryPrompt,
    };
    renderRecipient();
    slashDismissed = undefined;
    if (el('controlResult').textContent === multilineCommandNotice) showControlResult('');
    updateComposer();
    closeSlash();
    renderSlash();
  }

  function insertSlash(name) {
    const target = slashCompletion();
    if (composing || !target || target.kind !== slashKind || !slashMatches.includes(name)) return;
    const { token, kind } = target;
    if (kind === 'cwd') {
      const prefix = composer.value.slice(0, target.start) + '"' + name + '"';
      composer.value = prefix + composer.value.slice(target.end);
      composer.focus();
      composer.setSelectionRange(prefix.length, prefix.length);
      updateDraft();
      return;
    }
    const suffix =
      composer.value.slice(token.length) ||
      (Object.hasOwn(sessionAliases, name) && !sessionAliases[name].args ? '' : ' ');
    composer.value = name + suffix;
    composer.focus();
    const end = name.length + (suffix ? 1 : 0);
    composer.setSelectionRange(end, end);
    updateDraft();
  }

  function composerKey(event) {
    if (composing || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    const enter = event.key === 'Enter';
    if (
      event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'c'
    ) {
      if (composer.selectionStart !== composer.selectionEnd || (!composer.value && !screenshot))
        return;
      event.preventDefault();
      composer.value = '';
      if (screenshot) removeScreenshot();
      updateDraft();
      return;
    }
    if (
      event.altKey &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.repeat &&
      event.key === 'ArrowUp' &&
      !composer.value &&
      !screenshot &&
      !pendingDraft &&
      !recalledDraft
    ) {
      const entry = [...displayed.values()].reverse().find(({ recallButton }) => recallButton);
      if (entry && queueDraftTarget(entry.row)) {
        event.preventDefault();
        return recallQueuedMessage(entry.row);
      }
    }
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    // Virtual keyboards may report Enter without a physical key code.
    if (enter && !event.isTrusted) return;
    if (enter && event.repeat) {
      event.preventDefault();
      return;
    }
    if (
      event.key === 'Tab' &&
      /^[A-Za-z0-9_-]+$/.test(composer.value) &&
      composer.selectionEnd === composer.value.length
    ) {
      const matches = currentRoom()?.members?.filter((m) =>
        m.nick.startsWith(composer.value.toLowerCase()),
      );
      if (matches?.length === 1) {
        event.preventDefault();
        insertNick(matches[0].nick);
        return;
      }
    }
    slashKey(event);
    if (!event.defaultPrevented && (event.key === 'ArrowUp' || event.key === 'ArrowDown'))
      browsePromptHistory(event);
    if (enter && !event.defaultPrevented) return handleSubmit(event);
  }

  function promptHistoryKey(targets) {
    if (targets.some((t) => t?.type !== 'owned' || !t.controlView || !t.conversationId)) return;
    return JSON.stringify([
      targets[0].name,
      targets[0].roomId,
      targets.map((t) => [t.memberId, t.generation, t.conversationId]),
    ]);
  }

  function promptDraftKey(text) {
    if (/^[!/]/.test(text.trimStart())) return;
    const { target, targets } = sendTarget(text);
    return promptHistoryKey(targets ?? [target]);
  }

  function rememberSentPrompt(prompt, result) {
    const { historyKey: key, draft: text, order, receipt } = prompt;
    if (!key || text.length > 32768 || receipt.presentation === 'board-held') return;
    if (
      receipt.recipients
        ? !receipt.recipients.every((r) => r.outcome === 'accepted')
        : !prompt.roomId && result.promptAccepted !== true
    )
      return;
    sentPromptHistory.push({ key, text, order });
    sentPromptHistory.sort((a, b) => b.order - a.order);
    if (sentPromptHistory.length > 50) sentPromptHistory.pop();
  }

  function restoreHistoryDraft() {
    const { text, fence, caret } = promptBrowse;
    promptBrowse = undefined;
    composer.value = text;
    composer.setSelectionRange(caret, caret);
    draftFor = fence;
    draftRevision++;
    updateComposer();
    renderRecipient();
    renderSlash();
  }

  function restoreStalePromptPreview() {
    if (composing) return false;
    const entry = promptBrowse?.entries[promptBrowse.index];
    if (!entry || promptDraftKey(entry.text) === entry.key) return false;
    restoreHistoryDraft();
    return true;
  }

  function browsePromptHistory(event) {
    if (
      screenshot ||
      !controlsConnected ||
      reconciling ||
      composer.selectionStart !== composer.selectionEnd
    )
      return;
    const up = event.key === 'ArrowUp';
    if (!promptBrowse && (!up || /^[!/]/.test(composer.value.trimStart()))) return;
    if (restoreStalePromptPreview()) {
      event.preventDefault();
      return;
    }
    const caret = composer.selectionStart;
    if (caret !== (up ? 0 : composer.value.length)) {
      if (!promptBrowse) return;
      // Changing direction on one visual line need not move a caret first.
      // In wrapped or multiline text the browser owns vertical movement.
      const { lineHeight, paddingTop, paddingBottom } = getComputedStyle(composer);
      if (
        composer.scrollHeight >
        parseFloat(lineHeight) + parseFloat(paddingTop) + parseFloat(paddingBottom) + 1
      )
        return;
    }
    const entries = promptBrowse?.entries ?? sentPromptHistory;
    const step = up ? 1 : -1;
    let index = (promptBrowse?.index ?? -1) + step;
    while (entries[index] && promptDraftKey(entries[index].text) !== entries[index].key)
      index += step;
    const entry = entries[index];
    if (!entry && !promptBrowse) return;
    event.preventDefault();
    if (index < 0) return restoreHistoryDraft();
    if (!entry) return;
    const browse = promptBrowse ?? {
      text: composer.value,
      fence: draftFor,
      caret,
      entries: entries.slice(),
    };
    composer.value = entry.text;
    const nextCaret = up ? 0 : composer.value.length;
    composer.setSelectionRange(nextCaret, nextCaret);
    draftFor = undefined;
    updateDraft();
    draftFor.recalledPrompt = entry.key;
    promptBrowse = { ...browse, index };
  }

  function slashKey(event) {
    if (
      event.key === 'Enter' &&
      ['/whois', '/notice', ...browserChatCommands].includes(
        composer.value.trimStart().split(/\s/, 1)[0].toLowerCase(),
      )
    )
      return;
    if (
      event.key === 'Enter' &&
      ['/scan', '/kill', '/help', '/session', '/clearqueue', ...workerSessionNames].includes(
        composer.value.trim().toLowerCase(),
      )
    )
      return;
    renderSlash();
    if (
      event.key === 'Escape' &&
      (slashMatches.length ||
        (cwdLookup && !cwdLookup.paths && slashCompletion()?.name === cwdLookup.name))
    ) {
      event.preventDefault();
      slashDismissed = composer.value;
      closeSlash();
      return;
    }
    if (!slashMatches.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      slashNavigated = true;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      selectSlash((slashIndex + step + slashMatches.length) % slashMatches.length);
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      const selected = slashMatches[slashIndex];
      if (event.key === 'Enter') {
        if (slashKind === 'cwd') return; // A typed path never requires selecting a suggestion.
        const text = composer.value.trim();
        const exact =
          text === '/compact' || settingsPickerAction(text)
            ? text
            : text.split(/\s/, 1)[0].toLowerCase() === slapCommand
              ? slapCommand
              : null;
        if (exact && (!slashNavigated || selected === exact)) return;
      }
      event.preventDefault();
      insertSlash(selected);
    }
  }

  const controlErrors = {
    stale: 'Target changed. Refresh and edit the draft before retrying.',
    idle: 'Pi is already idle.',
    unknown: 'Delivery unknown. Check this Pi session before resending.',
    capacity: 'No capacity available. Wait for a member or queue slot.',
    invalid: 'Enter a valid name, prompt, thinking level, or provider/model ID.',
    channel: 'Select a worker or attached terminal.',
    offline: 'Session offline. Reconnect and try again.',
    closing: 'The worker is still closing. Wait for it to exit, then retry.',
    disconnected: 'Session connection changed. Check it before retrying.',
    legacy: 'Update the terminal extension and run /troutline again.',
    mode: 'Queue clearing is only available for browser workers.',
    'needs-reply': 'Answer or cancel the Pi dialog before sending more work.',
    enrolling: 'A member is being added. Wait for the invite to finish, then try again.',
    busy: 'Wait for the session and any queued work to finish.',
    unsupported: 'This Pi version or mode does not support this session control safely.',
    unverified:
      'The terminal could not verify its board connection. Check /troutline before retrying.',
    timeout: 'No confirmation from Pi. Check the session before retrying.',
    'settings-worker':
      'Open the picker in a browser worker. For a terminal, enter the value or use its Pi picker.',
    'settings-read': 'Could not read choices from Pi. No change was sent.',
    'settings-empty': 'Pi has no available choices for this setting.',
    'settings-unconfirmed':
      'A previous action is unconfirmed. Close and reopen this worker before changing settings.',
  };
  const controlFailures = {
    compact: 'Compaction failed or was declined. It can require more conversation history.',
    model: 'Model not changed. Check the provider and model ID in Pi.',
  };

  function showSessionActionResult(action, data) {
    if (action === 'rename') showControlResult('Session renamed.');
    else if (action === 'compact') showControlResult('Compaction complete.');
    else if (action === 'thinking') showControlResult('Effective thinking: ' + data.level + '.');
    else if (action === 'model') showControlResult('Model changed for this session.');
  }

  function showSessionStatus(status) {
    const nick = status.nick ? status.nick + ': ' : '';
    const state = status.state ? ' · State: ' + status.state : '';
    if (!status.ok) {
      const message =
        controlErrors[status.error] ||
        (status.error === 'pending'
          ? 'Wait for the current session action to finish.'
          : 'Could not read session status.');
      showControlResult(nick + message + state);
      return;
    }
    const counts =
      status.messages !== undefined
        ? ' · ' +
          status.pending +
          ' queued · ' +
          status.messages +
          ' messages · ' +
          status.toolCalls +
          ' tool calls · ' +
          status.tokens +
          ' tokens'
        : '';
    showControlResult('Session snapshot · ' + nick + 'Thinking: ' + status.level + counts + state);
  }

  function logPinned() {
    return log.scrollHeight - log.clientHeight - log.scrollTop <= 2;
  }
  function renderWorkerStartup(room = currentRoom()) {
    const startup = !disconnected && room?.startup;
    let phase = '',
      time = '';
    if (startup) {
      const status =
        room.status === 'still starting'
          ? 'Still waiting for ' + startup.nick + ' to join #' + room.name
          : 'Connecting to ' + startup.nick;
      phase = bitchxNoticeBanner + status + '…';
      time = ' [Startup: ' + ((performance.now() - startup.startedAt) / 1000).toFixed(1) + 's]';
      startupTimer ??= setInterval(renderWorkerStartup, 100);
    } else if (startupTimer !== undefined) {
      clearInterval(startupTimer);
      startupTimer = undefined;
    }
    if (workerStartupPhase.textContent !== phase) workerStartupPhase.textContent = phase;
    if (workerStartupTime.textContent !== time) workerStartupTime.textContent = time;
  }

  function prependStartupSplash() {
    if (showedStartup || !logChannel || loadingHistory) return;
    showedStartup = true;
    log.prepend(el('bitchxSplash').content.cloneNode(true));
  }

  function boardOutcomeLabel(id, memberId) {
    const result = queueOutcomes.find((q) => q.id === id && q.memberId === memberId);
    // Empty suppresses a confirmed handoff; undefined means no retained outcome.
    return {
      'handed-off': '',
      dropped: 'dropped before delivery',
      failed: 'Pi refused delivery',
      unknown: 'delivery unknown',
    }[result?.outcome];
  }

  function deliveryLabel(row, atReceipt = false) {
    const queued = queuedPromptIds.has(row.id);
    if (row.recipients?.length) {
      if (!row.recipients.every((r) => r.outcome)) return '';
      return row.recipients
        .map(({ memberId, nick, outcome, disposition, error }) => {
          if (outcome === 'held' && atReceipt) return nick + ': board-held at receipt';
          const label =
            outcome === 'held'
              ? (boardOutcomeLabel(row.id, memberId) ?? (queued ? 'board-held at receipt' : ''))
              : outcome === 'accepted' && disposition === 'queued'
                ? 'queued in Pi at receipt'
                : outcome === 'unknown'
                  ? 'delivery unknown'
                  : outcome === 'not sent' && error
                    ? 'not sent: ' + (controlErrors[error] || error)
                    : outcome;
          return label && nick + ': ' + label;
        })
        .filter(Boolean)
        .join('; ');
    }
    if (row.presentation === 'board-held') {
      return (
        boardOutcomeLabel(row.id, row.targetMemberId ?? currentRoom()?.id) ??
        (queued ? 'queued' : '')
      );
    }
    if (queued) return 'queued';
    if (matchesLocalPrompt(row, nativeQueueReceipts.get(row.id))) return 'queued in Pi at receipt';
    return '';
  }

  function setDeliveryLabel(node, text) {
    const body = node?.querySelector('.chat-body');
    if (!body) return;
    const suffix = body.querySelector('.prompt-suffix');
    if (!text) {
      if (suffix) body.removeChild(suffix);
      return;
    }
    const label = suffix ?? workerUiText('span', '');
    const content = ' [' + text + ']';
    if (label.textContent !== content) label.textContent = content;
    if (!suffix) {
      label.className = 'prompt-suffix';
      body.appendChild(label);
    }
  }

  function renderQueuedPrompts() {
    const room = currentRoom();
    const matchesLog =
      room &&
      room.name === logChannel &&
      room.roomId === logRoomId &&
      room.generation === logGeneration;
    const next = new Set(matchesLog ? room.queuedPromptIds : undefined);
    const removed = [...queuedPromptIds].filter((id) => !next.has(id));
    const added = [...next].filter((id) => !queuedPromptIds.has(id));
    const outcomes = (matchesLog && room.queueOutcomes) || [];
    if (
      !removed.length &&
      !added.length &&
      JSON.stringify(outcomes) === JSON.stringify(queueOutcomes)
    )
      return;
    const changed = new Set([
      ...removed,
      ...added,
      ...queueOutcomes.map((q) => q.id),
      ...outcomes.map((q) => q.id),
    ]);
    const pinned = logPinned();
    queuedPromptIds = next;
    queueOutcomes = outcomes;
    for (const id of changed) {
      const entry = displayed.get(id);
      if (entry && !entry.recalled) setDeliveryLabel(entry.node, deliveryLabel(entry.row));
    }
    if (next.has(pasteState?.rowId) || pasteState?.rows?.some((row) => next.has(row.id)))
      el('pasteDialog').close();
    renderLocalPrompts();
    if (pinned) log.scrollTop = log.scrollHeight;
  }

  function queueDraftTarget(row) {
    const room = currentRoom();
    if (!room?.recallablePromptIds?.includes(row.id) || room.roomId !== row.roomId) return;
    const member = room.members?.find((m) => m.id === row.targetMemberId);
    const target = room.members ? member && memberTarget(room, member) : room;
    if (
      target?.type === 'owned' &&
      (target.generation ?? null) === (row.generation ?? null) &&
      queueDraftCurrent(target)
    )
      return target;
  }

  function queueDraftCurrent(target) {
    const room = currentRoom();
    if (
      !controlsConnected ||
      reconciling ||
      rosterNeedsRefresh ||
      historyFailed ||
      room?.name !== target.name ||
      room.roomId !== target.roomId
    )
      return false;
    const now = room.members ? room.members.find((m) => m.id === target.memberId) : room;
    return (
      now?.online &&
      now.targetToken === target.targetToken &&
      now.controlView &&
      now.controlView === target.controlView &&
      now.generation === target.generation &&
      now.conversationId &&
      now.conversationId === target.conversationId
    );
  }

  function renderRecallButton(entry) {
    if (!entry || entry.row.presentation !== 'board-held') return;
    if (entry.recalled || !queueDraftTarget(entry.row)) {
      if (entry.recallButton) entry.node.removeChild(entry.recallButton);
      entry.recallButton = undefined;
      return;
    }
    if (!entry.recallButton) {
      const button = pasteButton('Recall to edit', () => recallQueuedMessage(entry.row));
      button.className += ' queue-recall';
      button.setAttribute(
        'title',
        'Recall this queued message without sending it (Alt+Up recalls the latest)',
      );
      entry.recallButton = button;
      entry.node.appendChild(button);
    }
    entry.recallButton.disabled = !!recalledDraft;
  }

  function renderQueueDraft() {
    for (const entry of displayed.values()) renderRecallButton(entry);
    const draft = recalledDraft;
    el('queueDraft').hidden = !draft?.id;
    if (!draft?.id) return;
    const active = queueDraftCurrent(draft.target);
    el('queueDraftLabel').textContent = 'Recalled draft for ' + destinationLabel(draft.target);
    el('queueDraftText').readOnly = draft.sending || draft.locked;
    el('queueDraftSend').disabled = !active || draft.sending || draft.locked;
    el('queueDraftDiscard').disabled = draft.sending;
    el('queueDraftNotice').textContent =
      draft.notice ||
      (!active &&
        (currentChannel !== draft.target.name
          ? 'Return to #' + draft.target.name + ' to send.'
          : 'The original Pi changed or is unavailable. Sending is disabled.')) ||
      '';
  }

  async function queueDraftRequest(action, target, id, text) {
    try {
      return await board.queueDraft(
        {
          action,
          id,
          ...(text === undefined ? {} : { text }),
          channel: target.name,
          ...targetFence(target),
          view: target.controlView,
          generation: target.generation ?? null,
          conversationId: target.conversationId,
        },
        ctx,
      );
    } catch {
      /* The board may have acted before the connection failed. */
    }
  }

  async function recallQueuedMessage(row) {
    const target = queueDraftTarget(row);
    if (!target || loadingHistory || recalledDraft) return;
    if (composer.value || composing || screenshot || pendingDraft) {
      showControlResult(
        'Finish or clear the current draft before recalling a queued message.',
        true,
      );
      return;
    }
    const before = readDraft();
    const draft = (recalledDraft = { target });
    renderQueueDraft();
    const result = await queueDraftRequest('recall', target, row.id);
    if (
      typeof result?.draftId !== 'string' ||
      typeof result.text !== 'string' ||
      result.ok !== true
    ) {
      recalledDraft = undefined;
      renderQueueDraft();
      if (before.navigation === navigation && queueDraftCurrent(target))
        showControlResult(
          result?.error === 'not-held'
            ? 'This message is no longer held by the board.'
            : 'Could not confirm recall. Check the queue and transcript.',
          true,
        );
      return;
    }
    draft.id = result.draftId;
    el('queueDraftText').value = result.text;
    renderQueueDraft();
    if (unchangedDraft(before) && queueDraftCurrent(target)) el('queueDraftText').focus();
  }

  async function sendQueueDraft() {
    const draft = recalledDraft;
    if (!draft?.id || draft.sending || draft.locked || !queueDraftCurrent(draft.target)) return;
    const text = el('queueDraftText').value.trim();
    if (!isPlainPrompt(text) || new TextEncoder().encode(text).length > 32768) {
      draft.notice = 'Enter plain prompt text (up to 32 KiB), not a command.';
      renderQueueDraft();
      return;
    }
    const at = navigation,
      connection = connectionEpoch;
    draft.sending = true;
    draft.notice = 'Sending…';
    renderQueueDraft();
    const result = await queueDraftRequest('send', draft.target, draft.id, text);
    if (recalledDraft !== draft) return;
    draft.sending = false;
    if (result?.ok && ['queued', 'started', 'handled'].includes(result.disposition)) {
      recalledDraft = undefined;
      el('queueDraftText').value = '';
      renderQueueDraft();
      if (at === navigation && connection === connectionEpoch && queueDraftCurrent(draft.target))
        showControlResult(
          result.disposition === 'queued'
            ? 'Edited message queued.'
            : 'Pi accepted the edited message.',
        );
      return;
    }
    if (!result || result.ok || result.error === 'unknown') {
      draft.locked = true;
      draft.notice = 'Could not confirm delivery here. Check the original Pi before resending.';
    } else if (result.error === 'stale') {
      draft.locked = true;
      draft.notice = 'This draft expired or the original Pi changed. Message not sent.';
    } else {
      draft.notice =
        controlErrors[result.error] || 'Message not sent. Try again when the original Pi is ready.';
    }
    renderQueueDraft();
  }

  function discardQueueDraft() {
    const draft = recalledDraft;
    if (!draft?.id || draft.sending) return;
    recalledDraft = undefined;
    el('queueDraftText').value = '';
    renderQueueDraft();
    if (!draft.locked) void queueDraftRequest('discard', draft.target, draft.id);
  }

  function samePromptChannel(prompt, name, roomId, generation) {
    return (
      prompt.channel === name &&
      prompt.roomId === roomId &&
      (!!roomId || prompt.startingSession || prompt.generation === (generation ?? null))
    );
  }

  function newSubmissionId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  }

  function storePromptImage(prompt, messageId) {
    if (!prompt.imageFile) return;
    void saveLocalScreenshot(messageId, prompt.imageFile);
    delete prompt.imageFile;
  }

  function matchesLocalPrompt(row, prompt) {
    return (
      prompt &&
      row?.submissionId === prompt.submissionId &&
      (prompt.recipients ||
        prompt.startingSession ||
        prompt.generation === (row.generation ?? null)) &&
      samePromptChannel(prompt, row.channel, row.roomId, row.generation) &&
      row.targetMemberId === prompt.targetMemberId &&
      row.kind === 'chat' &&
      row.assistant === false &&
      (!prompt.image ||
        (row.presentation === 'screenshot' &&
          typeof row.id === 'string' &&
          !!row.id &&
          row.text === prompt.imageMarker &&
          (!prompt.roomId || (Number.isSafeInteger(row.roomSequence) && row.roomSequence > 0)) &&
          (!prompt.messageId || prompt.messageId === row.id))) &&
      (!prompt.recipients ||
        (Array.isArray(row.recipients) &&
          row.text === prompt.text &&
          row.author === prompt.author &&
          row.recipients.length === prompt.recipients.length &&
          row.recipients.every(
            (r, i) =>
              r.memberId === prompt.recipients[i].memberId && r.nick === prompt.recipients[i].nick,
          ))) &&
      (!prompt.quote ||
        (typeof row.id === 'string' &&
          row.id &&
          (row.generation ?? null) === prompt.generation &&
          row.text === prompt.text &&
          row.author === prompt.author))
    );
  }

  function acceptPromptEcho(row) {
    const prompt = localPrompts.get(row.submissionId);
    if (!matchesLocalPrompt(row, prompt)) return;
    if (prompt.image) {
      storePromptImage(prompt, row.id);
      if (
        queuedScreenshot?.id === row.id &&
        row.channel === currentChannel &&
        screenshotNotice === screenshotQueued
      ) {
        screenshotNotice = '';
        queuedScreenshot = undefined;
        renderScreenshot();
      }
    }
    return localPrompts.delete(row.submissionId);
  }

  function appendLog(node) {
    log.insertBefore(node, log.contains(localRows) ? localRows : null);
  }

  function renderLocalPrompts() {
    localRows.replaceChildren();
    for (const [id, prompt] of localPrompts) {
      const { receipt } = prompt;
      const failed = !receipt && ['not sent', 'delivery unknown'].includes(prompt.status);
      if (
        failed &&
        currentChannel === 'lobby' &&
        !channels.some((c) => c.name === prompt.channel && c.roomId === prompt.roomId)
      ) {
        const nicks = prompt.recipients?.map((r) => r.nick).join(', ') || prompt.nickAtWrite;
        const origin = 'Original destination #' + prompt.channel + (nicks ? ' → ' + nicks : '');
        appendSendEvent(
          'lobby',
          origin,
          '[' +
            prompt.status +
            '] ' +
            prompt.error +
            '\n' +
            (prompt.quote ? prompt.text : prompt.draft),
          { parent: localRows, ts: prompt.ts, local: true },
        );
        continue;
      }
      // Failed text is otherwise visible only in the originating ordinary log.
      if (
        failed
          ? prompt.channel !== currentChannel || prompt.roomId !== logRoomId
          : !samePromptChannel(prompt, currentChannel, logRoomId, logGeneration)
      )
        continue;
      if (
        receipt &&
        (displayed.has(receipt.id) ||
          (!loadingHistory && logRoomId && !prompt.image && receipt.roomSequence <= tailSequence))
      ) {
        // Avoid drawing the receipt twice, but don't retire it based on a cached row.
        if (!previewIds.has(receipt.id)) localPrompts.delete(id);
        continue;
      }
      if (prompt.restored) {
        localPrompts.delete(id);
        if (prompt.recipients) appendListRejection(prompt);
        else
          appendSendEvent(prompt.channel, prompt.nickAtWrite || '', 'Not sent. ' + prompt.error, {
            ts: prompt.ts,
            local: true,
          });
        continue;
      }
      const outcome =
        !receipt && prompt.messageId
          ? boardOutcomeLabel(prompt.messageId, prompt.queueMemberId)
          : undefined;
      if (outcome === '') {
        // A held screenshot has no receipt row. Only its saved marker belongs in the transcript.
        localPrompts.delete(id);
        continue;
      }
      const queueLabel =
        outcome ??
        (prompt.status === 'queued' &&
          !queuedPromptIds.has(prompt.messageId) &&
          'board-held at receipt');
      const node = appendMsgDom(
        receipt ??
          ((failed || queueLabel) && !prompt.quote ? { ...prompt, text: prompt.draft } : prompt),
        localRows,
      );
      if (!receipt) {
        const label = workerUiText('span', ' [' + (queueLabel || prompt.status) + ']');
        label.className = 'prompt-suffix';
        node.querySelector('.chat-body').appendChild(label);
        if (failed) {
          const error = prompt.blocked?.length
            ? prompt.blocked
                .map(({ nick, error }) => nick + ': ' + (controlErrors[error] || error))
                .join('; ')
            : prompt.error;
          const reason = workerUiText('span', ' ' + error);
          reason.className = 'prompt-error';
          node.appendChild(reason);
        }
        if (prompt.restoreImage) {
          const restore = workerUiText('button', 'Restore image and caption');
          restore.type = 'button';
          restore.className = 'queue-recall';
          restore.onclick = prompt.restoreImage;
          node.appendChild(restore);
        }
      }
    }
    if (localRows.childElementCount && !log.contains(localRows)) log.appendChild(localRows);
    else if (!localRows.childElementCount && log.contains(localRows)) log.removeChild(localRows);
  }

  function quoteTargets() {
    if (!controlsConnected || reconciling || rosterNeedsRefresh) return [];
    return channels
      .flatMap((room) => (room.members ? room.members.map((m) => memberTarget(room, m)) : [room]))
      .filter(
        (t) => t.type === 'owned' && t.online && t.controlView && t.conversationId && !t.waiting,
      );
  }

  function quoteTargetCurrent(target) {
    return quoteTargets().some(
      (now) =>
        now.name === target.name &&
        now.roomId === target.roomId &&
        now.memberId === target.memberId &&
        now.targetToken === target.targetToken &&
        now.controlView === target.controlView &&
        now.generation === target.generation &&
        now.conversationId === target.conversationId,
    );
  }

  function pasteButton(label, run) {
    const button = workerUiText('button', label);
    button.type = 'button';
    button.className = 'pill';
    button.onclick = run;
    return button;
  }

  function pasteEligible(row) {
    return (
      row.channel === currentChannel &&
      typeof row.id === 'string' &&
      row.id &&
      row.kind === 'chat' &&
      typeof row.assistant === 'boolean' &&
      !queuedPromptIds.has(row.id) &&
      (!row.presentation || row.presentation === 'channel-notice') &&
      !row.requestId &&
      typeof row.author === 'string' &&
      typeof row.text === 'string' &&
      row.text.trim() &&
      typeof row.ts === 'string' &&
      Number.isFinite(Date.parse(row.ts)) &&
      !/(?:^|\n)\[image attached\]$/.test(row.text)
    );
  }

  function recordedNick(row) {
    return row.author.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�');
  }

  function showPastePicker() {
    const dialog = el('pasteDialog');
    const rows = [...displayed.values()]
      .map(({ row }) => row)
      .filter(pasteEligible)
      .reverse();
    const state = (pasteState = { rows });
    const title = workerUiText('h2', 'Paste from scrollback');
    title.id = 'pasteDialogTitle';
    title.tabIndex = -1;
    const list = document.createElement('div');
    list.className = 'paste-rows';
    const cancel = pasteButton('Cancel', () => dialog.close());
    for (const [index, row] of rows.entries()) {
      const text = row.text.trimStart();
      const snippet = text
        .slice(0, 100)
        .replace(/\s+/g, ' ')
        .replace(/[\p{Cc}\p{Cf}]/gu, '�');
      const label =
        rows.length -
        index +
        ' · ' +
        recordedNick(row).slice(0, 64) +
        ' · ' +
        new Date(row.ts).toISOString() +
        '\n' +
        snippet +
        (text.length > 100 ? '…' : '');
      list.append(
        pasteButton(label, () => {
          if (
            pasteState !== state ||
            !dialog.open ||
            displayed.get(row.id)?.row !== row ||
            !pasteEligible(row)
          )
            return;
          choosePasteTarget(dialog, title, row, cancel);
        }),
      );
    }
    const hint = rows.length
      ? 'Choose a saved message from #' + currentChannel + '.'
      : 'No eligible saved messages are loaded in #' + currentChannel + '.';
    dialog.replaceChildren(title, workerUiText('p', hint), list, cancel);
    if (!dialog.open) dialog.showModal();
    title.focus();
  }

  function choosePasteTarget(dialog, title, row, cancel) {
    const origin = 'From #' + row.channel + ' · ' + recordedNick(row) + ' · ' + row.ts;
    const state = (pasteState = { origin, rowId: row.id });
    const targets = quoteTargets();
    title.textContent = 'Choose a browser worker';
    const status = workerUiText(
      'p',
      targets.length
        ? 'Nothing is sent until you press Send.'
        : 'No ready browser worker is available. Close and try again when a worker is ready.',
    );
    status.setAttribute('role', 'status');
    const actions = document.createElement('div');
    actions.className = 'worker-ui-actions';
    actions.append(
      ...targets.map((target) =>
        pasteButton(destinationLabel(target), () => {
          if (pasteState !== state || !dialog.open) return;
          if (!quoteTargetCurrent(target)) {
            status.textContent =
              destinationLabel(target) + ' changed or became unavailable. Close and choose again.';
            return;
          }
          showQuoteDraft(dialog, state, target, row.text);
        }),
      ),
      cancel,
    );
    dialog.replaceChildren(title, workerUiText('p', origin), status, actions);
    title.focus();
  }

  function showQuoteDraft(dialog, state, target, excerpt) {
    const title = workerUiText('h2', 'Quote to ' + destinationLabel(target));
    title.id = 'pasteDialogTitle';
    title.tabIndex = -1;
    const label = workerUiText('label', 'Edit the quote, keep an excerpt, or add a question');
    const field = document.createElement('textarea');
    field.id = 'quoteDraft';
    label.htmlFor = field.id;
    field.rows = 8;
    const prefill = excerpt + '\n\n';
    field.value = prefill;
    const initial = field.value;
    const status = workerUiText('p', 'This is a separate draft. It won’t replace any room draft.');
    status.setAttribute('role', 'status');
    const actions = document.createElement('div');
    actions.className = 'worker-ui-actions';
    const cancel = pasteButton('Cancel', () => dialog.close());
    const send = pasteButton('Send', async () => {
      if (pasteState !== state || !dialog.open || send.disabled) return;
      if (!quoteTargetCurrent(target)) {
        status.textContent =
          'Destination changed or became unavailable. Nothing was sent. Close and choose again.';
        return;
      }
      const value = field.value;
      if (!value.trim()) {
        status.textContent = 'Enter the quote or a question before sending.';
        return;
      }
      // Textareas normalize line endings. Keep the raw excerpt when the user only appends.
      const quote =
        value === initial
          ? excerpt
          : value.startsWith(initial)
            ? prefill + value.slice(initial.length)
            : value;
      const text = state.origin + '\n\n' + quote;
      const generation = target.generation ?? null;
      const submissionId = newSubmissionId();
      const body = JSON.stringify({
        channel: target.name,
        view: target.controlView,
        generation,
        ...targetFence(target),
        quoteConversation: target.conversationId,
        text,
        author: localNick,
        submissionId,
      });
      const payload = quotePrompt(text);
      const utf8 = new TextEncoder();
      if (utf8.encode(payload).length > 32768 || utf8.encode(body).length > 65536) {
        status.textContent = 'Shorten the excerpt or your question before sending.';
        return;
      }
      send.disabled = field.readOnly = true;
      status.textContent = 'Sending to ' + destinationLabel(target) + '…';
      const prompt = {
        submissionId,
        quote: true,
        channel: target.name,
        roomId: target.roomId,
        targetMemberId: target.memberId,
        generation,
        nickAtWrite: target.nick,
        kind: 'chat',
        assistant: false,
        author: localNick,
        text: payload,
        ts: new Date().toISOString(),
        draft: field.value,
        status: 'sending',
      };
      localPrompts.set(submissionId, prompt);
      renderLocalPrompts();
      const result = await postPrompt(prompt, body);
      if (pasteState !== state || !dialog.open) return;
      if (result.status === 'accepted') {
        dialog.close();
        showControlResult('Quote accepted for ' + destinationLabel(target) + '.');
      } else {
        status.textContent = result.error || 'Quote was not sent. Try again.';
        field.readOnly = false;
        if (result.status === 'not sent' && !result.stale) send.disabled = false;
      }
    });
    actions.append(send, cancel);
    dialog.replaceChildren(title, workerUiText('p', state.origin), label, field, status, actions);
    title.focus();
  }

  el('pasteDialog').addEventListener('close', () => {
    if (!el('pasteDialog').open) pasteState = undefined;
  });

  function chatMarkdown(row) {
    return !plainView && row.kind === 'chat' && row.assistant === true
      ? globalThis.renderAssistantMarkdown?.(row.text)
      : null;
  }

  function chatBody(row, formatted) {
    const body = document.createElement(formatted ? 'div' : 'span');
    body.className = formatted ? 'chat-body formatted' : 'chat-body';
    body.append(formatted ?? row.text);
    return body;
  }

  function setChatView(mode) {
    localStorage.setItem('pi_troutline_view', mode);
    if (plainView === (mode === 'plain')) return;
    plainView = mode === 'plain';
    const pinned = logPinned();
    const rows = [...displayed.values()];
    const top = pinned ? 0 : log.getBoundingClientRect().top;
    const anchor =
      !pinned && rows.find(({ node }) => node.getBoundingClientRect().bottom > top)?.node;
    const before = anchor && anchor.getBoundingClientRect().top;
    for (const { row, node } of rows) {
      if (row.kind !== 'chat' || row.assistant !== true) continue;
      const body = node.querySelector('.chat-body');
      const formatted = chatMarkdown(row);
      if (!formatted && body.className !== 'chat-body formatted') continue;
      const replacement = chatBody(row, formatted);
      for (const child of Array.from(body.children)) {
        if (child.className === 'ts' || child.className === 'prompt-suffix')
          replacement.append(child);
      }
      if (body.contains(document.activeElement)) log.focus({ preventScroll: true });
      node.insertBefore(replacement, body);
      node.removeChild(body);
    }
    if (pinned) log.scrollTop = log.scrollHeight;
    else if (anchor) {
      const bounds = anchor.getBoundingClientRect();
      log.scrollTop += Math.min(bounds.top - before, bounds.bottom - top - 1);
    }
  }

  function appendSendEvent(channel, nick, reason, { parent = log, ts, local = false } = {}) {
    const text = nick ? nick + ': ' + reason : reason;
    return appendMsgDom(
      {
        channel,
        ts,
        kind: 'system',
        text,
        presentation: { type: local ? 'send-rejection' : 'notice', start: 0, end: nick.length },
      },
      parent,
    );
  }

  function appendListRejection({ channel, blocked, error }, parent = log) {
    if (!blocked?.length)
      return appendSendEvent(channel, '', error || 'Nothing sent. Try again.', {
        parent,
        local: true,
      });
    let node;
    for (const { nick, error } of blocked) {
      node = appendSendEvent(channel, nick, (controlErrors[error] || error) + ' Nothing sent.', {
        parent,
        local: true,
      });
    }
    return node;
  }

  function appendMsgDom(m, parent = log, before) {
    if (m.channel !== currentChannel || (m.id && displayed.has(m.id))) return;
    const div = document.createElement('div');
    const hhmm = typeof m.ts === 'string' ? formatLocalTime(new Date(m.ts)) : '';
    const time = hhmm ? '[' + hhmm + ']' : '';
    const presentation = m.presentation;
    let refreshScreenshotMarker;
    if (m.kind === 'system' && presentation?.type === 'worker-join') {
      div.className = 'msg system bitchx-join';
      const stamp = workerUiText('span', time);
      stamp.className = 'ts';
      const nick = workerUiText('span', presentation.nick ?? 'pi-' + m.channel);
      nick.className = 'bitchx-join-nick';
      const host = workerUiText('span', 'pi@' + presentation.directory);
      host.className = 'bitchx-join-host';
      host.setAttribute('title', presentation.cwd);
      const open = workerUiText('span', ' [');
      const close = workerUiText('span', ']');
      open.className = close.className = 'bitchx-join-bracket';
      for (const part of [
        stamp,
        workerUiText('span', bitchxNoticeBanner),
        nick,
        open,
        host,
        close,
        workerUiText('span', ' has joined #' + m.channel + joinDuration(presentation.startupMs)),
      ])
        div.appendChild(part);
    } else if (m.kind === 'system' && presentation?.type === 'kick') {
      div.className = 'msg system';
      const stamp = workerUiText('span', time);
      stamp.className = 'ts';
      const bracket = (char) => {
        const span = workerUiText('span', char);
        span.className = 'bitchx-kick-bracket';
        return span;
      };
      const label = workerUiText('span', 'TL');
      label.className = 'bitchx-notice-highlight';
      div.append(stamp, bracket('['), label, bracket(']'));
      let start = 4;
      for (const index of presentation.brackets) {
        div.append(m.text.slice(start, index), bracket(m.text[index]));
        start = index + 1;
      }
      div.append(m.text.slice(start));
    } else if (m.kind === 'system') {
      div.className = presentation === 'whois' ? 'msg system whois' : 'msg system';
      const prefix =
        presentation?.type === 'send-rejection'
          ? ''
          : '<span class="bitchx-system-marker">' + bitchxNoticeBanner.trimEnd() + '</span> ';
      // Render only the board's marked reference. If the copy changes in a
      // later build, the saved notice still shows its original text.
      let body =
        presentation === 'command-reference' && m.text === commandReference.text
          ? commandReference.html
          : escapeHtml(m.text);
      if (presentation?.type === 'send-rejection') {
        const { end } = presentation;
        if (end)
          body =
            '<span class="send-rejection-nick">' +
            escapeHtml(m.text.slice(0, end)) +
            '</span><span class="send-rejection-colon">:</span>' +
            escapeHtml(m.text.slice(end + 1));
      } else if (presentation?.type === 'notice') {
        const { start, end, detailsStart } = presentation;
        body =
          escapeHtml(m.text.slice(0, start)) +
          '<span class="bitchx-notice-highlight">' +
          escapeHtml(m.text.slice(start, end)) +
          '</span>' +
          escapeHtml(m.text.slice(end, detailsStart));
        if (detailsStart !== undefined) {
          body +=
            '<details><summary>Startup details</summary>' +
            escapeHtml(m.text.slice(detailsStart + 1)) +
            '</details>';
        }
      }
      div.innerHTML = `<span class="ts">${time}</span>${prefix}${body}`;
    } else {
      // Rows without an assistant flag keep their original color.
      const isHuman = (m.assistant ?? m.author !== localNick) === false;
      const cls = isHuman ? 'human' : 'agent';
      div.className = `msg ${isHuman ? 'chat-human' : 'chat-agent'}`;
      let prefix;
      if (presentation === 'channel-notice') {
        prefix = '[notice(#' + escapeHtml(m.channel) + ')]';
      } else {
        const to =
          m.recipients?.map((r) => r.nick).join(', ') || (m.targetMemberId && m.nickAtWrite);
        const nick = escapeHtml(m.author + (to ? ' → ' + to : ''));
        const bracket = isHuman && m.author === localNick ? 'chat-bracket sent' : 'chat-bracket';
        prefix = `<span class="${bracket}">&lt;</span>${nick}<span class="${bracket}">&gt;</span>`;
      }
      const formatted = chatMarkdown(m);
      const savedScreenshot = isScreenshotMarker(m);
      // The HTML parser normalizes CRs and NULs even in escaped text.
      const useDom = savedScreenshot || formatted || plainView || /[\r\0]/.test(m.text);
      const literal = useDom ? '' : `<span class="chat-body">${escapeHtml(m.text)}</span>`;
      div.innerHTML = `<span class="ts">${time}</span><span class="nick ${cls}">${prefix}</span> ${literal}`;
      if (useDom) {
        const body = chatBody(m, formatted);
        if (savedScreenshot) refreshScreenshotMarker = localScreenshotMarker(m, body);
        div.append(body);
      }
    }
    if (m.requestId) {
      const reference = document.createElement('span');
      reference.className = 'ts';
      reference.textContent = ' [request ' + m.requestId + ']';
      (div.querySelector('.chat-body') || div).appendChild(reference);
    }
    if (before) log.insertBefore(div, before);
    else if (parent === log) appendLog(div);
    else parent.appendChild(div);
    if (parent !== localRows && (m.id || m.kind === 'chat'))
      displayed.set(m.id || div, { row: m, node: div, refreshScreenshotMarker });
    void refreshScreenshotMarker?.();
    if (m.kind === 'chat' && m.id) {
      const label = deliveryLabel(m);
      if (label) setDeliveryLabel(div, label);
    }
    if (m.presentation === 'board-held') renderRecallButton(displayed.get(m.id));
    if (presentation?.type === 'queue-recall') {
      const entry = displayed.get(presentation.rowId);
      if (entry) {
        entry.recalled = true;
        setDeliveryLabel(entry.node, '');
        const label = workerUiText('span', ' [recalled before delivery]');
        label.className = 'recalled-suffix';
        (entry.node.querySelector('.chat-body') || entry.node).appendChild(label);
        renderRecallButton(entry);
      }
    }
    return div;
  }

  function sameHistoryFence(room, { roomId, generation }) {
    return room?.roomId === roomId && (room?.generation ?? null) === (generation ?? null);
  }

  function matchesConversation(msg, generation) {
    const rowGeneration = msg.generation ?? null;
    // Unscoped system rows, such as joins, belong to the room, not a conversation.
    return (
      rowGeneration === (generation ?? null) || (rowGeneration === null && msg.kind === 'system')
    );
  }

  function matchesLogFence(msg) {
    // Shared rooms order all members' generations on the same room sequence.
    return msg.roomId === logRoomId && (!!logRoomId || matchesConversation(msg, logGeneration));
  }

  function matchesLiveScreenshot(msg) {
    if (disconnected || !Number.isSafeInteger(msg.roomSequence) || msg.roomSequence <= 0)
      return false;
    const room = currentRoom();
    const member = room?.members
      ? room.members.find((m) => m.id === msg.targetMemberId && !m.attached)
      : room;
    return !!member?.generation && member.generation === msg.generation;
  }

  function appendLiveHistory(msg) {
    if (!matchesLogFence(msg)) return;
    const image = isScreenshotMarker(msg);
    let before;
    if (image) {
      if (!matchesLiveScreenshot(msg) || displayed.has(msg.id)) return;
      // Only a confirmed marker may fill a hole. Never insert into Previous conversation.
      const currentNodes = new Set(log.children);
      let nextSequence = Infinity;
      for (const { row, node } of displayed.values()) {
        if (
          row.roomSequence > msg.roomSequence &&
          row.roomSequence < nextSequence &&
          currentNodes.has(node)
        ) {
          before = node;
          nextSequence = row.roomSequence;
        }
      }
    } else if (logRoomId && msg.roomSequence <= tailSequence) return;
    const appended = appendMsgDom(msg, log, before);
    const cached = historyCache.get(logChannel);
    if (appended && cached) {
      cached.rows.push(msg);
      if (image) cached.rows.sort((a, b) => a.roomSequence - b.roomSequence);
      if (cached.rows.length > historyCacheRows) cached.rows.shift();
    }
    return appended;
  }

  function visibleHistoryAnchor(ids) {
    const { top } = log.getBoundingClientRect();
    const bottom = top + log.clientHeight;
    for (const [id, { node }] of displayed) {
      if (ids && !ids.has(id)) continue;
      const bounds = node.getBoundingClientRect();
      if (bounds.bottom > bounds.top && bounds.bottom > top && bounds.top < bottom)
        return { id, offset: bounds.top - top };
    }
  }

  function restoreHistoryAnchor(anchor, scrollTop) {
    const bounds = anchor && displayed.get(anchor.id)?.node.getBoundingClientRect();
    log.scrollTop =
      bounds && bounds.bottom > bounds.top
        ? log.scrollTop + bounds.top - log.getBoundingClientRect().top - anchor.offset
        : scrollTop;
  }
  function showHistoryStatus(text, failed = false) {
    historyFailed = failed;
    historyNotice.hidden = !text;
    if (text && !log.contains(historyNotice)) log.prepend(historyNotice);
    else if (!text && log.contains(historyNotice)) log.removeChild(historyNotice);
    historyStatus.textContent = text;
    historyRetry.hidden = !failed;
  }

  historyRetry.onclick = () => {
    if (historyFailed) return switchChannel(currentChannel, { refresh: true });
  };

  function appendHistory(msgs, generation) {
    const previous = generation ? msgs.filter((m) => !matchesConversation(m, generation)) : [];
    if (previous.length) {
      const history = document.createElement('details');
      const label = document.createElement('summary');
      label.textContent = 'Previous conversation';
      history.appendChild(label);
      appendLog(history);
      for (const m of previous) appendMsgDom(m, history);
    }
    for (const m of msgs) if (!generation || matchesConversation(m, generation)) appendMsgDom(m);
  }

  async function readHistory(name, signal) {
    const msgs = await history(name, signal);
    signal.throwIfAborted();
    return { through: msgs.at(-1)?.roomSequence ?? 0, msgs };
  }

  async function switchChannel(
    name,
    { focusComposer = false, refresh = false, jump, activityAtStart = composerActivity } = {},
  ) {
    const narrow = matchMedia('(max-width: 480px)').matches;
    const shouldFocus = focusComposer && !narrow;
    const next = channels.find((c) => c.name === name);
    const { roomId, generation } = next ?? {};
    const sameLog =
      name === logChannel &&
      sameHistoryFence(next, { roomId: logRoomId, generation: logGeneration });
    if (!refresh && sameLog && !historyFailed && !jump) {
      if (replyJump && focusComposer) endReplyJump();
      if (shouldFocus) composer.focus({ preventScroll: true });
      return;
    }
    if (currentChannel !== name || pasteState?.rows) el('pasteDialog').close();
    if (currentChannel !== name) {
      if (promptBrowse) restoreHistoryDraft();
      if (replyJump) clearReplyJump();
      const saved = drafts.get(name);
      const retry = saved?.fence?.retryPrompt;
      const parked = retry && retry.targets[0].roomId !== roomId ? undefined : saved;
      // Dismiss old typing focus, not a deliberate composer interaction while navigation was pending.
      if (narrow && activityAtStart === composerActivity && document.activeElement === composer)
        composer.blur();
      if (
        jump ||
        screenshot ||
        currentRoom()?.members ||
        logRoomId ||
        roomId ||
        draftFor?.roomId ||
        draftFor?.recalledPrompt ||
        saved
      ) {
        drafts.set(currentChannel, {
          text: composer.value,
          fence: draftFor,
          screenshot,
          revision: draftRevision,
          ...(jump && { selection: [composer.selectionStart, composer.selectionEnd] }),
        });
        composer.value = parked?.text || '';
        draftFor = parked?.fence;
        draftRevision++;
        if (parked?.selection) composer.setSelectionRange(...parked.selection);
        screenshot = parked?.screenshot;
        if (screenshot) parked.screenshot = undefined;
      }
      screenshotNotice = '';
      navigation++;
      resetControls();
    }
    if (jump) {
      clearReplyJump();
      replyJump = jump;
      uiSelection = workerUiSelection(jump.target);
      el('workerUiFeedback').replaceChildren();
      el('replyJumpDone').hidden = false;
      showWorkerUiResult('Opening reply in ' + destinationLabel(jump.target) + '…');
      if (sameLog && !historyFailed) {
        renderBoard();
        return;
      }
    }
    const fence = { roomId, generation };
    const controller = new AbortController();
    const { signal } = controller;
    const connection = connectionEpoch;
    const pending =
      sameLog && loadingHistory?.connection === connection ? loadingHistory.pending : new Map();
    loadingHistory?.controller.abort();
    const request = (loadingHistory = { controller, connection, pending });
    logRoomId = roomId;
    logGeneration = generation;
    currentChannel = logChannel = name;
    selectRoom(name);
    localStorage.setItem('pi_troutline_channel', name);
    const cached = historyCache.get(name);
    const preview = cached && sameHistoryFence(next, cached);
    const showingHistory = preview || (sameLog && displayed.size);
    const pinnedAtStart = sameLog && logPinned();
    if (!sameLog) {
      tailSequence = 0;
      displayed = new Map();
      previewIds = new Set();
      log.replaceChildren();
      clearScreenshotViewer();
      renderQueuedPrompts();
      if (preview) {
        appendHistory(cached.rows, generation);
        previewIds = new Set(displayed.keys());
      }
    }
    showHistoryStatus((showingHistory ? 'Refreshing #' : 'Loading #') + name + ' history…');
    // Leave local rows, the status, and notices produced during the request in place.
    const historyNodes = Array.from(log.children).filter(
      (node) => node !== localRows && node !== historyNotice,
    );
    renderLocalPrompts();
    renderBoard();
    updateComposer();
    if (!sameLog || pinnedAtStart) log.scrollTop = log.scrollHeight;
    if (shouldFocus) composer.focus({ preventScroll: true });
    const aborted = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const timeout = setTimeout(() => controller.abort(), 5000);
    let snapshot;
    try {
      snapshot = await Promise.race([readHistory(name, signal), aborted]);
    } catch {
      // Keep the existing view and stop any unread response body.
      controller.abort();
    } finally {
      clearTimeout(timeout);
    }
    if (loadingHistory !== request) return;
    loadingHistory = null;
    const room = currentRoom();
    if (next && !room && name !== 'lobby') return switchChannel('lobby');
    if (!sameHistoryFence(room, fence)) return switchChannel(name);
    const pinned = logPinned(),
      scrollTop = log.scrollTop;
    // The snapshot recreates the rows, so keep a visible row by ID, not by DOM node.
    const anchor =
      !pinned && visibleHistoryAnchor(snapshot && new Set(snapshot.msgs.map((m) => m.id)));
    if (snapshot) {
      if (pasteState?.rows) el('pasteDialog').close();
      if (connection === connectionEpoch) tailSequence = snapshot.through;
      for (const node of historyNodes) log.removeChild(node);
      clearScreenshotViewer();
      displayed = new Map();
      previewIds = new Set();
      for (const msg of snapshot.msgs) acceptPromptEcho(msg);
      appendHistory(snapshot.msgs, generation);
      historyCache.delete(name);
      historyCache.set(name, { ...fence, rows: snapshot.msgs.slice(-historyCacheRows) });
      if (historyCache.size > historyCacheChannels)
        historyCache.delete(historyCache.keys().next().value);
      showHistoryStatus('');
      prependStartupSplash();
    } else {
      showHistoryStatus('Could not load #' + name + ' history.', true);
    }
    for (const msg of pending.values()) {
      acceptPromptEcho(msg);
      if (connection === connectionEpoch) appendLiveHistory(msg);
    }
    renderLocalPrompts();
    if (reconciling && !disconnected && snapshot) {
      reconciling = false;
      controlsConnected = true;
      appendMsgDom({
        channel: name,
        kind: 'system',
        text: 'Reconnected. Catch-up is limited to the latest 120 rows.',
      });
      renderBoard();
    }
    renderRecipient();
    renderScreenshot();
    if (pinned) log.scrollTop = log.scrollHeight;
    else restoreHistoryAnchor(anchor, scrollTop);
  }

  async function loadChannels(signal) {
    const updates = ++channelUpdates;
    signal?.throwIfAborted();
    const list = board.channels.value;
    if (updates === channelUpdates && !signal?.aborted) setChannels(list);
  }

  async function refreshChatRoster() {
    const previous = channels;
    try {
      await loadChannels(AbortSignal.timeout(5000));
    } catch {
      // Keep the old roster for preview only when refresh fails.
    }
    if (channels === previous) return false;
    renderBoard();
    return true;
  }

  function sameChatRecipient(draft, target) {
    return (
      !draft?.multiple &&
      draft?.roomId === target.roomId &&
      !!draft?.members[0]?.memberId &&
      draft.members[0].memberId === target.memberId
    );
  }
  const kickTarget = cmd.kickTarget;
  const whoisNick = cmd.whoisNick;
  const whoisUsage = 'Usage: /whois <nick> (current channel only).';
  const whoisStale = 'WHOIS target changed. Edit the command and try again.';
  const whoisUnreachable = 'WHOIS could not reach the board.';

  function sendTarget(text, room = currentRoom()) {
    const [token, named] = text.trimStart().split(/\s+/, 2);
    const cmd = token.toLowerCase();
    const exporting = cmd === '/export' ? exportArgs(text, !!room?.members) : undefined;
    if (exporting?.error) return { error: exporting.error };
    if (cmd === '/kick') {
      const {
        room: dest,
        member,
        address: kickAddress,
        error,
      } = kickTarget(
        text,
        currentChannel,
        (name) => channels.find((c) => c.name === name),
        sanitizeTarget,
      );
      return { kickAddress, ...(error ? { error } : { target: memberTarget(dest, member) }) };
    }
    if (cmd === '/notice') {
      const { payload, error } = noticePrompt(text);
      if (error || !room?.members) return { error: error || noticeRoomHelp };
      return { target: room, targets: room.members.map((m) => memberTarget(room, m)), payload };
    }
    if (cmd === '/whois') {
      const nick = whoisNick(text);
      if (!nick) return { error: whoisUsage };
      const local = nick.toLowerCase();
      const member = room?.members?.find((m) => m.nick === local);
      if (member) return { target: memberTarget(room, member) };
      if (!room?.members && room?.name === local && ['owned', 'attached'].includes(room.type))
        return { target: room };
      return { error: 'No such nick in #' + currentChannel + ': ' + nick + '.' };
    }
    if (text === openAllCommand)
      return room?.members ? { target: room } : { error: 'Not a current shared room.' };
    const words = text.trim().split(/\s+/);
    if (cmd === '/open' && named && !named.startsWith('--')) {
      const dest = [...channels, ...closedRooms].find((c) => c.name === sanitizeTarget(named));
      if (dest?.roomId) return { target: dest };
    }
    if (room?.members) {
      if (browserChatCommands.includes(cmd)) return { target: room };
      const namedCommand =
        !exporting &&
        [
          ...workerSessionNames,
          '/part',
          '/session',
          '/clearqueue',
          '/stop',
          '/abort',
          '/slap',
        ].includes(cmd);
      if (
        namedCommand &&
        named &&
        (words.length !== 2 || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(named))
      )
        return { error: 'Use an exact local nick.' };
      if (cmd === '/compact') {
        const nick = compactNick(text);
        if (nick === undefined) return { error: 'Usage: /compact [--nick <nick>].' };
        const member = nick
          ? room.members.find((m) => m.nick === nick)
          : room.members.find((m) => m.id === room.defaultMemberId);
        return member
          ? { target: memberTarget(room, member) }
          : { error: 'Unknown member: ' + nick + '.' };
      }
      if (
        ['/invite', '/topic', '/help'].includes(cmd) ||
        (cmd === '/kill' && named !== '--nick') ||
        (cmd === '/open' && named !== '--nick')
      )
        return { target: room };
      const addressed =
        cmd === '/followup'
          ? addressPrompt(text.trimStart().slice(token.length), room.name, false)
          : !token.startsWith('/') && addressPrompt(text, room.name);
      if (addressed?.nicks) {
        const members = addressed.nicks.map((nick) => room.members.find((m) => m.nick === nick));
        const unknown = addressed.nicks.filter((_, i) => !members[i]);
        if (unknown.length)
          return {
            error: 'Unknown member: ' + unknown.join(', ') + '.',
            blocked: unknown.map((nick) => ({
              nick,
              error: 'No such nick in #' + room.name + '.',
            })),
          };
        return {
          target: room,
          targets: members.map((m) => memberTarget(room, m)),
          payload: addressed.payload,
        };
      }
      const nick = addressed
        ? addressed.nick
        : ['/open', '/kill'].includes(cmd) && named === '--nick'
          ? words[2]?.toLowerCase()
          : exporting?.nick || (namedCommand ? (named || room.name).toLowerCase() : room.name);
      const member = room.members.find((m) => m.nick === nick);
      return member
        ? { target: memberTarget(room, member), exportFormat: exporting?.format }
        : { error: 'Unknown member: ' + (nick || '(missing)') + '.' };
    }
    if (cmd === slapCommand) return resolveSlap(text, channels);
    const name =
      named && ['/open', '/kill'].includes(cmd)
        ? sanitizeTarget(named)
        : (room?.name ?? currentChannel);
    return {
      target: channels.find((c) => c.name === name) || { name },
      exportFormat: exporting?.format,
    };
  }

  function sameCommandTarget(target, now) {
    return (
      now?.name === target.name &&
      now.controlView === target.controlView &&
      now.generation === target.generation &&
      now.roomId === target.roomId &&
      now.memberId === target.memberId &&
      now.targetToken === target.targetToken
    );
  }

  function submittedTarget(target, text) {
    const room = channels.find((c) => c.name === target.name);
    return room && sendTarget(text, room).target;
  }

  function sameOwnedTarget(target, now) {
    return (
      sameCommandTarget(target, now) &&
      now.type === 'owned' &&
      now.id === target.id &&
      now.conversationId === target.conversationId
    );
  }

  const localSendErrors = {
    'earlier-unknown': 'Earlier delivery is unknown. Check that Pi before sending this again.',
    'local-cancelled': 'Cancelled before sending. Submit again when ready.',
    'local-full': 'Too many sends waiting for this Pi. Submit again when ready.',
    'target-changed': 'The destination or connection changed before sending.',
    cancelled: 'Cancelled in the worker before sending to Pi.',
  };
  const definitePromptRejections = new Set([
    'stale',
    'busy',
    'pending',
    'needs-reply',
    'offline',
    'closing',
    'capacity',
    'invalid',
    'failed',
    'cancelled',
    'admission',
    'no-such-nick',
  ]);

  function orderOrdinarySend(target, text, attempt) {
    const connection = connectionEpoch;
    // A cold launch can replace its offline token before the first receipt. Keep the
    // barrier on the recipient, but never upgrade any submitted request to a new fence.
    const key = JSON.stringify([target.name, target.roomId, target.memberId ?? target.id]);
    let queue = ordinarySends.get(key);
    return new Promise((resolve, reject) => {
      const entry = {
        target,
        run: () =>
          attempt({
            error() {
              if (entry.blocked) return entry.blocked;
              const now = submittedTarget(target, text);
              if (
                connection !== connectionEpoch ||
                !controlsConnected ||
                reconciling ||
                rosterNeedsRefresh ||
                !sameOwnedTarget(target, now) ||
                (target.online && !now.online)
              )
                return 'target-changed';
              if (now.waiting) return 'needs-reply';
            },
            dispatch() {
              entry.dispatched = true;
            },
          }),
        resolve,
        reject,
      };
      if (!queue) {
        queue = [entry];
        ordinarySends.set(key, queue);
        void drain();
      } else if (queue.length < 5) queue.push(entry);
      else cancelOrdinarySend(entry, 'local-full');
    });

    async function drain() {
      while (queue.length) {
        const first = queue[0];
        let result;
        try {
          result = await first.run();
        } catch (error) {
          first.reject(error);
        }
        queue.shift();
        const unknown = !result || result.status === 'delivery unknown';
        if (unknown || !queue.length) {
          if (ordinarySends.get(key) === queue) ordinarySends.delete(key);
          for (const waiting of queue.splice(0)) cancelOrdinarySend(waiting, 'earlier-unknown');
        }
        first.resolve(result);
      }
    }
  }

  function cancelOrdinarySend(entry, reason) {
    entry.blocked = reason;
    void entry.run().then(entry.resolve, entry.reject);
  }

  function cancelUnsent(target) {
    const reason = target ? 'local-cancelled' : 'target-changed';
    const matches = (entry) =>
      !target ||
      (target.members
        ? target.name === entry.target.name && target.roomId === entry.target.roomId
        : sameOwnedTarget(target, entry.target));
    let dropped = 0;
    for (const queue of ordinarySends.values()) {
      const first = queue[0];
      if (!first.dispatched && !first.blocked && matches(first)) {
        first.blocked = reason;
        dropped++;
      }
      for (let i = queue.length - 1; i > 0; i--) {
        if (!matches(queue[i])) continue;
        cancelOrdinarySend(queue.splice(i, 1)[0], reason);
        dropped++;
      }
    }
    if (!target) ordinarySends.clear();
    return dropped;
  }

  async function showWhois(request) {
    const { text, fence: draft } = request;
    const notice = (body) => {
      const pinned = logPinned();
      appendMsgDom({ channel: currentChannel, kind: 'system', presentation: 'whois', text: body });
      if (pinned) log.scrollTop = log.scrollHeight;
    };
    const { target, error } = sendTarget(text);
    if (error === whoisUsage) return notice(error);
    if (!controlsConnected || reconciling)
      return notice('WHOIS unavailable while the board is disconnected.');

    if (
      (target || draft?.name) &&
      (draft?.text !== text || !sameCommandTarget({ ...draft, controlView: draft?.view }, target))
    )
      return notice(whoisStale);
    if (error) return notice(error);

    const connection = connectionEpoch;
    const submittedTarget = { ...target };
    const body = JSON.stringify({
      channel: target.name,
      view: draft.view ?? null,
      generation: draft.generation ?? null,
      ...targetFence(target),
      text,
    });
    if (!consumeDraft(request, submittedTarget)) return;
    let data;
    try {
      data = await board.send(JSON.parse(body), ctx);
    } catch {
      // A read-only lookup has no delivery uncertainty.
    }
    if (
      request.navigation !== navigation ||
      !isActiveCommand(request) ||
      !sameCommandTarget(submittedTarget, sendTarget(text).target)
    )
      return;
    const success = data?.ok === true && typeof data.whois === 'string';
    if (!success) restoreDraft(request);
    if (connection !== connectionEpoch || !controlsConnected || reconciling) return;
    notice(success ? data.whois : data?.error === 'stale' ? whoisStale : whoisUnreachable);
  }

  const uncertainDeliveryErrors = ['unknown', 'timeout', 'disconnected'];

  function showOpenPromptResult(prompt) {
    if (
      prompt.ok === false &&
      typeof prompt.error === 'string' &&
      !uncertainDeliveryErrors.includes(prompt.error)
    ) {
      const reason = prompt.blocked?.length
        ? prompt.blocked
            .map(({ nick, error }) => nick + ': ' + (controlErrors[error] || error))
            .join(' ')
        : controlErrors[prompt.error] || prompt.error;
      showControlResult('Prompt not sent. ' + reason, true);
      return;
    }
    const status = prompt.ok
      ? prompt.row?.recipients?.length
        ? deliveryLabel(prompt.row, true)
        : {
            queued: prompt.promptAccepted === false ? 'queued by the board' : 'queued in Pi',
            started: 'Pi started a new turn',
            handled: 'Pi handled the prompt',
            submitted: 'submitted to the terminal',
          }[prompt.disposition]
      : undefined;
    showControlResult(status ? 'Prompt: ' + status + '.' : controlErrors.unknown, !status);
  }

  async function postPrompt(prompt, body, gate) {
    let status = 'delivery unknown',
      error = controlErrors.unknown,
      stale = false,
      blocked;
    try {
      const refusedLocally = gate?.error();
      if (!refusedLocally) gate?.dispatch();
      const result = refusedLocally
        ? { ok: false, error: refusedLocally }
        : await board.send(JSON.parse(body), ctx);
      const row = result?.row;
      if (
        result?.ok === true &&
        matchesLocalPrompt(row, prompt) &&
        typeof row.id === 'string' &&
        row.id &&
        (!prompt.roomId || (Number.isSafeInteger(row.roomSequence) && row.roomSequence > 0)) &&
        typeof row.text === 'string' &&
        typeof row.author === 'string'
      ) {
        prompt.receipt = row;
        if (!row.recipients && result.promptAccepted === true && result.disposition === 'queued') {
          nativeQueueReceipts.set(row.id, {
            submissionId: row.submissionId,
            channel: row.channel,
            roomId: row.roomId,
            targetMemberId: row.targetMemberId,
            generation: row.generation ?? null,
          });
          if (nativeQueueReceipts.size > historyCacheRows)
            nativeQueueReceipts.delete(nativeQueueReceipts.keys().next().value);
          const entry = displayed.get(row.id);
          if (entry) setDeliveryLabel(entry.node, deliveryLabel(entry.row));
        }
        rememberSentPrompt(prompt, result);
      } else if (
        result?.ok === false &&
        typeof result.error === 'string' &&
        (gate
          ? refusedLocally || definitePromptRejections.has(result.error)
          : !uncertainDeliveryErrors.includes(result.error))
      ) {
        status = 'not sent';
        stale = !!(prompt.roomId || prompt.quote) && result.error === 'stale';
        if (prompt.recipients && Array.isArray(result.blocked)) blocked = result.blocked;
        error = stale
          ? 'The destination changed before sending.'
          : result.error === 'pending'
            ? 'Another session action is still running.'
            : localSendErrors[result.error] || controlErrors[result.error] || result.error;
      }
    } catch {
      // The request may already have run. Keep the original text in the log, never replay it.
    }
    if (!localPrompts.has(prompt.submissionId)) return { status: 'accepted' }; // SSE or history already proved acceptance.
    if (!prompt.receipt) Object.assign(prompt, { status, error, blocked });
    if (stale) rosterNeedsRefresh = true;
    const pinned = logPinned();
    renderLocalPrompts();
    if (pinned) log.scrollTop = log.scrollHeight;
    if (prompt.receipt || !localPrompts.has(prompt.submissionId)) return { status: 'accepted' };
    return { status, error, stale };
  }

  function samePromptTargets({ targets, revision }, route) {
    const now = route.targets ?? [route.target];
    return (
      (revision === undefined || route.target?.revision === revision) &&
      targets.length === now.length &&
      targets.every((t, i) => sameCommandTarget(t, now[i]))
    );
  }

  async function submitChatPrompt(request, prompt, body, retryPrompt) {
    if (!consumeDraft(request)) return;
    localPrompts.set(prompt.submissionId, prompt);
    renderLocalPrompts();
    log.scrollTop = log.scrollHeight;
    const [recipient] = retryPrompt.targets;
    const result =
      !prompt.recipients && recipient.type === 'owned'
        ? await orderOrdinarySend(recipient, request.text, (gate) => postPrompt(prompt, body, gate))
        : await postPrompt(prompt, body);
    // Only an explicit /notice can restore its rejected command draft.
    if (prompt.presentation !== 'channel-notice' || result.status !== 'not sent' || result.stale)
      return;
    const room = channels.find((c) => c.name === request.channel);
    if (!room || !samePromptTargets(retryPrompt, sendTarget(request.text, room))) return;
    const { targets, revision } = retryPrompt;
    const chatRecipient = prompt.roomId
      ? {
          roomId: prompt.roomId,
          revision,
          multiple: !!prompt.recipients,
          members: targets.map(({ nick, memberId }) => ({ nick, memberId })),
        }
      : request.fence?.chatRecipient;
    const fence = {
      ...request.fence,
      retryPrompt,
      chatRecipient,
      noticeRecipient: revision === undefined ? request.fence?.noticeRecipient : chatRecipient,
    };
    if (currentChannel === request.channel) {
      if (screenshot || !restoreDraft({ ...request, fence })) return;
    } else {
      const parked = drafts.get(request.channel);
      if (parked?.revision !== request.clearedRevision || parked.text || parked.screenshot) return;
      Object.assign(parked, { text: request.text, fence });
    }
    prompt.restored = true;
    const pinned = logPinned();
    renderLocalPrompts();
    if (pinned) log.scrollTop = log.scrollHeight;
  }

  async function sendSharedListDraft(request, targets, payload, connection, revision) {
    const { text, fence } = request;
    const { name: channel, roomId } = targets[0];
    const utf8 = new TextEncoder();
    if (!isPlainPrompt(payload) || utf8.encode(text).length > 32768)
      return { ok: false, error: 'invalid' };
    const binding = fence?.chatRecipient;
    const destination = targets.map((t) => t.nick).join(', ') + ' in #' + channel;
    if (binding === null) {
      if (!confirm('This draft started outside the shared room. Send it to ' + destination + '?'))
        return;
    } else if (
      !binding?.multiple ||
      binding.roomId !== roomId ||
      binding.revision !== revision ||
      binding.members.length !== targets.length ||
      targets.some((t, i) => {
        const member = binding.members[i];
        return (
          t.memberId !== member.memberId ||
          t.nick !== member.nick ||
          (revision === undefined &&
            (t.targetToken !== member.targetToken ||
              t.controlView !== member.view ||
              t.generation !== member.generation))
        );
      })
    ) {
      return {
        ok: false,
        error:
          revision === undefined
            ? 'The draft recipients changed. Check the roster before sending.'
            : noticeStale,
      };
    }
    const now = sendTarget(text).targets;
    if (
      !unchangedDraft(request) ||
      connection !== connectionEpoch ||
      rosterNeedsRefresh ||
      !now ||
      now.length !== targets.length ||
      (revision !== undefined && now[0].revision !== revision) ||
      targets.some((t, i) => !sameCommandTarget(t, now[i]))
    )
      return;
    const recipients = targets.map(promptFence);
    const submissionId = newSubmissionId();
    const body = JSON.stringify({
      channel,
      roomId,
      revision,
      recipients,
      text,
      author: localNick,
      submissionId,
    });
    if (utf8.encode(body).length > 65536) return { ok: false, error: 'invalid' };
    const prompt = {
      submissionId,
      channel,
      roomId,
      recipients: targets.map(({ memberId, nick }) => ({ memberId, nick })),
      kind: 'chat',
      assistant: false,
      author: localNick,
      text: payload,
      draft: text,
      ...(revision !== undefined && { presentation: 'channel-notice' }),
      historyKey: revision === undefined ? promptHistoryKey(targets) : undefined,
      order: request.revision,
      ts: new Date().toISOString(),
      status: 'sending',
    };
    return submitChatPrompt(request, prompt, body, { targets, revision });
  }

  async function sendRaw(request) {
    const { text, navigation: nav, channel: submittedChannel, fence: draft } = request;
    const epoch = controlEpoch;
    const [token] = text.trimStart().split(/\s+/, 1);
    const cmd = token.toLowerCase();
    const slap = cmd === slapCommand;
    const plain = /^[^/!]/.test(token) && currentChannel !== 'lobby';
    const notice = cmd === '/notice';
    const connection = connectionEpoch;
    const sharedChat =
      (plain || notice) && !!(currentRoom()?.roomId || draft?.roomId || draft?.chatRecipient);
    if (
      plain &&
      (!controlsConnected || reconciling || rosterNeedsRefresh || !currentRoom() || !draft)
    )
      return { ok: false, error: 'Wait for a verified destination before sending.' };
    if (sharedChat && (disconnected || rosterNeedsRefresh)) {
      const refreshed = await refreshChatRoster();
      if (!unchangedDraft(request) || connection !== connectionEpoch) return;
      if (!refreshed) return { ok: false, error: 'Could not refresh the room roster. Try again.' };
    }
    const {
      target: resolved,
      targets,
      payload: listPayload,
      error,
      blocked,
      exportFormat,
    } = sendTarget(text);
    if (error) return { ok: false, error, blocked };
    if (plain && targets?.some((t) => t.waiting))
      return {
        ok: false,
        error: 'needs-reply',
        blocked: targets
          .filter((t) => t.waiting)
          .map((t) => ({ nick: t.nick, error: 'needs-reply' })),
      };
    if (
      plain &&
      (targets ?? [resolved]).some(
        (t) =>
          !['owned', 'attached'].includes(t.type) ||
          (t.roomId && (!t.memberId || !t.targetToken)) ||
          (t.type === 'attached' && (!t.online || !t.controlView)) ||
          (t.type === 'owned' && !t.controlView && !t.targetToken),
      )
    )
      return { ok: false, error: 'offline' };
    if (
      (plain || notice) &&
      draft?.retryPrompt &&
      !samePromptTargets(draft.retryPrompt, { target: resolved, targets })
    )
      return {
        ok: false,
        error:
          'The original destination changed. Clear and rewrite this draft to send it elsewhere.',
      };
    if (draft?.recalledPrompt && draft.recalledPrompt !== promptHistoryKey(targets ?? [resolved]))
      return { ok: false, error: recalledPromptChanged };
    if (targets)
      return sendSharedListDraft(
        request,
        targets,
        listPayload,
        connection,
        notice ? resolved.revision : undefined,
      );
    const target = { ...resolved }; // Status events can mutate a channel object in place.
    if (sharedChat && !target.roomId) return { ok: false, error: 'Not a current shared room.' };
    const shared = !!(target.roomId || draft?.roomId);
    if (token.startsWith('!') || (request.slash && text.includes('!{')))
      return { ok: false, error: shared ? 'invalid' : 'shell-command' };
    const picker = settingsPickerAction(text);
    const workerSession = workerSessionNames.includes(cmd);
    const privateSession = workerSession && cmd !== '/new';
    const sharedCompact = shared && cmd === '/compact';
    const scopedSessionCommand =
      sharedCompact || ['/session', '/clearqueue', '/followup'].includes(cmd);
    const lifecycle = ['/invite', '/part', '/kick', '/kill', '/open', '/topic'].includes(cmd);
    if (!plain && (request.slash || sharedCompact) && text.trimStart().length > 8192)
      return { ok: false, error: 'slash-length' };
    if (!shared && cmd === '/compact' && compactNick(text) !== '')
      return { ok: false, error: 'slash-usage' };
    if (!shared && workerSession && !exportFormat && text.trimEnd().trimStart() !== token)
      return {
        ok: false,
        error:
          cmd === '/new'
            ? 'Usage: /new (no arguments). To open a channel use /open <channel>.'
            : 'Usage: ' + cmd + ' (no arguments).',
      };
    if (
      !shared &&
      cmd === '/invite' &&
      (draft?.view !== target.controlView || draft?.generation !== target.generation)
    )
      return { ok: false, error: 'Worker changed. Check the worker and edit the invite.' };
    if (
      shared &&
      !plain &&
      (!controlsConnected ||
        reconciling ||
        loadingHistory ||
        historyFailed ||
        currentChannel !== logChannel)
    )
      return { ok: false, error: 'Wait for the room history to reconnect.' };
    if (
      shared &&
      !plain &&
      (!draft ||
        draft.roomId !== target.roomId ||
        draft.memberId !== target.memberId ||
        draft.targetToken !== target.targetToken ||
        (lifecycle && draft.revision !== target.revision))
    )
      return {
        ok: false,
        error:
          cmd === '/kick'
            ? 'Kick target changed. Edit the channel or nick, or clear and rewrite /kick.'
            : 'Target changed. Check the recipient and edit the draft before sending.',
      };
    if (picker && target.type !== 'owned') return { ok: false, error: 'settings-worker' };
    if (picker && (!controlsConnected || !target.controlView))
      return { ok: false, error: 'offline' };
    if (
      (scopedSessionCommand || picker || (shared && workerSession)) &&
      (draft?.view !== target.controlView ||
        draft?.generation !== target.generation ||
        (picker && draft?.name !== target.name))
    )
      return { ok: false, error: 'stale' };
    const roomClose = shared && cmd === '/kill' && text.trim().split(/\s+/)[1] !== '--nick';
    if (
      roomClose &&
      !confirm('Close #' + target.name + '? Its offline roster and history will be kept.')
    )
      return;
    if (
      privateSession &&
      target.type === 'owned' &&
      (!controlsConnected ||
        !target.controlView ||
        draft?.view !== target.controlView ||
        draft?.name !== target.name)
    ) {
      return {
        ok: false,
        error: target.controlView
          ? 'The worker changed. Check the recipient and edit the command.'
          : 'Open the worker and wait for it to be ready.',
      };
    }
    const sameTarget = () => {
      const now = sendTarget(text).target;
      return sameCommandTarget(target, now) && (!lifecycle || target.revision === now.revision);
    };
    const current = () => isActiveCommand(request) && nav === navigation;
    const stillTarget = () =>
      current() &&
      connection === connectionEpoch &&
      controlsConnected &&
      !reconciling &&
      (!picker || epoch === controlEpoch) &&
      sameTarget();
    if (
      sharedCompact &&
      (!unchangedDraft(request) || draft.text !== text || draft.name !== target.name)
    )
      return { ok: false, error: 'stale' };
    const staleDraft =
      draft &&
      (draft.name === target.name
        ? (draft.generation ?? null) !== (target.generation ?? null)
        : plain || target.generation != null);
    if (slap && !shared) {
      if (
        draft?.text !== text ||
        draft.name !== target.name ||
        staleDraft ||
        draft.view !== target.controlView
      )
        return {
          ok: false,
          error: 'Slap target changed. Check the session and edit the command before retrying.',
        };
    } else if (staleDraft && !plain && !sharedCompact) {
      if (
        !confirm(
          'This draft was written for a different conversation. Send it to the new conversation in #' +
            target.name +
            '?',
        )
      )
        return;
    }
    const activityAtStart = composerActivity;
    const focusAfterNavigation =
      (cmd === '/open' || cmd === '/kill') &&
      document.activeElement === composer &&
      composerFocusIfUnchanged();
    const needsLiveView = workerSession || (token.startsWith('/') && !boardNames.includes(cmd));
    const targetView = target.controlView ?? null;
    const view =
      shared || picker
        ? targetView
        : slap
          ? (draft.view ?? null)
          : needsLiveView
            ? controlView
            : targetView;
    const generation = slap ? (draft.generation ?? null) : target.generation;
    if (plain) {
      const payload = shared ? addressPrompt(text, target.name).payload : text.trim();
      const utf8 = new TextEncoder();
      if (
        !isPlainPrompt(payload) ||
        utf8.encode(text).length > (target.type === 'attached' && !shared ? 65536 : 32768)
      )
        return { ok: false, error: 'invalid' };
      const submissionId = newSubmissionId();
      const channel = target.name;
      const body = JSON.stringify({
        channel,
        view,
        generation,
        ...targetFence(target),
        ...(!shared && target.targetToken && { targetToken: target.targetToken }),
        text,
        author: localNick,
        submissionId,
      });
      if (utf8.encode(body).length > (shared ? 65536 : 8 * 1024 * 1024))
        return { ok: false, error: 'invalid' };
      if (target.waiting) return { ok: false, error: 'needs-reply' };
      if (sharedChat) {
        if (draft?.chatRecipient === null) {
          if (
            !confirm(
              'This draft started outside the shared room. Send it to ' +
                target.nick +
                ' in #' +
                channel +
                '?',
            )
          )
            return;
        } else if (
          !sameChatRecipient(draft?.chatRecipient, target) ||
          draft.view !== target.controlView ||
          draft.generation !== target.generation ||
          draft.targetToken !== target.targetToken
        ) {
          return {
            ok: false,
            error: 'The draft recipient changed. Check the roster before sending.',
          };
        }
        const now = sendTarget(text).target;
        if (
          !unchangedDraft(request) ||
          connection !== connectionEpoch ||
          rosterNeedsRefresh ||
          !sameCommandTarget(target, now) ||
          now.online !== target.online ||
          now.waiting !== target.waiting
        )
          return;
      } else if (
        staleDraft ||
        draft.view !== target.controlView ||
        draft.targetToken !== target.targetToken
      ) {
        if (draft.name !== channel && target.type === 'attached' && !view)
          return { ok: false, error: 'offline' };
        const destination =
          generation != null || draft.name === channel ? 'the new conversation in #' : '#';
        if (
          !confirm(
            'This draft was written for a different conversation. Send it to ' +
              destination +
              channel +
              '?',
          )
        )
          return;
        const now = sendTarget(text).target;
        if (
          !unchangedDraft(request) ||
          connection !== connectionEpoch ||
          now?.name !== channel ||
          now.roomId ||
          (now.controlView ?? null) !== view ||
          now.generation !== generation
        )
          return;
      }
      const prompt = {
        submissionId,
        channel,
        roomId: target.roomId,
        targetMemberId: target.memberId,
        generation: generation ?? null,
        startingSession: target.type === 'owned' && !generation && !view,
        nickAtWrite: target.nick,
        kind: 'chat',
        assistant: false,
        author: localNick,
        text: payload,
        historyKey: promptHistoryKey([target]),
        order: request.revision,
        ts: new Date().toISOString(),
        draft: text,
        status: 'sending',
      };
      return submitChatPrompt(request, prompt, body, { targets: [target] });
    }
    const openingWithPrompt = cmd === '/open' && !!openPromptText(text);
    const payload = {
      channel: submittedChannel,
      view,
      generation: sharedCompact || cmd === '/invite' ? (generation ?? null) : generation,
      ...targetFence(target),
      ...(openingWithPrompt && openPromptFields(draft?.openPrompt)),
      ...(shared && lifecycle ? { revision: target.revision } : {}),
      ...(roomClose ? { confirm: true } : {}),
      text,
      author: localNick,
    };
    const utf8 = new TextEncoder();
    const smallRequest = shared || privateSession || picker || cmd === '/invite';
    if (
      (!openingWithPrompt && (shared || cmd === '/invite') && utf8.encode(text).length > 32768) ||
      utf8.encode(JSON.stringify(payload)).length > (smallRequest ? 65536 : 8 * 1024 * 1024)
    )
      return { ok: false, error: 'invalid' };
    if (draft?.retryNotice && !confirm(draft.retryNotice + ' Send this draft again?')) return;
    if (!sameTarget() || !consumeDraft(request, target)) return;
    if (
      target.type === 'owned' &&
      ['/clearqueue', '/stop', '/abort', '/kill', '/new', '/clone'].includes(cmd)
    )
      request.browserDropped = cancelUnsent(target);
    if (request.alias?.action === 'compact') showControlResult('');
    // The reply has its own fences and must not wait for (or follow a newer
    // request after) the status RPC. Never pick another member for a named read.
    if (shared && cmd === '/session' && text.trim() !== token && canOpenReply(target))
      openReply(target);
    const noticeRevision = controlNoticeRevision;
    let data,
      submittedChoice = false;
    try {
      const post = (choice) => board.send(JSON.parse(JSON.stringify({ ...payload, choice })), ctx);
      data = await post();
      const filename = 'pi-session.' + exportFormat;
      if (exportFormat && data?.format === exportFormat && typeof data.content === 'string') {
        const blob = new Blob([data.content], {
          type: exportFormat === 'html' ? 'text/html' : 'application/x-ndjson',
        });
        if (!stillTarget()) return;
        const url = URL.createObjectURL(blob);
        const download = document.createElement('a');
        download.href = url;
        download.download = filename;
        download.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        data = { ok: true, downloaded: exportFormat };
      }
      if (!sharedCompact && data?.choices) {
        if (!stillTarget()) return;
        const label = target.nick || '#' + target.name;
        const title = picker
          ? 'Choose ' +
            (picker === 'model' ? 'a model' : 'a thinking level') +
            ' for ' +
            label +
            (shared ? ' (primary in #' + target.name + ')' : '')
          : cmd === '/resume'
            ? 'Resume a conversation for ' + label
            : 'Fork ' + label + ' before this message';
        const choice = await showSessionDialog(title, data, stillTarget, !!picker);
        if (!choice || !stillTarget()) return;
        submittedChoice = true;
        if (target.type === 'owned' && ['/resume', '/fork'].includes(cmd)) cancelUnsent(target);
        data = await post(choice);
      }
      if (!sharedCompact && typeof data?.copyText === 'string') {
        if (!stillTarget()) return;
        const { copyText } = data;
        try {
          if (!window.isSecureContext || !navigator.clipboard?.writeText)
            throw new Error('Clipboard unavailable');
          await navigator.clipboard.writeText(copyText);
          data = { ok: true, copied: true };
        } catch {
          if (!stillTarget()) return;
          await showSessionDialog(
            'Copy assistant text from ' + (target.nick || '#' + target.name),
            { copyText },
            stillTarget,
          );
          data = { ok: true };
        }
      }
      if (typeof data?.ok !== 'boolean' || (!data.ok && typeof data.error !== 'string'))
        throw new Error('Invalid command acknowledgement');
    } catch {
      data = { ok: false, error: picker && !submittedChoice ? 'settings-read' : 'unknown' };
    }
    // A disconnected event stream alone doesn't change the submitted target.
    // Unknown receipts require confirmation on an explicit retry of a recovered draft.
    const kickUnknown = cmd === '/kick' && data.error === 'unknown';
    const retryNotice = kickUnknown
      ? 'Could not confirm the kick. Check the roster and transcript before retrying.'
      : ['unknown', 'timeout'].includes(data.error)
        ? picker && submittedChoice
          ? settingOutcomeUnknown
          : controlErrors[data.error]
        : undefined;
    if (kickUnknown) data.error = retryNotice;
    const writtenOutcomeUnknown =
      (openingWithPrompt && uncertainDeliveryErrors.includes(data.error)) ||
      (target.type === 'owned' &&
        ['/followup', '/compact'].includes(cmd) &&
        ['unknown', 'timeout'].includes(data.error));
    if (data.error === 'stale' && (cmd === '/abort' || cmd === '/stop')) {
      // A receipt describes the submitted command, not the current composer or replacement lease.
      if (current()) showControlResult(controlErrors.stale, true);
      return;
    }
    const restored = (request.restored =
      !data.ok &&
      !writtenOutcomeUnknown &&
      !data.inviteCommitted &&
      sameTarget() &&
      restoreDraft(request, retryNotice));
    if (!current()) return;
    if (data.ok && data.generation) {
      // A committed switch can rotate its view and token before this reply arrives.
      const now = sendTarget(text).target;
      if (
        now?.name === target.name &&
        now.roomId === target.roomId &&
        now.memberId === target.memberId &&
        (now.generation === target.generation || now.generation === data.generation)
      ) {
        if (noticeRevision === controlNoticeRevision) showControlResult('');
        el('controlSuccess').textContent =
          {
            '/resume': 'Resumed a saved conversation.',
            '/fork': 'Forked the conversation.',
            '/clone': 'Cloned the active branch.',
          }[cmd] || 'Started a fresh conversation.';
      }
    }
    if (picker) {
      if (retryNotice && submittedChoice && (restored || stillTarget())) {
        showControlResult(retryNotice, true);
        return;
      }
      return stillTarget() || restored ? data : undefined;
    }
    if (sharedCompact) {
      if (!stillTarget()) {
        const now = sendTarget(text).target;
        if (
          !restored &&
          (data.ok ||
            data.error !== 'unknown' ||
            !Array.isArray(data.quarantineTokens) ||
            connection !== connectionEpoch ||
            nav !== navigation ||
            !controlsConnected ||
            reconciling ||
            !now ||
            now.roomId !== target.roomId ||
            now.memberId !== target.memberId ||
            now.generation !== target.generation ||
            now.online ||
            now.controlView ||
            !['offline', 'closing'].includes(now.status) ||
            !data.quarantineTokens.includes(now.targetToken))
        )
          return;
      }
      const recipient = target.nick + ' in #' + target.name;
      if (data.ok) {
        controlNoticeRevision++; // Don't let a late pending reply supersede the channel event.
        el('controlSuccess').textContent = 'Compacted ' + recipient + '.';
        return;
      }
      if (data.error === 'offline') {
        const guest =
          compactNick(text) === '' &&
          currentRoom().members.find((m) => m.id !== target.memberId && m.online);
        showControlResult(
          recipient +
            ' is offline. Use /open --nick ' +
            target.nick +
            ' to reopen it.' +
            (guest
              ? ' To compact ' + guest.nick + ' instead, enter /compact --nick ' + guest.nick + '.'
              : ''),
          true,
        );
        return;
      }
      showControlResult(
        data.error === 'unknown'
          ? 'Compaction outcome unknown for ' + recipient + '. Check that Pi before retrying.'
          : data.error === 'failed'
            ? recipient + ' did not compact. It may need more conversation history.'
            : data.error === 'pending'
              ? 'Another session action is still running.'
              : controlErrors[data.error] || 'Compaction was not sent.',
        true,
      );
      return;
    }
    // Roster-changing commands can invalidate their own target before the receipt.
    if (cmd === '/kick' || data.inviteCommitted || (restored && !data.switchTo)) return data;
    if (shared && (connection !== connectionEpoch || !controlsConnected || reconciling)) return;
    if (shared && target.memberId && !workerSession && !['/kill', '/part', '/open'].includes(cmd)) {
      const now = sendTarget(text).target;
      if (now?.memberId !== target.memberId || now?.targetToken !== target.targetToken) return;
    }
    if (scopedSessionCommand && !stillTarget()) return;
    if (!scopedSessionCommand && text !== openAllCommand && epoch !== controlEpoch) return;
    if (data.switchTo || (!shared && data.generation)) {
      await loadChannels();
      if (
        !current() ||
        epoch !== controlEpoch ||
        (data.generation &&
          data.generation !== channels.find((c) => c.name === submittedChannel)?.generation)
      )
        return;
      if (
        data.switchTo === target.name &&
        target.roomId &&
        channels.find((c) => c.name === data.switchTo)?.roomId !== target.roomId
      )
        return;
      const focusComposer = data.switchTo && focusAfterNavigation && focusAfterNavigation();
      const switching = switchChannel(data.switchTo || currentChannel, {
        focusComposer,
        activityAtStart,
      });
      const destination = navigation;
      const destinationEpoch = controlEpoch;
      await switching;
      if (navigation !== destination || controlEpoch !== destinationEpoch) return;
    }
    if (data.ok && request.alias?.action === 'compact' && target.type === 'owned') {
      controlNoticeRevision++;
      el('controlSuccess').textContent = 'Compaction complete.';
      return;
    }
    return slap && data.ok ? { ok: true, slapTarget: target.name } : data;
  }

  function showSlap(target) {
    const pinned = logPinned();
    appendMsgDom({
      channel: currentChannel,
      kind: 'system',
      text: localNick + ' slaps ' + target + ' around a bit with a large trout',
    });
    if (pinned) log.scrollTop = log.scrollHeight;
  }

  const recalledPromptChanged =
    'This recalled draft belongs to a different conversation. Clear it before changing recipients.';

  async function handleSubmit(e) {
    e.preventDefault();
    if (composing || e.isComposing || e.keyCode === 229) return;
    const request = readDraft();
    const { text } = request;
    if (request.fence?.recalledPrompt && request.fence.recalledPrompt !== promptDraftKey(text))
      return showControlResult(recalledPromptChanged, true);
    const trimmed = text.trimStart();
    const token = trimmed.split(/\s/, 1)[0];
    if (
      screenshot &&
      (screenshot.fence.roomId || (!token.startsWith('/') && !token.startsWith('!')))
    )
      return sendScreenshot(request);
    if (!token) return;
    const cmd = token.toLowerCase();
    if (cmd === '/scan') {
      const pinned = logPinned();
      const valid = trimmed.trimEnd() === token;
      if (valid && !consumeDraft(request)) return;
      appendMsgDom({
        channel: currentChannel,
        kind: 'system',
        text: valid ? scanRoster(currentRoom()) : 'Usage: /scan (current channel only).',
      });
      if (pinned) log.scrollTop = log.scrollHeight;
      return;
    }
    const whois = cmd === '/whois';
    const notice = cmd === '/notice';
    if (notice) {
      const { error } = noticePrompt(text);
      if (error) return showControlResult(error, true);
    } else if (!whois && text.includes('\n') && (token.startsWith('/') || token.startsWith('!'))) {
      showControlResult(multilineCommandNotice, true);
      return;
    }
    if (browserChatCommands.includes(cmd)) {
      const option = trimmed.slice(token.length).trim().toLowerCase();
      if (cmd === '/view' ? !['plain', 'default'].includes(option) : option) {
        showControlResult(
          'Usage: ' +
            commandUsage[cmd] +
            (cmd === '/view' ? ' (currently ' + (plainView ? 'plain' : 'default') + ')' : ''),
          true,
        );
        return;
      }
      if (!consumeDraft(request)) return;
      if (cmd === '/view') setChatView(option);
      else showPastePicker();
      return;
    }
    const slap = cmd === slapCommand;
    if (slap && trimmed.trimEnd() === token) {
      if (consumeDraft(request))
        showSlap(currentChannel === 'lobby' ? 'dispatcher' : currentChannel);
      return;
    }
    const alias = Object.hasOwn(sessionAliases, token) ? sessionAliases[token] : null;
    const picker = settingsPickerAction(text);
    const sharedCompact =
      token.toLowerCase() === '/compact' && !!(currentRoom()?.members || draftFor?.roomId);
    const slash =
      !slap &&
      !sharedCompact &&
      (token.startsWith('!') ||
        (token.startsWith('/') && !boardNames.includes(token.toLowerCase())));
    const epoch = controlEpoch;
    if ((slash && slashRequest?.epoch === epoch) || (pendingDraft && unchangedDraft(pendingDraft)))
      return;
    const commandKey =
      picker || ['/resume', '/fork', '/copy'].includes(cmd) ? 'session-dialog' : cmd;
    Object.assign(request, { epoch, alias, slash, commandKey });
    pendingDraft = request;
    if (slash) slashRequest = request;
    slashDismissed = text;
    closeSlash();
    const clearQueue = token.toLowerCase() === '/clearqueue';
    const sharedList =
      currentRoom()?.members &&
      (notice ||
        (/^[^/!]/.test(token) &&
          (addressPrompt(text).nicks || request.fence?.chatRecipient?.multiple)));
    try {
      if (whois) return await showWhois(request);
      if (
        notice ||
        cmd === '/kick' ||
        clearQueue ||
        picker ||
        slap ||
        sharedCompact ||
        text === openAllCommand ||
        (currentChannel === 'lobby' && token.startsWith('/'))
      )
        showControlResult('');
      const noticeRevision = controlNoticeRevision;
      const data = await sendRaw(request);
      if (
        !data ||
        (request.clearedRevision !== undefined
          ? !isActiveCommand(request)
          : !unchangedDraft(request)) ||
        ((slash || slap) && epoch !== controlEpoch && !request.restored) ||
        (slap && request.navigation !== navigation)
      )
        return;
      if (!data.ok) {
        if (data.error === 'pending') {
          if ((clearQueue || picker) && noticeRevision === controlNoticeRevision)
            showControlResult('Another session action is still running.', true);
          return;
        }
        if (sharedList) {
          const pinned = logPinned();
          appendListRejection({
            channel: request.channel,
            blocked: data.blocked,
            error: controlErrors[data.error] || data.error,
          });
          if (pinned) log.scrollTop = log.scrollHeight;
          return;
        }
        if (!slash) {
          showControlResult(controlErrors[data.error] || data.error, token.startsWith('/'));
          return;
        }
        showControlResult(
          {
            'slash-unavailable': 'Command unavailable. Type / for suggestions.',
            'slash-length': 'Keep slash commands to 8,192 characters or fewer.',
            'slash-skill': 'Pi could not read the skill file. Check the worker before retrying.',
            'slash-usage': 'Use ' + commandUsage[token] + '.',
            'shell-command': 'Shell commands are not accepted by the board.',
          }[data.error] ||
            controlErrors[data.error] ||
            controlFailures[alias?.action] ||
            'Pi did not acknowledge the command. Check the worker before retrying.',
          true,
        );
      } else if (!data.generation) {
        if (slap) showSlap(data.slapTarget);
        else if (cmd === '/open' && data.prompt) showOpenPromptResult(data.prompt);
        else if (data.openAll) {
          const { started, blocked } = data.openAll;
          const summary =
            [
              started.length ? 'Started reopening: ' + started.join(', ') + '.' : '',
              blocked.length
                ? 'Not reopened: ' +
                  blocked.map(({ nick, reason }) => nick + ' (' + reason + ')').join(', ') +
                  '.'
                : '',
            ]
              .filter(Boolean)
              .join(' ') || 'No offline members to reopen.';
          const pinned = logPinned();
          appendMsgDom({ channel: currentChannel, kind: 'system', text: summary });
          if (pinned) log.scrollTop = log.scrollHeight;
        } else if (data.sessionStatus) showSessionStatus(data.sessionStatus);
        else if (clearQueue || ['/stop', '/abort'].includes(cmd)) {
          const nick = request.target?.nick || request.channel;
          const browserCounts = request.browserDropped
            ? ' ' + request.browserDropped + ' cancelled in this tab before sending.'
            : '';
          const workerCounts =
            Number.isInteger(data.workerDropped) && Number.isInteger(data.workerInFlight)
              ? ' Worker: ' +
                data.workerDropped +
                ' cancelled before Pi; ' +
                data.workerInFlight +
                ' already in Pi admission and not recalled.'
              : '';
          const boardCounts =
            Number.isInteger(data.boardDropped) && Number.isInteger(data.alreadyDispatched)
              ? ' ' +
                data.boardDropped +
                ' board-held dropped; ' +
                data.alreadyDispatched +
                ' already dispatched to the worker' +
                (data.alreadyDispatched && workerCounts ? ' (may overlap worker counts).' : '.')
              : '';
          const counts = browserCounts + boardCounts + workerCounts;
          showControlResult(
            clearQueue
              ? nick +
                  ': Cleared ' +
                  data.steering +
                  ' steering and ' +
                  data.followUp +
                  ' follow-up messages.' +
                  counts
              : 'Stopped ' +
                  nick +
                  '.' +
                  counts +
                  (Number.isInteger(data.retained) ? ' ' + data.retained + ' retained in Pi.' : ''),
          );
        } else if (token.toLowerCase() === '/followup')
          showControlResult(
            data.disposition === 'queued'
              ? 'Pi queued the follow-up.'
              : data.disposition === 'started'
                ? 'Pi started a new turn.'
                : 'Pi handled the follow-up.',
          );
        else if (data.downloaded)
          showControlResult('Downloaded the Pi session ' + data.downloaded.toUpperCase() + '.');
        else if (data.copied) showControlResult('Copied the last assistant text.');
        else if (data.reloaded) showControlResult('Reloaded Pi resources.');
        else if (alias) showSessionActionResult(alias.action, data);
        else if (slash)
          showControlResult(
            data.disposition === 'started' ? 'Pi started a new turn.' : 'Pi handled the command.',
          );
      }
    } catch {
      if (epoch === controlEpoch && (isActiveCommand(request) || unchangedDraft(request)))
        showControlResult('Lost contact with the board. Check the session before retrying.', true);
    } finally {
      if (slashRequest === request) slashRequest = undefined;
      if (pendingDraft === request) pendingDraft = undefined;
      if (isActiveCommand(request)) {
        activeCommands.delete(commandKey);
        renderRecipient();
      }
    }
  }

  function onMessage(msg) {
    const pinned = logPinned();
    if (msg.channel === currentChannel && loadingHistory && matchesLogFence(msg)) {
      if (!isScreenshotMarker(msg) || matchesLiveScreenshot(msg))
        loadingHistory.pending.set(msg.id ?? msg, msg);
      const prompt = localPrompts.get(msg.submissionId);
      if (matchesLocalPrompt(msg, prompt)) {
        if (prompt.image) storePromptImage(prompt, msg.id);
        prompt.receipt = msg;
        renderLocalPrompts();
        if (pinned) log.scrollTop = log.scrollHeight;
      }
      return;
    }
    if (acceptPromptEcho(msg)) {
      renderLocalPrompts();
    }
    if (msg.channel !== currentChannel) return;
    const scrollTop = log.scrollTop;
    const anchor = !pinned && isScreenshotMarker(msg) && visibleHistoryAnchor();
    const appended = appendLiveHistory(msg);
    if (!appended) return;
    if (!pinned) {
      if (anchor) restoreHistoryAnchor(anchor, scrollTop);
      return;
    }
    const reference = appended?.querySelector('.command-reference')?.getBoundingClientRect();
    if (reference && reference.height > log.clientHeight) {
      log.scrollTop += reference.top - log.getBoundingClientRect().top - log.clientTop;
    } else {
      log.scrollTop = log.scrollHeight;
    }
  }
  function offline() {
    connectionEpoch++;
    disconnected = true;
    controlsConnected = false;
    tailSequence = 0;
    cancelUnsent();
    renderBoard();
  }
  function roster(list) {
    const catchUp = disconnected;
    if (catchUp) {
      disconnected = false;
      reconciling = true;
    }
    channelUpdates++;
    setChannels(list);
    controlsConnected = !reconciling || !currentRoom()?.members;
    if (logChannel && !channels.some((c) => c.name === currentChannel)) void switchChannel('lobby');
    else if (
      catchUp ||
      (logChannel &&
        !sameHistoryFence(currentRoom(), { roomId: logRoomId, generation: logGeneration }))
    )
      void switchChannel(currentChannel, { refresh: catchUp });
    else renderBoard();
  }

  async function start() {
    el('replyJumpDone').onclick = endReplyJump;
    composer.form.onsubmit = handleSubmit;
    composer.oninput = updateDraft;
    composer.onfocus = renderSlash;
    composer.onblur = closeSlash;
    composer.onclick = renderSlash;
    composer.onkeyup = renderSlash;
    composer.onkeydown = composerKey;
    el('queueDraftSend').onclick = sendQueueDraft;
    el('queueDraftDiscard').onclick = discardQueueDraft;
    selectRoom(currentChannel);
    updateClock();
    setInterval(updateClock, 1000);
    renderBoard();
    updateComposer();
    const focusOnStart = composerFocusIfUnchanged();
    const activityAtStart = composerActivity;
    await loadChannels();
    const restored = channels.some((c) => c.name === currentChannel);
    const focusComposer =
      restored &&
      !logChannel &&
      document.activeElement === document.body &&
      matchMedia('(hover: hover) and (pointer: fine)').matches &&
      focusOnStart();
    await switchChannel(restored ? currentChannel : 'lobby', { focusComposer, activityAtStart });
  }
  return {
    start,
    onMessage,
    offline,
    roster(list, ref) {
      board = ref;
      roster(list);
    },
  };
}
