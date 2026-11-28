import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ConversationStore } from '../src/conversationStore.js';
import { prepareContext } from '../src/contextManager.js';
import { GeminiClient, LlmError, classifyLlmError } from '../src/geminiClient.js';
import { createApp } from '../src/server.js';
import { SYSTEM_PROMPT } from '../src/config.js';

function createMockLlmClient({ replyFn, summarizeFn } = {}) {
  const calls = { replies: [], summaries: [] };
  return {
    calls,
    async generateReply(payload) {
      calls.replies.push(payload);
      if (replyFn) return replyFn(payload, calls.replies.length);
      return {
        text: `Mock reply #${calls.replies.length}`,
        model: 'gemini-2.5-flash',
        usage: { promptTokenCount: 42, candidatesTokenCount: 15, totalTokenCount: 57 },
      };
    },
    async summarizeMessages(payload) {
      calls.summaries.push(payload);
      if (summarizeFn) return summarizeFn(payload, calls.summaries.length);
      const topics = payload.messagesToSummarize.map((m) => m.text).join(' | ');
      return `Summary(${payload.messagesToSummarize.length} msgs): ${topics}`;
    },
  };
}

describe('Context Window Management', () => {
  it('maintains full multi-turn history within window size', async () => {
    const store = new ConversationStore({ defaultStrategy: 'truncate', defaultMaxWindowMessages: 8 });
    const conv = store.create();
    store.appendMessage(conv.id, 'user', 'My name is Steve and I am writing a Node.js API.');
    store.appendMessage(conv.id, 'model', 'Nice to meet you, Steve! What part of the API are you working on?');
    store.appendMessage(conv.id, 'user', 'What is my name and stack?');

    const { contents, stats } = await prepareContext({
      conversation: conv,
      baseSystemPrompt: SYSTEM_PROMPT,
      llmClient: createMockLlmClient(),
    });

    assert.equal(contents.length, 3);
    assert.equal(contents[0].role, 'user');
    assert.equal(contents[0].parts[0].text, 'My name is Steve and I am writing a Node.js API.');
    assert.equal(contents[2].parts[0].text, 'What is my name and stack?');
    assert.equal(stats.droppedMessages, 0);
    assert.equal(stats.sentMessages, 3);
  });

  it('truncates older turns cleanly while preserving turn order and full transcript', async () => {
    const store = new ConversationStore({ defaultStrategy: 'truncate', defaultMaxWindowMessages: 4 });
    const conv = store.create();

    for (let i = 1; i <= 4; i++) {
      store.appendMessage(conv.id, 'user', `User turn ${i}`);
      store.appendMessage(conv.id, 'model', `Model turn ${i}`);
    }
    store.appendMessage(conv.id, 'user', 'User turn 5');

    const { contents, stats } = await prepareContext({
      conversation: conv,
      baseSystemPrompt: SYSTEM_PROMPT,
      llmClient: createMockLlmClient(),
    });

    // Total stored is 9; window is 4; slice(-4) starts with model turn 3 so leading model is trimmed -> 3 messages starting with user
    assert.equal(conv.messages.length, 9);
    assert.equal(contents[0].role, 'user');
    assert.equal(contents[0].parts[0].text, 'User turn 4');
    assert.equal(contents[contents.length - 1].parts[0].text, 'User turn 5');
    assert.equal(stats.sentMessages, 3);
    assert.equal(stats.droppedMessages, 6);
    assert.equal(stats.strategy, 'truncate');
  });

  it('summarizes older turns and prepends running summary to systemInstruction', async () => {
    const store = new ConversationStore({ defaultStrategy: 'summary', defaultMaxWindowMessages: 4 });
    const conv = store.create();
    const mockClient = createMockLlmClient();

    store.appendMessage(conv.id, 'user', 'I am building a Redis-backed rate limiter in Go.');
    store.appendMessage(conv.id, 'model', 'Great choice! Are you using fixed window or sliding window?');
    store.appendMessage(conv.id, 'user', 'Sliding window with sorted sets.');
    store.appendMessage(conv.id, 'model', 'Sorted sets work well with ZREMRANGEBYSCORE.');
    store.appendMessage(conv.id, 'user', 'How do I make it atomic across multiple servers?');

    const { contents, systemInstruction, stats } = await prepareContext({
      conversation: conv,
      baseSystemPrompt: SYSTEM_PROMPT,
      llmClient: mockClient,
    });

    assert.equal(mockClient.calls.summaries.length, 1);
    assert.equal(stats.summaryActive, true);
    assert.equal(stats.summaryUpdatedThisTurn, true);
    assert.equal(stats.fallbackUsed, false);
    assert.ok(stats.summarizedMessages >= 2);
    assert.ok(systemInstruction.includes('CONVERSATION MEMORY'));
    assert.ok(systemInstruction.includes('Redis-backed rate limiter'));
    assert.equal(contents[0].role, 'user');
    assert.equal(contents[contents.length - 1].parts[0].text, 'How do I make it atomic across multiple servers?');
  });

  it('gracefully falls back to truncation when summarization fails', async () => {
    const store = new ConversationStore({ defaultStrategy: 'summary', defaultMaxWindowMessages: 4 });
    const conv = store.create();
    const failingSummarizer = createMockLlmClient({
      summarizeFn: async () => {
        throw new LlmError({
          code: 'RATE_LIMIT',
          statusCode: 429,
          retryable: true,
          userMessage: 'Rate limit exceeded',
        });
      },
    });

    for (let i = 1; i <= 3; i++) {
      store.appendMessage(conv.id, 'user', `Question ${i}`);
      store.appendMessage(conv.id, 'model', `Answer ${i}`);
    }
    store.appendMessage(conv.id, 'user', 'Question 4');

    const { contents, stats } = await prepareContext({
      conversation: conv,
      baseSystemPrompt: SYSTEM_PROMPT,
      llmClient: failingSummarizer,
    });

    assert.equal(stats.fallbackUsed, true);
    assert.equal(contents[0].role, 'user');
    assert.ok(contents.length <= 4);
    assert.equal(contents[contents.length - 1].parts[0].text, 'Question 4');
  });
});

