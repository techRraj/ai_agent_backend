# 🤖 AI Agent Backend

Express + OpenRouter + Qwen + Google Sheets. Saves customer leads to a Google Sheet via tool calls.

## Features
- ✅ OpenAI-compatible tool calling (multi-turn safe)
- ✅ Hinglish / Hindi / English system prompts
- ✅ Google Sheets lead capture (file path, JSON string, or .js module)
- ✅ Auto-refresh Google auth tokens
- ✅ Session cache, per-session TTL, rate limit, helmet
- ✅ Render-friendly wake endpoints + self-ping
- ✅ Debug endpoints disabled in production

## Local setup
```bash
cp .env.example .env
# fill in OPENROUTER_API_KEY, GOOGLE_SHEET_ID, service account key
npm install
npm run dev