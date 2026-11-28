const state = {
  conversations: [],
  activeConversationId: null,
  activeConversation: null,
  sending: false,
  lastFailedPrompt: null,
  inspectorOpen: true,
};

const els = {
  appShell: document.getElementById('app-shell'),
  newChatBtn: document.getElementById('new-chat-btn'),
  conversationList: document.getElementById('conversation-list'),
  apiDot: document.getElementById('api-dot'),
  apiStatusText: document.getElementById('api-status-text'),
  modelName: document.getElementById('model-name'),
  chatHeading: document.getElementById('chat-heading'),
  toggleInspectorBtn: document.getElementById('toggle-inspector-btn'),
  headerWindowPill: document.getElementById('header-window-pill'),
  srStatus: document.getElementById('sr-status'),
  errorBanner: document.getElementById('error-banner'),
  errorTitle: document.getElementById('error-title'),
  errorMessage: document.getElementById('error-message'),
  retryBtn: document.getElementById('retry-btn'),
  dismissErrorBtn: document.getElementById('dismiss-error-btn'),
  messagesContainer: document.getElementById('messages-container'),
  emptyState: document.getElementById('empty-state'),
  messageList: document.getElementById('message-list'),
  typingIndicator: document.getElementById('typing-indicator'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  sendBtn: document.getElementById('send-btn'),
  strategySelect: document.getElementById('strategy-select'),
  windowSelect: document.getElementById('window-select'),
  windowUsageLabel: document.getElementById('window-usage-label'),
  windowUsageFill: document.getElementById('window-usage-fill'),
  metricTotal: document.getElementById('metric-total'),
  metricSent: document.getElementById('metric-sent'),
  metricSummarized: document.getElementById('metric-summarized'),
  metricDropped: document.getElementById('metric-dropped'),
  metricTokens: document.getElementById('metric-tokens'),
  fallbackNote: document.getElementById('fallback-note'),
  summaryBox: document.getElementById('summary-box'),
};

function announce(text) {
  els.srStatus.textContent = '';
  requestAnimationFrame(() => {
    els.srStatus.textContent = text;
  });
}

function showError(message, { title = 'Something went wrong', retryable = false, failedPrompt = null } = {}) {
  els.errorTitle.textContent = title;
  els.errorMessage.textContent = message;
  state.lastFailedPrompt = retryable ? failedPrompt : null;
  els.retryBtn.hidden = !(retryable && failedPrompt);
  els.errorBanner.hidden = false;
}

function clearError() {
  els.errorBanner.hidden = true;
  state.lastFailedPrompt = null;
}

async function apiFetch(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
  } catch {
    throw {
      code: 'OFFLINE',
      message: 'Could not reach the local server. Make sure it is running and try again.',
      retryable: true,
    };
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    throw {
      code: data?.error?.code || `HTTP_${response.status}`,
      message: data?.error?.message || `Server responded with status ${response.status}.`,
      retryable: Boolean(data?.error?.retryable ?? response.status >= 500),
    };
  }

  return data;
}

function appendInlineFormatting(parent, text) {
  const tokens = String(text).split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      const code = document.createElement('code');
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    } else {
      parent.appendChild(document.createTextNode(token));
    }
  }
}

function createCodeBlock(rawFence) {
  const inner = rawFence.slice(3, -3);
  const langMatch = inner.match(/^([a-zA-Z0-9_+-]+)\n/);
  const lang = langMatch ? langMatch[1] : 'code';
  const codeText = (langMatch ? inner.slice(langMatch[0].length) : inner).trim();

  const wrapper = document.createElement('div');
  wrapper.className = 'code-block';

  const header = document.createElement('div');
  header.className = 'code-block-header';

  const langLabel = document.createElement('span');
  langLabel.textContent = lang;

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'copy-code-btn';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1600);
    } catch {
      copyBtn.textContent = 'Copy failed';
    }
  });

  header.append(langLabel, copyBtn);

  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = codeText;
  pre.appendChild(code);

  wrapper.append(header, pre);
  return wrapper;
}