describe('GeminiClient error classification & guards', () => {
  it('throws clear MISSING_API_KEY error when no key is configured', async () => {
    const client = new GeminiClient({ apiKey: '' });
    await assert.rejects(
      () => client.generateReply({ contents: [], systemInstruction: 'test' }),
      (err) => err instanceof LlmError && err.code === 'MISSING_API_KEY' && err.statusCode === 500,
    );
  });

  it('classifies timeout, rate limit, auth, network, and empty response errors cleanly', async () => {
    const timeoutErr = classifyLlmError(Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }), 15000);
    assert.equal(timeoutErr.code, 'TIMEOUT');
    assert.equal(timeoutErr.statusCode, 504);
    assert.equal(timeoutErr.retryable, true);

    const rateErr = classifyLlmError(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 }));
    assert.equal(rateErr.code, 'RATE_LIMIT');
    assert.equal(rateErr.statusCode, 429);
    assert.equal(rateErr.retryable, true);

    const authErr = classifyLlmError(Object.assign(new Error('API_KEY_INVALID'), { status: 401 }));
    assert.equal(authErr.code, 'AUTH_ERROR');
    assert.equal(authErr.statusCode, 401);
    assert.equal(authErr.retryable, false);

    const netErr = classifyLlmError(new Error('fetch failed: ENOTFOUND generativelanguage.googleapis.com'));
    assert.equal(netErr.code, 'NETWORK_ERROR');
    assert.equal(netErr.statusCode, 502);
    assert.equal(netErr.retryable, true);

    const emptySdk = { models: { generateContent: async () => ({ text: '' }) } };
    const client = new GeminiClient({ apiKey: 'fake', sdkClient: emptySdk });
    await assert.rejects(
      () => client.generateReply({ contents: [], systemInstruction: 'test' }),
      (err) => err instanceof LlmError && err.code === 'INVALID_RESPONSE',
    );
  });

  it('retries transient 503 upstream errors before succeeding', async () => {
    let attempts = 0;
    const flakySdk = {
      models: {
        generateContent: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
          }
          return { text: 'Recovered on retry' };
        },
      },
    };
    const client = new GeminiClient({
      apiKey: 'fake',
      maxRetries: 2,
      retryDelayMs: 5,
      sdkClient: flakySdk,
    });
    const res = await client.generateReply({ contents: [], systemInstruction: 'test' });
    assert.equal(attempts, 2);
    assert.equal(res.text, 'Recovered on retry');
  });
});

