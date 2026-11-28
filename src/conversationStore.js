import { randomUUID } from 'node:crypto';

export class ConversationStore {
  constructor({ defaultStrategy = 'summary', defaultMaxWindowMessages = 8 } = {}) {
    this.defaultStrategy = defaultStrategy;
    this.defaultMaxWindowMessages = defaultMaxWindowMessages;
    this.conversations = new Map();
  }

  create({ strategy, maxMessages, title } = {}) {
    const now = new Date().toISOString();
    const id = randomUUID();
    const conversation = {
      id,
      title: title || 'New conversation',
      createdAt: now,
      updatedAt: now,
      strategy: strategy === 'truncate' || strategy === 'summary' ? strategy : this.defaultStrategy,
      maxMessages: this.#normalizeWindow(maxMessages ?? this.defaultMaxWindowMessages),
      messages: [],
      summary: '',
      summarizedUpTo: 0,
      lastStats: null,
    };
    this.conversations.set(id, conversation);
    return conversation;
  }

  get(id) {
    return this.conversations.get(id) || null;
  }

  getOrCreate(id, options = {}) {
    if (id && this.conversations.has(id)) {
      return this.conversations.get(id);
    }
    return this.create(options);
  }

  list() {
    return Array.from(this.conversations.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => ({
        id: c.id,
        title: c.title,
        strategy: c.strategy,
        maxMessages: c.maxMessages,
        messageCount: c.messages.length,
        hasSummary: Boolean(c.summary),
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }));
  }

  appendMessage(id, role, text) {
    const conversation = this.conversations.get(id);
    if (!conversation) {
      throw new Error(`Conversation ${id} not found`);
    }
    const message = {
      id: randomUUID(),
      role,
      text,
      timestamp: new Date().toISOString(),
    };
    conversation.messages.push(message);
    conversation.updatedAt = message.timestamp;

    if (role === 'user' && conversation.title === 'New conversation') {
      const cleaned = text.replace(/\s+/g, ' ').trim();
      conversation.title = cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned || 'New conversation';
    }
    return message;
  }

  popLastMessage(id) {
    const conversation = this.conversations.get(id);
    if (!conversation || conversation.messages.length === 0) return null;
    const removed = conversation.messages.pop();
    conversation.updatedAt = new Date().toISOString();
    return removed;
  }

  updateSettings(id, { strategy, maxMessages } = {}) {
    const conversation = this.conversations.get(id);
    if (!conversation) return null;

    if (strategy === 'summary' || strategy === 'truncate') {
      conversation.strategy = strategy;
    }
    if (maxMessages !== undefined) {
      conversation.maxMessages = this.#normalizeWindow(maxMessages);
    }
    conversation.updatedAt = new Date().toISOString();
    return conversation;
  }

  delete(id) {
    return this.conversations.delete(id);
  }

  serialize(conversation) {
    return {
      id: conversation.id,
      title: conversation.title,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      strategy: conversation.strategy,
      maxMessages: conversation.maxMessages,
      summary: conversation.summary,
      summarizedUpTo: conversation.summarizedUpTo,
      messages: conversation.messages,
      lastStats: conversation.lastStats,
    };
  }

  #normalizeWindow(value) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return this.defaultMaxWindowMessages;
    return Math.min(100, Math.max(2, n));
  }
}