/**
 * Renders plain text, paragraphs, bullet/numbered lists, bold, inline code,
 * and fenced code blocks using DOM nodes only (no innerHTML).
 */
function renderFormattedText(container, text) {
  const parts = String(text || '').split(/(```[\s\S]*?```)/g);

  for (const part of parts) {
    if (!part) continue;

    if (part.startsWith('```') && part.endsWith('```')) {
      container.appendChild(createCodeBlock(part));
      continue;
    }

    const blocks = part.split(/\n{2,}/);
    for (const block of blocks) {
      const lines = block
        .split('\n')
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0);

      if (lines.length === 0) continue;

      const isUnorderedList = lines.every((l) => /^\s*[-*•]\s+/.test(l));
      const isOrderedList = lines.every((l) => /^\s*\d+[.)]\s+/.test(l));

      if (isUnorderedList || isOrderedList) {
        const list = document.createElement(isOrderedList ? 'ol' : 'ul');
        for (const line of lines) {
          const li = document.createElement('li');
          const content = line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '');
          appendInlineFormatting(li, content);
          list.appendChild(li);
        }
        container.appendChild(list);
        continue;
      }

      const p = document.createElement('p');
      lines.forEach((line, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        appendInlineFormatting(p, line);
      });
      container.appendChild(p);
    }
  }
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function renderConversations() {
  els.conversationList.textContent = '';

  if (state.conversations.length === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'conversation-meta';
    emptyLi.style.padding = '0.45rem 0.6rem';
    emptyLi.textContent = 'No chats yet';
    els.conversationList.appendChild(emptyLi);
    return;
  }

  for (const conv of state.conversations) {
    const li = document.createElement('li');
    li.className = `conversation-item${conv.id === state.activeConversationId ? ' active' : ''}`;

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'conversation-select';
    selectBtn.setAttribute('aria-current', conv.id === state.activeConversationId ? 'true' : 'false');

    const titleSpan = document.createElement('span');
    titleSpan.className = 'conversation-title';
    titleSpan.textContent = conv.title;

    const metaSpan = document.createElement('span');
    metaSpan.className = 'conversation-meta';
    const turnLabel = conv.messageCount === 1 ? '1 msg' : `${conv.messageCount} msgs`;
    metaSpan.textContent = `${turnLabel} · ${conv.strategy === 'summary' ? 'summary' : 'window'}`;

    selectBtn.append(titleSpan, metaSpan);
    selectBtn.addEventListener('click', () => loadConversation(conv.id));

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'conversation-delete';
    deleteBtn.textContent = '×';
    deleteBtn.setAttribute('aria-label', `Delete conversation ${conv.title}`);
    deleteBtn.addEventListener('click', () => deleteConversation(conv.id));

    li.append(selectBtn, deleteBtn);
    els.conversationList.appendChild(li);
  }
}

function renderMessages() {
  const conv = state.activeConversation;
  const messages = conv?.messages || [];

  els.chatHeading.textContent = conv?.title || 'New conversation';
  els.messageList.textContent = '';
  els.emptyState.hidden = messages.length > 0;

  for (const msg of messages) {
    const li = document.createElement('li');
    li.className = `message-row ${msg.role}`;

    const header = document.createElement('div');
    header.className = 'message-header';

    const speaker = document.createElement('span');
    speaker.className = 'speaker-label';
    speaker.textContent = msg.role === 'user' ? 'You' : 'Ada';

    const time = document.createElement('span');
    time.className = 'message-time';
    time.textContent = formatTime(msg.timestamp);

    header.append(speaker, time);

    const content = document.createElement('div');
    content.className = 'message-content';
    renderFormattedText(content, msg.text);

    li.append(header, content);
    els.messageList.appendChild(li);
  }

  els.messagesContainer.scrollTop = els.messagesContainer.scrollHeight;
}