describe('Express Backend API end-to-end', () => {
  let server;
  let baseUrl;
  let mockClient;

  beforeEach(async () => {
    mockClient = createMockLlmClient();
    const { app } = createApp({
      config: {
        geminiApiKey: 'test-key',
        geminiModel: 'gemini-2.5-flash',
        port: 0,
        defaultStrategy: 'summary',
        defaultMaxWindowMessages: 4,
        apiTimeoutMs: 5000,
        systemPrompt: SYSTEM_PROMPT,
      },
      llmClient: mockClient,
    });

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves health check without leaking secrets', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.apiKeyConfigured, true);
    assert.equal(body.geminiApiKey, undefined);
  });

  it('handles multi-turn chat, triggers running summary, and supports settings updates', async () => {
    const turn1 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hi, I am Priya working on a Rust CLI.' }),
    }).then((r) => r.json());

    assert.ok(turn1.conversationId);
    assert.equal(turn1.message.text, 'Mock reply #1');
    assert.ok(mockClient.calls.replies[0].systemInstruction.includes('Ada, a Socratic Engineering Mentor'));

    const turn2 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: turn1.conversationId, message: 'It parses CSV files.' }),
    }).then((r) => r.json());

    assert.equal(turn2.context.sentMessages, 3);

    // Turn 3 causes 5 unsummarized messages (> window of 4), triggering summarization!
    const turn3 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: turn1.conversationId, message: 'Remind me what language I chose?' }),
    }).then((r) => r.json());

    assert.equal(turn3.context.summaryActive, true);
    assert.ok(turn3.context.summary.includes('Priya'));

    // Switch strategy to truncate via PATCH
    const patchRes = await fetch(`${baseUrl}/api/conversations/${turn1.conversationId}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy: 'truncate', maxMessages: 6 }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.conversation.strategy, 'truncate');
    assert.equal(patched.conversation.maxMessages, 6);
  });

  it('rejects empty messages and malformed JSON with 400', async () => {
    const emptyRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    });
    assert.equal(emptyRes.status, 400);
    const emptyBody = await emptyRes.json();
    assert.equal(emptyBody.error.code, 'EMPTY_MESSAGE');

    const badJsonRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.error.code, 'INVALID_JSON');
  });

  it('returns clear error and rolls back user message when LLM fails', async () => {
    const failingClient = createMockLlmClient({
      replyFn: async () => {
        throw new LlmError({
          code: 'TIMEOUT',
          statusCode: 504,
          retryable: true,
          userMessage: 'The AI request timed out after 5s. Please try again.',
        });
      },
    });

    const { app, store } = createApp({
      config: {
        geminiApiKey: 'test-key',
        geminiModel: 'gemini-2.5-flash',
        port: 0,
        defaultStrategy: 'summary',
        defaultMaxWindowMessages: 8,
        apiTimeoutMs: 5000,
        systemPrompt: SYSTEM_PROMPT,
      },
      llmClient: failingClient,
    });

    const failServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const url = `http://127.0.0.1:${failServer.address().port}`;
      const res = await fetch(`${url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Trigger timeout' }),
      });

      assert.equal(res.status, 504);
      const body = await res.json();
      assert.equal(body.error.code, 'TIMEOUT');
      assert.equal(body.error.retryable, true);

      // Verify user message was rolled back so history has 0 orphaned turns
      const conv = store.get(body.conversationId);
      assert.equal(conv.messages.length, 0);
    } finally {
      await new Promise((resolve) => failServer.close(resolve));
    }
  });
});

