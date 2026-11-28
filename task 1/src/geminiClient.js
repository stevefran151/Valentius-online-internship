import { GoogleGenAI } from '@google/genai';

const SUMMARY_SYSTEM_PROMPT = `You are a precise conversation summarizer maintaining running memory for a coding mentor chatbot.
Update the running summary by integrating the newly archived turns with any previous summary.
Rules:
- Keep it concise (under 180 words), factual, and written in compact bullet points.
- Preserve key details: user's name/background, current project or problem, languages/tools, decisions made, code/bugs discussed, and open questions.
- Omit pleasantries and filler.
- Output ONLY the updated summary text with no preamble.`;

export class LlmError extends Error {
  constructor({ code, statusCode = 502, retryable = false, userMessage, cause }) {
    super(userMessage);
    this.name = 'LlmError';
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.userMessage = userMessage;
    if (cause) this.cause = cause;
  }
}

export function classifyLlmError(err, timeoutMs = 25000) {
  if (err instanceof LlmError) return err;

  const message = String(err?.message || '');
  const causeCode = err?.cause?.code || err?.code || '';
  const status = Number(err?.status || err?.statusCode || 0);

  if (
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    /timed?\s*out|aborted/i.test(message)
  ) {
    return new LlmError({
      code: 'TIMEOUT',
      statusCode: 504,
      retryable: true,
      userMessage: `The AI request timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`,
      cause: err,
    });
  }

  if (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|API key not valid|UNAUTHENTICATED|PERMISSION_DENIED/i.test(message)
  ) {
    return new LlmError({
      code: 'AUTH_ERROR',
      statusCode: 401,
      retryable: false,
      userMessage: 'Gemini API authentication failed. Please check that GEMINI_API_KEY in your .env file is valid.',
      cause: err,
    });
  }

  if (
    status === 429 ||
    /RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(message)
  ) {
    return new LlmError({
      code: 'RATE_LIMIT',
      statusCode: 429,
      retryable: true,
      userMessage: 'Gemini API rate limit reached. Please wait a few seconds and retry.',
      cause: err,
    });
  }

  if (status === 400) {
    return new LlmError({
      code: 'BAD_REQUEST',
      statusCode: 400,
      retryable: false,
      userMessage: 'The request could not be processed by Gemini. Try shortening your message or starting a new chat.',
      cause: err,
    });
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /UNAVAILABLE|overloaded|internal error/i.test(message)
  ) {
    return new LlmError({
      code: 'UPSTREAM_UNAVAILABLE',
      statusCode: 503,
      retryable: true,
      userMessage: 'Gemini is temporarily unavailable. Please try again in a moment.',
      cause: err,
    });
  }

  if (
    /fetch failed|network|socket|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(
      `${message} ${causeCode}`,
    )
  ) {
    return new LlmError({
      code: 'NETWORK_ERROR',
      statusCode: 502,
      retryable: true,
      userMessage: 'Could not reach the Gemini API. Check your internet connection and try again.',
      cause: err,
    });
  }

  return new LlmError({
    code: 'API_ERROR',
    statusCode: 502,
    retryable: true,
    userMessage: 'Unexpected error communicating with Gemini API. Please try again.',
    cause: err,
  });
}

export class GeminiClient {
  constructor({
    apiKey,
    model = 'gemini-2.5-flash',
    timeoutMs = 25000,
    maxRetries = 2,
    retryDelayMs = 1200,
    sdkClient = null,
  } = {}) {
    this.apiKey = (apiKey || '').trim();
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
    this.sdkClient = sdkClient;
  }

  #getClient() {
    if (this.sdkClient) return this.sdkClient;
    if (!this.apiKey) {
      throw new LlmError({
        code: 'MISSING_API_KEY',
        statusCode: 500,
        retryable: false,
        userMessage:
          'GEMINI_API_KEY is not configured. Copy .env.example to .env, add your Google AI Studio key, and restart the server.',
      });
    }
    this.sdkClient = new GoogleGenAI({ apiKey: this.apiKey });
    return this.sdkClient;
  }

  #createAbortSignal(externalSignal) {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    if (!externalSignal) return timeoutSignal;
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }

  async #callWithRetry(requestFn) {
    let attempt = 0;
    while (true) {
      try {
        return await requestFn();
      } catch (err) {
        const classified = classifyLlmError(err, this.timeoutMs);
        if (classified.code === 'UPSTREAM_UNAVAILABLE' && attempt < this.maxRetries) {
          attempt += 1;
          const delay = this.retryDelayMs * attempt;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        throw classified;
      }
    }
  }

  async generateReply({ contents, systemInstruction, signal } = {}) {
    const client = this.#getClient();

    const response = await this.#callWithRetry(() =>
      client.models.generateContent({
        model: this.model,
        contents,
        config: {
          systemInstruction,
          temperature: 0.6,
          abortSignal: this.#createAbortSignal(signal),
        },
      }),
    );

    const text = typeof response?.text === 'string' ? response.text.trim() : '';
    if (!text) {
      const finishReason = response?.candidates?.[0]?.finishReason;
      if (finishReason === 'SAFETY' || finishReason === 'RECITATION') {
        throw new LlmError({
          code: 'CONTENT_BLOCKED',
          statusCode: 422,
          retryable: false,
          userMessage: 'The response was blocked by safety filters. Please rephrase your prompt.',
        });
      }
      throw new LlmError({
        code: 'INVALID_RESPONSE',
        statusCode: 502,
        retryable: true,
        userMessage: 'Gemini returned an empty or unreadable response. Please retry.',
      });
    }

    return {
      text,
      model: this.model,
      usage: response.usageMetadata ?? null,
    };
  }

  async summarizeMessages({ existingSummary = '', messagesToSummarize = [], signal } = {}) {
    if (!messagesToSummarize.length) return existingSummary;

    const client = this.#getClient();

    const transcript = messagesToSummarize
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`)
      .join('\n\n');

    const prompt = existingSummary.trim()
      ? `Previous summary:\n${existingSummary.trim()}\n\nNew turns to merge into the summary:\n${transcript}`
      : `Turns to summarize:\n${transcript}`;

    const response = await this.#callWithRetry(() =>
      client.models.generateContent({
        model: this.model,
        contents: prompt,
        config: {
          systemInstruction: SUMMARY_SYSTEM_PROMPT,
          temperature: 0.2,
          abortSignal: this.#createAbortSignal(signal),
        },
      }),
    );

    const text = typeof response?.text === 'string' ? response.text.trim() : '';
    if (!text) {
      throw new LlmError({
        code: 'INVALID_SUMMARY_RESPONSE',
        statusCode: 502,
        retryable: true,
        userMessage: 'Summarization returned an empty response.',
      });
    }
    return text;
  }
}

