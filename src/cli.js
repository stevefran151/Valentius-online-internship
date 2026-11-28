/**
 * Interactive CLI interface for chatting with Ada (Socratic Engineering Mentor).
 * Shares the exact same context window manager and Gemini client as the web API.
 *
 * Usage: npm run cli
 */
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { loadConfig } from './config.js';
import { GeminiClient, LlmError } from './geminiClient.js';
import { ConversationStore } from './conversationStore.js';
import { prepareContext } from './contextManager.js';

const config = loadConfig();
const store = new ConversationStore({
  defaultStrategy: config.defaultStrategy,
  defaultMaxWindowMessages: config.defaultMaxWindowMessages,
});
const llmClient = new GeminiClient({
  apiKey: config.geminiApiKey,
  model: config.geminiModel,
  timeoutMs: config.apiTimeoutMs,
});

let conversation = store.create();

function printHelp() {
  console.log(`
Commands:
  /strategy summary|truncate   Switch context management strategy
  /window <N>                  Set max recent verbatim messages (2-100)
  /context                     Inspect active window stats & running summary
  /new                         Start a fresh conversation
  /help                        Show this help message
  /exit                        Quit the CLI
`);
}

function printContext() {
  const stats = conversation.lastStats;
  console.log(`\n--- Context Inspector ---`);
  console.log(`Conversation ID : ${conversation.id}`);
  console.log(`Strategy        : ${conversation.strategy}`);
  console.log(`Window size     : ${conversation.maxMessages} messages`);
  console.log(`Total stored    : ${conversation.messages.length} messages`);
  if (stats) {
    console.log(`Last turn sent  : ${stats.sentMessages} verbatim | ${stats.summarizedMessages} summarized | ${stats.droppedMessages} truncated | ~${stats.estimatedTokens} tokens`);
    if (stats.fallbackUsed) {
      console.log(`Note            : Summarization fallback to truncation occurred on last turn.`);
    }
  }
  if (conversation.summary) {
    console.log(`\nRunning summary:\n${conversation.summary}`);
  } else {
    console.log(`Running summary : (none yet)`);
  }
  console.log(`-------------------------\n`);
}

async function main() {
  console.log(`\nAda (${config.geminiModel}) — strategy: ${conversation.strategy}, window: ${conversation.maxMessages}`);
  console.log('Type /help for commands, /exit to quit.\n');

  if (!config.geminiApiKey) {
    console.warn('Warning: GEMINI_API_KEY is not set. Copy .env.example to .env and add your key.\n');
  }

  const rl = readline.createInterface({ input, output });

  try {
    while (true) {
      const raw = await rl.question('You > ');
      const line = raw.trim();
      if (!line) continue;

      if (line === '/exit' || line === '/quit') {
        console.log('Goodbye!');
        break;
      }

      if (line === '/help') {
        printHelp();
        continue;
      }

      if (line === '/context') {
        printContext();
        continue;
      }

      if (line === '/new') {
        conversation = store.create({
          strategy: conversation.strategy,
          maxMessages: conversation.maxMessages,
        });
        console.log('Started a fresh conversation.\n');
        continue;
      }

      if (line.startsWith('/strategy')) {
        const next = line.split(/\s+/)[1];
        if (next !== 'summary' && next !== 'truncate') {
          console.log('Usage: /strategy summary | truncate\n');
        } else {
          store.updateSettings(conversation.id, { strategy: next });
          console.log(`Context strategy set to "${next}".\n`);
        }
        continue;
      }

      if (line.startsWith('/window')) {
        const n = Number.parseInt(line.split(/\s+/)[1], 10);
        if (!Number.isFinite(n) || n < 2 || n > 100) {
          console.log('Usage: /window <number between 2 and 100>\n');
        } else {
          store.updateSettings(conversation.id, { maxMessages: n });
          console.log(`Context window set to ${n} messages.\n`);
        }
        continue;
      }

      store.appendMessage(conversation.id, 'user', line);
      try {
        const { contents, systemInstruction, stats } = await prepareContext({
          conversation,
          baseSystemPrompt: config.systemPrompt,
          llmClient,
        });

        const reply = await llmClient.generateReply({ contents, systemInstruction });
        store.appendMessage(conversation.id, 'model', reply.text);
        conversation.lastStats = {
          ...stats,
          totalMessages: conversation.messages.length,
        };

        console.log(`\nAda > ${reply.text}\n`);
        console.log(
          `[context: ${stats.strategy} | sent ${stats.sentMessages}/${conversation.messages.length} msgs | summarized ${stats.summarizedMessages} | dropped ${stats.droppedMessages} | ~${stats.estimatedTokens} tokens]\n`,
        );
      } catch (err) {
        store.popLastMessage(conversation.id);
        const msg = err instanceof LlmError ? err.userMessage : err.message;
        console.error(`\n[Error] ${msg}\n`);
      }
    }
  } finally {
    rl.close();
  }
}

main();

