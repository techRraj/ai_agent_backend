[![CI](https://github.com/techRraj/ai_agent_backend/actions/workflows/ci.yml/badge.svg)](https://github.com/techRraj/ai_agent_backend/actions/workflows/ci.yml)
# 🏗️ Rajkumar AI Agent — Builder Lead Qualification Chatbot

An AI-powered consultation assistant that qualifies construction/interior clients on a builder's website and saves every lead to Google Sheets — automatically.

**Live:** [Website + Chat](https://ai-agent-ui-fawn.vercel.app) · [API Health](https://ai-agent-backend.onrender.com/api/health)

---

## ✨ What It Does

- 💬 AI consultant greets visitors in **Hinglish / Hindi / English**
- 🎯 Asks **one question at a time** — name, phone, location, requirement, budget, timeline
- 📊 Saves qualified leads to **Google Sheets** with auto-priority (LOW / MEDIUM / HIGH)
- 🚫 Stays **strictly on-topic** — politely redirects off-topic chatter
- 🏠 Full responsive **builder website** (hero, services, projects, process, testimonials, live map)
- ⚡ **Token-efficient** — 300 max tokens per reply, 10-message history (~65% cost reduction vs naive implementation)

---

## 🛠 Tech Stack

| Layer | Stack |
|---|---|
| **LLM** | Qwen 2.5 72B Instruct via [OpenRouter](https://openrouter.ai) |
| **Backend** | Node.js 20 · Express · Zod · Axios · Google Auth Library |
| **Frontend** | React 18 · Vite · Vanilla CSS |
| **Lead Store** | Google Sheets API v4 |
| **Deploy** | Render (backend) · Vercel (frontend) |

---

## 🧠 Key Engineering Decisions

- **Safe multi-turn tool calling** — `role: "tool"` is preserved, `content: null` assistant messages with `tool_calls` are never dropped (the #1 OpenAI API footgun)
- **`validateStatus: () => true`** — 4xx from OpenRouter is actually thrown so 401/402/404/429 map to user-friendly errors
- **Retry-inside-client** — 429/503 retries with exponential backoff before any session mutation
- **Language swap in-place** — changing language rewrites the system prompt without losing chat context
- **Zod validation**, **Helmet**, **CORS allowlist**, **rate limiting**, **body size cap**

---

## 📡 API Endpoints

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness + config summary |
| `POST` | `/api/session/init` | Create a chat session |
| `POST` | `/api/chat` | Send message → AI reply (supports tool calls) |
| `GET` | `/api/leads/recent` | Last 20 leads from Google Sheets |

---

## 🚀 Quick Start

```bash
# Backend
cd ai-agent-start
cp .env.example .env        # fill OPENROUTER_API_KEY, GOOGLE_SHEET_ID, service account
npm install && npm run dev  # http://localhost:5000

# Frontend
cd ../ai-chat-ui
cp .env.example .env        # VITE_API_URL=http://localhost:5000
npm install && npm run dev  # http://localhost:5173