function renderInspector() {
  const conv = state.activeConversation;
  if (!conv) return;

  els.strategySelect.value = conv.strategy;
  if (![...els.windowSelect.options].some((o) => Number(o.value) === conv.maxMessages)) {
    const opt = document.createElement('option');
    opt.value = String(conv.maxMessages);
    opt.textContent = `${conv.maxMessages} messages`;
    els.windowSelect.appendChild(opt);
  }
  els.windowSelect.value = String(conv.maxMessages);

  const stats = conv.lastStats;
  const sent = stats?.sentMessages ?? Math.min(conv.messages.length, conv.maxMessages);
  const ratio = Math.min(100, Math.round((sent / Math.max(1, conv.maxMessages)) * 100));

  els.headerWindowPill.textContent = `${sent}/${conv.maxMessages}`;
  els.windowUsageLabel.textContent = `${sent} / ${conv.maxMessages} msgs`;
  els.windowUsageFill.style.width = `${ratio}%`;

  els.metricTotal.textContent = String(conv.messages.length);
  els.metricSent.textContent = String(sent);
  els.metricSummarized.textContent = String(stats?.summarizedMessages ?? conv.summarizedUpTo ?? 0);
  els.metricDropped.textContent = String(stats?.droppedMessages ?? 0);
  els.metricTokens.textContent = stats ? `~${stats.estimatedTokens}` : '0';
  els.fallbackNote.hidden = !stats?.fallbackUsed;

  els.summaryBox.textContent = '';
  if (conv.summary) {
    els.summaryBox.textContent = conv.summary;
  } else {
    const p = document.createElement('p');
    p.className = 'summary-empty';
    p.textContent =
      conv.strategy === 'summary'
        ? 'Older turns will be summarized here once the thread grows past the window size.'
        : 'Summary is paused in sliding-window mode. Older turns outside the window are trimmed.';
    els.summaryBox.appendChild(p);
  }
}

function setSending(isSending) {
  state.sending = isSending;
  els.sendBtn.disabled = isSending;
  els.typingIndicator.hidden = !isSending;
  els.strategySelect.disabled = isSending;
  els.windowSelect.disabled = isSending;
  if (isSending) {
    els.messagesContainer.scrollTop = els.messagesContainer.scrollHeight;
  }
}

function toggleInspector() {
  state.inspectorOpen = !state.inspectorOpen;
  els.appShell.classList.toggle('inspector-collapsed', !state.inspectorOpen);
  els.toggleInspectorBtn.setAttribute('aria-expanded', String(state.inspectorOpen));
}

async function refreshConversationList() {
  const data = await apiFetch('/api/conversations');
  state.conversations = data.conversations || [];
  renderConversations();
}

async function createNewConversation() {
  clearError();
  const data = await apiFetch('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({
      strategy: els.strategySelect.value,
      maxMessages: Number(els.windowSelect.value),
    }),
  });
  state.activeConversation = data.conversation;
  state.activeConversationId = data.conversation.id;
  await refreshConversationList();
  renderMessages();
  renderInspector();
  els.chatInput.focus();
  announce('Started a new conversation.');
}

