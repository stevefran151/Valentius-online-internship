# Ada — Gemini Coding Mentor Chatbot

A multi-turn chatbot built with Node.js, Express, and Google's official `@google/genai` SDK. It maintains separate conversation histories per thread, manages context window growth automatically, and exposes both a web UI and a terminal CLI.

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Get a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey), then create `.env` from `.env.example`:

   ```bash
   copy .env.example .env
   ```

   Set your key inside `.env` (`.env` is gitignored):

   ```env
   GEMINI_API_KEY=your_key_here
   ```

3. Confirm your API key works:

   ```bash
   npm run smoke
   ```

4. Start the web app:

   ```bash
   npm start
   ```

   Open `http://localhost:3000`.

You can also chat from the terminal:

```bash
npm run cli
```

CLI commands: `/strategy summary|truncate`, `/window <N>`, `/context`, `/new`, `/help`, `/exit`.

## How context management works

Each conversation keeps its full transcript on the server, while `src/contextManager.js` bounds what gets sent to Gemini on every turn. You can switch strategies or window sizes live in the UI's **Context** panel:

- **Running summary (`summary`, default):** Once unsummarized messages exceed the window size, older turns are folded into a compact running summary via Gemini and attached to the system instruction, while the latest turns stay verbatim. If summarization fails, it falls back to truncation so the turn still succeeds.
- **Sliding window (`truncate`):** Sends only the last `N` messages, trimming any orphaned leading `model` turn so role alternation stays valid.

To see compaction happen quickly, set the window size to `4 messages (2 turns)` and send 3–4 messages.

## Error handling

`src/geminiClient.js` wraps every request with `AbortSignal.timeout()` and maps missing/invalid keys, timeouts (`504`), rate limits (`429`), upstream/network failures (`502`/`503`), and empty/blocked responses to clear messages. If a turn fails, the server rolls back the pending user message so retries never duplicate turns.

## Tests

```bash
npm test
```

Tests run with Node's built-in `node:test` runner and a mock Gemini client (no network calls required).

## API overview

- `GET /api/health` — model name, API key status, and default context config
- `GET /api/conversations` — list active conversations
- `POST /api/conversations` — create a conversation
- `GET /api/conversations/:id` — full history, summary, and last context stats
- `PATCH /api/conversations/:id/settings` — update `strategy` or `maxMessages`
- `DELETE /api/conversations/:id` — delete a conversation
- `POST /api/chat` — send `{ conversationId?, message, strategy?, maxMessages? }`
