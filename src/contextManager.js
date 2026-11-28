/**
 * Context Window Management supporting two real strategies:
 * 1. "truncate" — Sliding window keeping the last N messages (with turn-order safety).
 * 2. "summary"  — Running summary of older turns prepended to system instructions +
 *                 recent verbatim window (with automatic fallback to truncation if
 *                 summarization fails).
 */

export function estimateTokens(text = '') {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

/**
 * Ensures the slice sent to Gemini starts with a "user" message so we never
 * send an orphaned "model" reply at the start of `contents`.
 */
function ensureStartsWithUser(messages) {
  let start = 0;
  while (start < messages.length - 1 && messages[start].role !== 'user') {
    start += 1;
  }
  return messages.slice(start);
}

export function toGeminiContents(messages) {
  return messages.map((msg) => ({
    role: msg.role,
    parts: [{ text: msg.text }],
  }));
}

export function buildSystemInstructionWithSummary(baseSystemPrompt, summary) {
  if (!summary || !summary.trim()) {
    return baseSystemPrompt;
  }
  return `${baseSystemPrompt}

---
CONVERSATION MEMORY (running summary of earlier turns in this conversation):
${summary.trim()}

Treat this summary as established context from earlier in this conversation. Refer back to it naturally when relevant without announcing that you are reading a summary.`;
}

/**
 * Prepares the bounded context payload for the LLM call without discarding
 * the full conversation transcript stored on the server.
 *
 * @param {object} params
 * @param {object} params.conversation - Conversation record from ConversationStore
 * @param {string} params.baseSystemPrompt - Core persona system prompt
 * @param {object} params.llmClient - Client with summarizeMessages() method
 * @returns {Promise<{ contents: Array, systemInstruction: string, stats: object }>}
 */
export async function prepareContext({ conversation, baseSystemPrompt, llmClient }) {
  const strategy = conversation.strategy === 'truncate' ? 'truncate' : 'summary';
  const maxMessages = Math.max(2, Number(conversation.maxMessages) || 8);
  const allMessages = conversation.messages;
  const totalMessages = allMessages.length;

  let activeMessages = [];
  let fallbackUsed = false;
  let summaryUpdatedThisTurn = false;

  if (strategy === 'truncate') {
    const rawSlice = allMessages.slice(-maxMessages);
    activeMessages = ensureStartsWithUser(rawSlice);

    const systemInstruction = baseSystemPrompt;
    const contents = toGeminiContents(activeMessages);
    const estimatedTokens =
      estimateTokens(systemInstruction) +
      activeMessages.reduce((sum, m) => sum + estimateTokens(m.text), 0);

    return {
      contents,
      systemInstruction,
      stats: {
        strategy: 'truncate',
        maxMessages,
        totalMessages,
        sentMessages: activeMessages.length,
        droppedMessages: Math.max(0, totalMessages - activeMessages.length),
        summarizedMessages: 0,
        summaryActive: false,
        summaryUpdatedThisTurn: false,
        summary: '',
        fallbackUsed: false,
        estimatedTokens,
      },
    };
  }

  // Strategy: "summary" (running summary + recent verbatim window)
  // Keep unsummarized messages bounded by `maxMessages`.
  // Never summarize the latest pending user message (at index totalMessages - 1).
  const unsummarized = allMessages.slice(conversation.summarizedUpTo);

  if (unsummarized.length > maxMessages && llmClient?.summarizeMessages) {
    // Keep roughly half the window (at least 2 messages, including the newest user turn)
    // verbatim, and fold the older unsummarized prefix into the running summary.
    const targetKeepRecent = Math.max(2, Math.floor(maxMessages / 2));
    let splitOffset = unsummarized.length - targetKeepRecent;

    // Ensure the recent tail starts on a 'user' turn so Gemini receives valid alternating roles.
    while (
      splitOffset > 0 &&
      splitOffset < unsummarized.length - 1 &&
      unsummarized[splitOffset].role !== 'user'
    ) {
      splitOffset -= 1;
    }

    // If backing up hit 0, try moving forward instead (while keeping the latest user message).
    if (splitOffset <= 0) {
      splitOffset = unsummarized.length - targetKeepRecent;
      while (
        splitOffset < unsummarized.length - 1 &&
        unsummarized[splitOffset].role !== 'user'
      ) {
        splitOffset += 1;
      }
    }

    const messagesToSummarize = unsummarized.slice(0, splitOffset);

    if (messagesToSummarize.length > 0) {
      try {
        const updatedSummary = await llmClient.summarizeMessages({
          existingSummary: conversation.summary,
          messagesToSummarize,
        });
        if (updatedSummary && updatedSummary.trim()) {
          conversation.summary = updatedSummary.trim();
          conversation.summarizedUpTo += messagesToSummarize.length;
          summaryUpdatedThisTurn = true;
        }
      } catch (err) {
        // Graceful degradation: fall back to sliding window truncation for this turn
        // rather than failing the user's message.
        fallbackUsed = true;
        console.warn('[contextManager] Summarization failed; falling back to truncation:', err.message);
      }
    }
  }

  const remaining = allMessages.slice(conversation.summarizedUpTo);
  const boundedRemaining =
    remaining.length > maxMessages ? remaining.slice(-maxMessages) : remaining;
  activeMessages = ensureStartsWithUser(boundedRemaining);

  const systemInstruction = buildSystemInstructionWithSummary(
    baseSystemPrompt,
    conversation.summary,
  );
  const contents = toGeminiContents(activeMessages);
  const estimatedTokens =
    estimateTokens(systemInstruction) +
    activeMessages.reduce((sum, m) => sum + estimateTokens(m.text), 0);

  const summarizedMessages = conversation.summarizedUpTo;
  const droppedMessages = Math.max(
    0,
    totalMessages - summarizedMessages - activeMessages.length,
  );

  return {
    contents,
    systemInstruction,
    stats: {
      strategy: 'summary',
      maxMessages,
      totalMessages,
      sentMessages: activeMessages.length,
      droppedMessages,
      summarizedMessages,
      summaryActive: Boolean(conversation.summary),
      summaryUpdatedThisTurn,
      summary: conversation.summary,
      fallbackUsed,
      estimatedTokens,
    },
  };
}