async function loadConversation(id) {
  clearError();
  try {
    const data = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`);
    state.activeConversation = data.conversation;
    state.activeConversationId = data.conversation.id;
    renderConversations();
    renderMessages();
    renderInspector();
  } catch (err) {
    showError(err.message, { title: 'Could not load conversation' });
  }
}

async function deleteConversation(id) {
  clearError();
  try {
    await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refreshConversationList();
    if (state.activeConversationId === id) {
      if (state.conversations.length > 0) {
        await loadConversation(state.conversations[0].id);
      } else {
        await createNewConversation();
      }
    }
    announce('Conversation deleted.');
  } catch (err) {
    showError(err.message, { title: 'Could not delete conversation' });
  }
}

async function updateSettings() {
  if (!state.activeConversationId) return;
  clearError();
  try {
    const data = await apiFetch(
      `/api/conversations/${encodeURIComponent(state.activeConversationId)}/settings`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          strategy: els.strategySelect.value,
          maxMessages: Number(els.windowSelect.value),
        }),
      },
    );
    state.activeConversation = data.conversation;
    renderInspector();
    await refreshConversationList();
    announce(`Context set to ${data.conversation.strategy}, window ${data.conversation.maxMessages} messages.`);
  } catch (err) {
    showError(err.message, { title: 'Could not update settings' });
  }
}

async function sendMessage(text) {
  const trimmed = text.trim();
  if (!trimmed || state.sending) return;

  clearError();

  if (!state.activeConversationId) {
    await createNewConversation();
  }

  const optimisticMsg = {
    id: `temp-${Date.now()}`,
    role: 'user',
    text: trimmed,
    timestamp: new Date().toISOString(),
  };
  state.activeConversation.messages.push(optimisticMsg);
  renderMessages();
  els.chatInput.value = '';
  setSending(true);

  try {
    const data = await apiFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: state.activeConversationId,
        message: trimmed,
        strategy: els.strategySelect.value,
        maxMessages: Number(els.windowSelect.value),
      }),
    });

    state.activeConversation.messages.pop();
    state.activeConversation.messages.push(data.userMessage, data.message);
    state.activeConversation.title = data.title;
    state.activeConversation.lastStats = data.context;
    state.activeConversation.summary = data.context?.summary ?? state.activeConversation.summary;
    state.activeConversation.summarizedUpTo =
      data.context?.summarizedMessages ?? state.activeConversation.summarizedUpTo;

    renderMessages();
    renderInspector();
    await refreshConversationList();
    announce('Ada replied.');
  } catch (err) {
    state.activeConversation.messages.pop();
    renderMessages();
    els.chatInput.value = trimmed;
    showError(err.message, {
      title: 'Request failed',
      retryable: Boolean(err.retryable),
      failedPrompt: trimmed,
    });
  } finally {
    setSending(false);
    els.chatInput.focus();
  }
}

async function init() {
  try {
    const health = await apiFetch('/api/health');
    els.modelName.textContent = health.model;
    if (health.apiKeyConfigured) {
      els.apiDot.classList.add('ok');
      els.apiStatusText.textContent = 'Gemini connected';
    } else {
      els.apiDot.classList.add('warn');
      els.apiStatusText.textContent = 'API key missing';
      showError(
        'Add your GEMINI_API_KEY to .env (see .env.example) and restart the server to start chatting.',
        { title: 'API key needed', retryable: false },
      );
    }
    els.strategySelect.value = health.defaultStrategy;
    els.windowSelect.value = String(health.defaultMaxWindowMessages);
  } catch (err) {
    els.apiDot.classList.add('warn');
    els.apiStatusText.textContent = 'Server offline';
    showError(err.message, { title: 'Cannot reach server' });
    return;
  }

  await refreshConversationList();
  if (state.conversations.length > 0) {
    await loadConversation(state.conversations[0].id);
  } else {
    await createNewConversation();
  }
}

els.newChatBtn.addEventListener('click', createNewConversation);
els.toggleInspectorBtn.addEventListener('click', toggleInspector);
els.strategySelect.addEventListener('change', updateSettings);
els.windowSelect.addEventListener('change', updateSettings);
els.dismissErrorBtn.addEventListener('click', clearError);
els.retryBtn.addEventListener('click', () => {
  if (state.lastFailedPrompt) {
    const promptToRetry = state.lastFailedPrompt;
    clearError();
    sendMessage(promptToRetry);
  }
});

// IME-safe Enter-to-submit (includes keyCode === 229 for Safari WebKit bug 165004)
els.chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    els.chatForm.requestSubmit();
  }
});

els.chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  sendMessage(els.chatInput.value);
});

document.querySelectorAll('.prompt-card').forEach((card) => {
  card.addEventListener('click', () => {
    const prompt = card.getAttribute('data-prompt');
    if (prompt) sendMessage(prompt);
  });
});

init();
