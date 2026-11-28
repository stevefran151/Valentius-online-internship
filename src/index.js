import { loadConfig } from './config.js';
import { createApp } from './server.js';

const config = loadConfig();
const { app } = createApp({ config });

app.listen(config.port, () => {
  console.log(`\nAda (Socratic Engineering Mentor) server running at http://localhost:${config.port}`);
  console.log(`Model: ${config.geminiModel} | Strategy: ${config.defaultStrategy} | Window: ${config.defaultMaxWindowMessages} msgs`);
  if (!config.geminiApiKey) {
    console.warn('Warning: GEMINI_API_KEY is not set. Add it to .env to enable live Gemini responses.');
  }
});

