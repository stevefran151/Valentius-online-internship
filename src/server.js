import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { loadConfig } from './config.js';
import { GeminiClient, LlmError } from './geminiClient.js';
import { ConversationStore } from './conversationStore.js';
import { prepareContext } from './contextManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MAX_MESSAGE_LENGTH = 16000;

export function createApp({ config = loadConfig(), llmClient, store } = {}) {
  const app = express();

  const resolvedStore =
    store ||
    new ConversationStore({
      defaultStrategy: config.defaultStrategy,
      defaultMaxWindowMessages: config.defaultMaxWindowMessages,
    });

  const resolvedClient =
    llmClient ||
    new GeminiClient({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      timeoutMs: config.apiTimeoutMs,
    });

  app.use(express.json({ limit: '64kb' }));

  // Handle malformed JSON request bodies cleanly
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON.',
          retryable: false,
        },
      });
    }
    return next(err);
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      model: config.geminiModel,
      apiKeyConfigured: Boolean(config.geminiApiKey || llmClient),
      defaultStrategy: config.defaultStrategy,
      defaultMaxWindowMessages: config.defaultMaxWindowMessages,
    });
  });

  app.get('/api/conversations', (_req, res) => {
    res.json({ conversations: resolvedStore.list() });
  });

  app.post('/api/conversations', (req, res) => {
    const { strategy, maxMessages, title } = req.body || {};
    const conversation = resolvedStore.create({ strategy, maxMessages, title });
    res.status(201).json({ conversation: resolvedStore.serialize(conversation) });
  });

  app.get('/api/conversations/:id', (req, res) => {
    const conversation = resolvedStore.get(req.params.id);
    if (!conversation) {
      return res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Conversation not found.',
          retryable: false,
        },
      });
    }
    return res.json({ conversation: resolvedStore.serialize(conversation) });
  });

  app.patch('/api/conversations/:id/settings', (req, res) => {
    const { strategy, maxMessages } = req.body || {};
    if (strategy !== undefined && strategy !== 'summary' && strategy !== 'truncate') {
      return res.status(400).json({
        error: {
          code: 'INVALID_STRATEGY',
          message: 'Strategy must be either "summary" or "truncate".',
          retryable: false,
        },
      });
    }
    if (maxMessages !== undefined) {
      const parsed = Number.parseInt(maxMessages, 10);
      if (!Number.isFinite(parsed) || parsed < 2 || parsed > 100) {
        return res.status(400).json({
          error: {
            code: 'INVALID_WINDOW',
            message: 'Window size (maxMessages) must be an integer between 2 and 100.',
            retryable: false,
          },
        });
      }
    }

    const updated = resolvedStore.updateSettings(req.params.id, { strategy, maxMessages });
    if (!updated) {
      return res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Conversation not found.',
          retryable: false,
        },
      });
    }
    return res.json({ conversation: resolvedStore.serialize(updated) });
  });

  app.delete('/api/conversations/:id', (req, res) => {
    const deleted = resolvedStore.delete(req.params.id);
    if (!deleted) {
      return res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Conversation not found.',
          retryable: false,
        },
      });
    }
    return res.json({ deleted: true });
  });

  app.post('/api/chat', async (req, res) => {
    const { conversationId, message, strategy, maxMessages } = req.body || {};

    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({
        error: {
          code: 'EMPTY_MESSAGE',
          message: 'Please enter a non-empty message.',
          retryable: false,
        },
      });
    }

    const trimmedMessage = message.trim();
    if (trimmedMessage.length > MAX_MESSAGE_LENGTH) {
      return res.status(400).json({
        error: {
          code: 'MESSAGE_TOO_LONG',
          message: `Message exceeds the ${MAX_MESSAGE_LENGTH.toLocaleString()} character limit.`,
          retryable: false,
        },
      });
    }

    const conversation = resolvedStore.getOrCreate(conversationId, { strategy, maxMessages });
    if (strategy !== undefined || maxMessages !== undefined) {
      resolvedStore.updateSettings(conversation.id, { strategy, maxMessages });
    }

    const userMessage = resolvedStore.appendMessage(conversation.id, 'user', trimmedMessage);

    try {
      const { contents, systemInstruction, stats } = await prepareContext({
        conversation,
        baseSystemPrompt: config.systemPrompt,
        llmClient: resolvedClient,
      });

      const reply = await resolvedClient.generateReply({
        contents,
        systemInstruction,
      });

      const assistantMessage = resolvedStore.appendMessage(conversation.id, 'model', reply.text);
      conversation.lastStats = {
        ...stats,
        totalMessages: conversation.messages.length,
      };

      return res.json({
        conversationId: conversation.id,
        title: conversation.title,
        userMessage,
        message: assistantMessage,
        context: conversation.lastStats,
        usage: reply.usage,
        model: reply.model,
      });
    } catch (err) {
      // Roll back the pending user message so failed turns never leave orphaned
      // user turns in conversation history and retries work cleanly.
      resolvedStore.popLastMessage(conversation.id);

      const llmError =
        err instanceof LlmError
          ? err
          : new LlmError({
              code: 'INTERNAL_ERROR',
              statusCode: 500,
              retryable: true,
              userMessage: 'Something went wrong while generating a reply. Please try again.',
              cause: err,
            });

      return res.status(llmError.statusCode).json({
        conversationId: conversation.id,
        error: {
          code: llmError.code,
          message: llmError.userMessage,
          retryable: llmError.retryable,
        },
      });
    }
  });

  // Serve static frontend assets
  app.use(express.static(PUBLIC_DIR));

  // Catch-all error handler for unexpected route errors
  app.use((err, req, res, _next) => {
    console.error('[server] Unhandled error:', err);
    if (req.path.startsWith('/api/')) {
      return res.status(500).json({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected server error occurred.',
          retryable: true,
        },
      });
    }
    return res.status(500).send('Internal Server Error');
  });

  return { app, store: resolvedStore, llmClient: resolvedClient, config };
}

