// Quick standalone check to verify GEMINI_API_KEY and connectivity before starting the app.
// Usage: npm run smoke   (or: node scripts/smoke-test.js "Your prompt")
import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';

const apiKey = (process.env.GEMINI_API_KEY || '').trim();
const model = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const prompt = process.argv.slice(2).join(' ') || 'In one short sentence, say hello and confirm you are online.';

if (!apiKey) {
  console.error('Error: GEMINI_API_KEY is not set.');
  console.error('Create a .env file from .env.example or set GEMINI_API_KEY in your environment.');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey });

try {
  console.log(`Sending test prompt to ${model}...`);
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
    config: {
      abortSignal: AbortSignal.timeout(20000),
    },
  });

  if (!response?.text) {
    throw new Error('Received an empty response from Gemini.');
  }

  console.log('\nResponse:\n' + response.text.trim());
} catch (error) {
  console.error('\nSmoke test failed:', error.message || error);
  process.exit(1);
}

