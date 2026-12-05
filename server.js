/**
 * 🤖 Rajkumar AI Agent Backend - v3.0
 * ✅ All critical bugs fixed | Tool calling | Universal auth | Rate limit | Helmet
 * Author: Rajkumar Chourasiya | Indore, MP 🇮🇳
 */
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import axios from 'axios';
import { z } from 'zod';
import { GoogleAuth } from 'google-auth-library';
import { evaluate as mathEvaluate } from 'mathjs';
import { readFileSync, existsSync } from 'fs';
import { join, dirname, isAbsolute } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5000;
const IS_PROD = process.env.NODE_ENV === 'production';

/* ============================================================
   CONFIG
   ============================================================ */
const CONFIG = {
  allowedOrigins: [
    'http://localhost:5173',
    'http://localhost:3000',
    'https://ai-agent-ui-fawn.vercel.app',
    'https://ai-agent-ui-fawn-git-main.vercel.app',
    process.env.FRONTEND_URL,
  ].filter(Boolean),

  sheets: {
    spreadsheetId: process.env.GOOGLE_SHEET_ID,
    credentialsSource: process.env.GOOGLE_SERVICE_ACCOUNT_KEY,
    range: 'Sheet1!A:F',
  },

  openrouter: {
    key: process.env.OPENROUTER_API_KEY,
    model: process.env.OPENROUTER_MODEL || 'qwen/qwen-2.5-72b-instruct',
  },

  urls: {
    self: process.env.SELF_URL || process.env.APP_URL || `http://localhost:${PORT}`,
    frontend: process.env.FRONTEND_URL,
  },

  wakeToken: process.env.WAKE_TOKEN || 'change-me',
  sessionTimeout: 30 * 60 * 1000,
  cacheTTL: 5 * 60 * 1000,
};

if (!CONFIG.openrouter.key) {
  console.error('❌ FATAL: OPENROUTER_API_KEY not set');
  process.exit(1);
}

/* ============================================================
   CREDENTIAL LOADER  (file path .json/.js OR JSON string)
   ============================================================ */
async function loadGoogleCredentials() {
  const source = CONFIG.sheets.credentialsSource;
  if (!source) {
    console.warn('⚠️ GOOGLE_SERVICE_ACCOUNT_KEY not set — Sheets disabled');
    return null;
  }

  const looksLikePath =
    source.startsWith('./') ||
    source.startsWith('/') ||
    source.startsWith('~') ||
    /\.(json|js|mjs)$/i.test(source);

  if (looksLikePath) {
    const resolved = source.startsWith('~')
      ? join(process.env.HOME || '', source.slice(2))
      : isAbsolute(source)
      ? source
      : join(__dirname, source);

    if (existsSync(resolved)) {
      try {
        if (/\.(js|mjs)$/i.test(resolved)) {
          const mod = await import(pathToFileURL(resolved).href);
          const creds = mod.default || mod;
          console.log(`✅ Credentials loaded from JS module: ${resolved}`);
          return creds;
        }
        const creds = JSON.parse(readFileSync(resolved, 'utf-8'));
        console.log(`✅ Credentials loaded from JSON file: ${resolved}`);
        return creds;
      } catch (error) {
        console.error(`❌ Failed to load credentials: ${error.message}`);
        return null;
      }
    }
    console.warn(`⚠️ Credentials file not found: ${resolved}`);
    // Fall through — maybe it's JSON string that happens to end in .json
  }

  try {
    const creds = JSON.parse(source);
    console.log('✅ Credentials loaded from env (JSON string)');
    return creds;
  } catch {
    console.warn('⚠️ GOOGLE_SERVICE_ACCOUNT_KEY is neither a valid path nor JSON');
    return null;
  }
}

const SHEETS_CREDENTIALS = await loadGoogleCredentials();

/* ============================================================
   MIDDLEWARE
   ============================================================ */
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }));

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const norm = origin.replace(/\/$/, '');
      const allowed = CONFIG.allowedOrigins.some((o) => o?.replace(/\/$/, '') === norm);
      if (allowed) return callback(null, true);
      console.warn(`🚫 CORS blocked: ${origin}`);
      return callback(null, false); // proper rejection, NOT a 500
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'X-Requested-With', 'Accept', 'Origin'],
  })
);

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(
      `[${new Date().toISOString()}] ${req.method} ${req.path} → ${res.statusCode} (${Date.now() - start}ms)`
    );
  });
  next();
});

/* ============================================================
   CACHE + SESSIONS (with TTL sweeps)
   ============================================================ */
const cache = new Map(); // only first-turn replies, per language
const sessions = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.ts > CONFIG.cacheTTL) cache.delete(k);
  for (const [id, s] of sessions) if (now - s.lastAccessed > CONFIG.sessionTimeout) sessions.delete(id);
}, 5 * 60 * 1000);

/* ============================================================
   OPENROUTER CLIENT
   validateStatus: () => true  ← so 4xx becomes an actual thrown error
   ============================================================ */
const openRouter = axios.create({
  baseURL: 'https://openrouter.ai/api/v1',
  headers: {
    Authorization: `Bearer ${CONFIG.openrouter.key}`,
    'HTTP-Referer': CONFIG.urls.self,
    'X-Title': 'Rajkumar AI Agent',
    'Content-Type': 'application/json',
  },
  timeout: 30000,
  validateStatus: () => true,
});

function openRouterError(response) {
  const err = new Error(`OpenRouter ${response.status}`);
  err.response = response;
  err.status = response.status;
  return err;
}

async function callOpenRouter(payload, attempt = 0) {
  const response = await openRouter.post('/chat/completions', payload);

  if ((response.status === 429 || response.status === 503) && attempt < 2) {
    await new Promise((r) => setTimeout(r, 2 ** (attempt + 1) * 1000));
    return callOpenRouter(payload, attempt + 1);
  }

  if (response.status >= 400) throw openRouterError(response);
  return response.data;
}

/* ============================================================
   ZOD SCHEMAS
   ============================================================ */
const MessageSchema = z.object({
  message: z.string().min(1, 'Message cannot be empty'),
  sessionId: z.string().optional(),
  preferredLanguage: z.enum(['eng', 'hin', 'hin-eng']).optional().default('hin-eng'),
});

const LeadSchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(10),
  email: z.string().email().optional().or(z.literal('')).optional(),
  message: z.string().min(1),
  interest: z.string().optional(),
});

/* ============================================================
   GOOGLE SHEETS
   ============================================================ */
let sheetsAuthClient = null;

async function getSheetsAuthClient() {
  if (!SHEETS_CREDENTIALS) throw new Error('Google Sheets credentials not configured');
  if (!sheetsAuthClient) {
    const auth = new GoogleAuth({
      credentials: SHEETS_CREDENTIALS,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    sheetsAuthClient = await auth.getClient();
    console.log('✅ Sheets auth client initialized');
  }
  await sheetsAuthClient.getAccessToken();
  return sheetsAuthClient;
}

const sheetsApi = {
  isConfigured: () => !!CONFIG.sheets.spreadsheetId && !!SHEETS_CREDENTIALS,

  async append(values) {
    if (!this.isConfigured()) throw new Error('Google Sheets not configured');
    const client = await getSheetsAuthClient();
    const token = await client.getAccessToken();
    if (!token?.token) throw new Error('Failed to get access token');

    const url = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.sheets.spreadsheetId}/values/${CONFIG.sheets.range}:append?valueInputOption=USER_ENTERED`;
    const { data } = await axios.post(
      url,
      { values: [values] },
      {
        headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json' },
        timeout: 10000,
      }
    );
    return data;
  },

  async getRecent(limit = 20) {
    if (!this.isConfigured()) throw new Error('Google Sheets not configured');
    const client = await getSheetsAuthClient();
    const token = await client.getAccessToken();
    if (!token?.token) throw new Error('Failed to get access token');

    const url = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.sheets.spreadsheetId}/values/${CONFIG.sheets.range}`;
    const { data } = await axios.get(url, {
      headers: { Authorization: `Bearer ${token.token}` },
      timeout: 10000,
    });

    const rows = data.values || [];
    if (rows.length <= 1) return [];
    return rows
      .slice(1)
      .slice(-limit)
      .reverse()
      .map((r) => ({
        timestamp: r[0] || new Date().toISOString(),
        name: r[1] || 'Unknown',
        phone: r[2] || 'Not provided',
        email: r[3] || 'Not provided',
        message: r[4] || 'No message',
        interest: r[5] || 'General',
      }));
  },
};

/* ============================================================
   TOOLS
   ============================================================ */
const tools = [
  {
    type: 'function',
    function: {
      name: 'get_current_time',
      description: 'Get current date/time for a location',
      parameters: {
        type: 'object',
        properties: {
          location: { type: 'string' },
          format: { type: 'string', enum: ['short', 'long'], default: 'long' },
        },
        required: ['location'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_lead_to_sheet',
      description: 'Save customer lead to Google Sheets',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          phone: { type: 'string' },
          email: { type: 'string' },
          message: { type: 'string' },
          interest: { type: 'string' },
        },
        required: ['name', 'phone', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate',
      description: 'Perform math calculations',
      parameters: {
        type: 'object',
        properties: { expression: { type: 'string' } },
        required: ['expression'],
      },
    },
  },
];

async function handleTool(toolName, toolArgs) {
  switch (toolName) {
    case 'get_current_time': {
      const location = toolArgs.location || 'India';
      const format = toolArgs.format || 'long';
      const options =
        format === 'short'
          ? { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }
          : {
              timeZone: 'Asia/Kolkata',
              weekday: 'long',
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            };
      return `⏰ ${location}: ${new Date().toLocaleString('en-IN', options)}`;
    }

    case 'save_lead_to_sheet': {
      if (!sheetsApi.isConfigured()) return '⚠️ Google Sheets not configured. Contact developer.';
      try {
        const lead = LeadSchema.parse(toolArgs);
        const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        await sheetsApi.append([
          timestamp,
          lead.name,
          lead.phone,
          lead.email || 'N/A',
          lead.message,
          lead.interest || 'General',
        ]);
        console.log(`✅ Lead saved: ${lead.name} (${lead.phone})`);
        return `✅ Lead saved! Thank you ${lead.name} ji 🙏`;
      } catch (error) {
        console.error('❌ Lead save error:', error.message);
        return `❌ Error: ${error.message}`;
      }
    }

    case 'calculate': {
      // mathjs is sandboxed — no JS execution
      try {
        const result = mathEvaluate(String(toolArgs.expression));
        return `🧮 Result: ${result}`;
      } catch {
        return `❌ Invalid expression: ${toolArgs.expression}`;
      }
    }

    default:
      return `⚠️ Unknown tool: ${toolName}`;
  }
}

/* ============================================================
   SYSTEM PROMPTS + SESSION
   ============================================================ */
const getSystemPrompt = (lang) =>
  ({
    eng: 'You are Rajkumar, helpful AI. Respond in English. Save leads with save_lead_to_sheet.',
    hin: 'आप राजकुमार हैं, सहायक AI। हिंदी में जवाब दें। लीड सेव करने के लिए save_lead_to_sheet टूल उपयोग करें।',
    'hin-eng':
      'You are Rajkumar, friendly AI. Use Hinglish by default. Save leads when contact info is shared.',
  }[lang] || 'You are Rajkumar AI. Be helpful.');

function getOrCreateSession(sessionId, lang = 'hin-eng') {
  if (sessionId && sessions.has(sessionId)) {
    const s = sessions.get(sessionId);
    s.lastAccessed = Date.now();
    // update language in place if changed (safe: no context loss)
    if (lang && lang !== s.language) {
      s.language = lang;
      s.messages[0] = { role: 'system', content: getSystemPrompt(lang) };
    }
    return { session: s, id: sessionId };
  }
  const newId = sessionId || Date.now().toString(36) + Math.random().toString(36).slice(2, 11);
  const session = {
    messages: [{ role: 'system', content: getSystemPrompt(lang) }],
    lastAccessed: Date.now(),
    language: lang,
  };
  sessions.set(newId, session);
  return { session, id: newId };
}

/* ============================================================
   MESSAGE HELPERS (CRITICAL FIX)
   ============================================================ */
/**
 * Keep messages in valid OpenAI shape:
 *  - role: 'tool' stays 'tool' (never 'function')
 *  - content: null assistant messages with tool_calls are NOT dropped
 *  - tool_calls and tool_call_id are preserved
 */
function toApiMessages(msgs) {
  return msgs.map((m) => {
    const out = { role: m.role };
    if (m.content !== undefined && m.content !== null) out.content = m.content;
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    return out;
  });
}

/**
 * Trim safely so we never cut a tool_call pair. Walks backward to a user message.
 */
function trimMessages(msgs, maxLen = 20) {
  if (msgs.length <= maxLen) return msgs;
  const hasSystem = msgs[0]?.role === 'system';
  const system = hasSystem ? [msgs[0]] : [];
  const rest = hasSystem ? msgs.slice(1) : msgs;
  const budget = maxLen - system.length;
  let start = rest.length - budget;
  while (start > 0 && rest[start]?.role !== 'user') start--;
  return [...system, ...rest.slice(start)];
}

/* ============================================================
   HEALTH + DEBUG (debug hidden in prod)
   ============================================================ */
app.get('/api/health', (_, res) =>
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    sessions: sessions.size,
    sheetsReady: sheetsApi.isConfigured(),
    model: CONFIG.openrouter.model,
  })
);

app.get('/api/wake', (_, res) => res.json({ status: 'waking', timestamp: new Date().toISOString() }));
app.post('/api/keep-alive', (_, res) => res.json({ status: 'alive', timestamp: new Date().toISOString() }));

app.get('/api/trigger-wake', (req, res) =>
  req.query.token === CONFIG.wakeToken
    ? res.json({ status: 'waking', timestamp: new Date().toISOString() })
    : res.status(401).json({ error: 'Unauthorized' })
);

app.get('/api/test', (_, res) =>
  res.json({ success: true, message: 'Backend working 🎉', sheetsReady: sheetsApi.isConfigured() })
);

if (!IS_PROD) {
  app.get('/api/debug/sheets', async (_, res) => {
    try {
      if (!sheetsApi.isConfigured())
        return res.status(503).json({ configured: false, error: 'Missing credentials' });
      const client = await getSheetsAuthClient();
      const token = await client.getAccessToken();
      res.json({
        configured: true,
        spreadsheetId: CONFIG.sheets.spreadsheetId,
        credentialsLoaded: !!SHEETS_CREDENTIALS,
        tokenValid: !!token?.token,
        tokenExpiry: client.credentials?.expiry_date
          ? new Date(client.credentials.expiry_date).toISOString()
          : 'N/A',
      });
    } catch (error) {
      res.status(500).json({ configured: false, error: error.message });
    }
  });

  app.get('/api/debug/env', (_, res) =>
    res.json({
      NODE_ENV: process.env.NODE_ENV,
      SHEETS_ID: CONFIG.sheets.spreadsheetId ? '✅ Set' : '❌ Missing',
      SHEETS_CREDENTIALS_LOADED: !!SHEETS_CREDENTIALS,
      OPENROUTER_KEY_SET: !!CONFIG.openrouter.key,
      MODEL: CONFIG.openrouter.model,
      FRONTEND_URL: CONFIG.urls.frontend,
      ALLOWED_ORIGINS: CONFIG.allowedOrigins,
    })
  );
}

/* ============================================================
   SESSION INIT
   ============================================================ */
app.post('/api/session/init', (req, res) => {
  try {
    const { preferredLanguage = 'hin-eng' } = req.body || {};
    const { session, id } = getOrCreateSession(null, preferredLanguage);
    res.json({ sessionId: id, message: 'Session initialized', language: session.language });
  } catch (e) {
    res.status(500).json({ error: 'Init failed', details: e.message });
  }
});

/* ============================================================
   CHAT
   ============================================================ */
const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
});

app.post('/api/chat', chatLimiter, async (req, res) => {
  const start = Date.now();
  try {
    const { message, preferredLanguage = 'hin-eng', sessionId } = MessageSchema.parse(req.body);
    const { session, id: sessId } = getOrCreateSession(sessionId, preferredLanguage);

    // -------- cache ONLY first turn per language (safe) --------
    const priorUserMsgs = session.messages.filter((m) => m.role === 'user').length;
    const cacheKey = priorUserMsgs === 0 ? `${session.language}::${message}` : null;

    if (cacheKey) {
      const cached = cache.get(cacheKey);
      if (cached && Date.now() - cached.ts < CONFIG.cacheTTL) {
        session.messages.push({ role: 'assistant', content: cached.reply });
        return res.json({
          reply: cached.reply,
          sessionId: sessId,
          cached: true,
          responseTime: Date.now() - start,
        });
      }
    }

    session.messages.push({ role: 'user', content: message });

    /* ---------- First OpenRouter call ---------- */
    const completion = await callOpenRouter({
      model: CONFIG.openrouter.model,
      messages: toApiMessages(trimMessages(session.messages, 20)),
      tools,
      tool_choice: 'auto',
      max_tokens: 1000,
      temperature: 0.7,
    });

    const reply = completion?.choices?.[0]?.message;
    if (!reply || (!reply.content && !reply.tool_calls?.length)) {
      throw new Error('Empty AI response');
    }

    /* ---------- Tool call path ---------- */
    if (reply.tool_calls?.length) {
      // Store assistant msg WITH tool_calls (content may be null)
      session.messages.push({
        role: 'assistant',
        content: reply.content ?? null,
        tool_calls: reply.tool_calls,
      });

      const results = await Promise.all(
        reply.tool_calls.map(async (tc) => {
          let args = {};
          try {
            args = JSON.parse(tc.function?.arguments || '{}');
          } catch {
            args = {};
          }
          let output;
          try {
            output = await handleTool(tc.function.name, args);
          } catch (e) {
            output = `Tool error: ${e.message}`;
          }
          return { role: 'tool', tool_call_id: tc.id, content: String(output) };
        })
      );
      session.messages.push(...results);

      const followUp = await callOpenRouter({
        model: CONFIG.openrouter.model,
        messages: toApiMessages(trimMessages(session.messages, 20)),
        max_tokens: 1000,
        temperature: 0.7,
      });

      const finalText = followUp?.choices?.[0]?.message?.content || 'Hmm...';
      session.messages.push({ role: 'assistant', content: finalText });

      return res.json({
        reply: finalText,
        sessionId: sessId,
        toolUsed: reply.tool_calls[0].function.name,
        responseTime: Date.now() - start,
      });
    }

    /* ---------- Normal text path ---------- */
    const text = reply.content || 'Hmm...';
    session.messages.push({ role: 'assistant', content: text });
    if (cacheKey) cache.set(cacheKey, { reply: text, ts: Date.now() });

    res.json({ reply: text, sessionId: sessId, responseTime: Date.now() - start });
  } catch (error) {
    console.error('💥 Chat error:', {
      name: error.name,
      message: error.message,
      status: error.response?.status,
    });

    if (error.name === 'ZodError') {
      return res.status(400).json({ error: 'Invalid request', details: error.errors.map((e) => e.message) });
    }

    const status = error.response?.status;
    if (status === 401) return res.status(401).json({ error: 'Invalid API key' });
    if (status === 402) return res.status(402).json({ error: 'Out of credits' });
    if (status === 404) return res.status(404).json({ error: 'Model not found' });
    if (status === 429) return res.status(429).json({ error: 'Rate limited', retryAfter: 5 });

    res.status(500).json({
      error: 'Server error',
      message: IS_PROD ? 'Something went wrong' : error.message,
    });
  }
});

/* ============================================================
   LEADS
   ============================================================ */
app.get('/api/leads/recent', async (_, res) => {
  if (!sheetsApi.isConfigured()) {
    return res.status(503).json({
      error: 'Sheets not configured',
      setup: 'Add GOOGLE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_KEY',
    });
  }
  try {
    const leads = await sheetsApi.getRecent(20);
    res.json({ leads, count: leads.length });
  } catch (e) {
    console.error('❌ Leads error:', e.message);
    res.status(500).json({
      error: 'Fetch failed',
      details: IS_PROD ? undefined : e.message,
    });
  }
});

/* ============================================================
   ROOT + 404 + ERROR HANDLER
   ============================================================ */
app.get('/', (_, res) =>
  res.json({
    service: 'Rajkumar AI Agent API',
    version: '3.0',
    model: CONFIG.openrouter.model,
  })
);

app.use((req, res) =>
  res.status(404).json({ error: 'Route not found', path: req.path, method: req.method })
);

app.use((err, _req, res, _next) => {
  console.error('💥 Global error:', err.message);
  res.status(500).json({
    error: 'Internal error',
    message: IS_PROD ? 'Server issue' : err.message,
  });
});

/* ============================================================
   START (skipped in test env)
   ============================================================ */
if (process.env.NODE_ENV !== 'test') {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log('\n' + '='.repeat(70));
    console.log(`🚀 Rajkumar AI Agent Backend v3.0`);
    console.log(`📍 ${CONFIG.urls.self}`);
    console.log(`📦 Model: ${CONFIG.openrouter.model}`);
    console.log(`🔐 OpenRouter: ${CONFIG.openrouter.key ? '✅' : '❌'}`);
    console.log(`📊 Sheets: ${sheetsApi.isConfigured() ? '✅ Ready' : '❌ Not configured'}`);
    console.log(`🔗 CORS: ${CONFIG.allowedOrigins.join(', ')}`);
    console.log('='.repeat(70) + '\n');
  });

  setInterval(async () => {
    try {
      await axios.get(`${CONFIG.urls.self.replace('localhost', '127.0.0.1')}/api/health`, {
        timeout: 5000,
      });
    } catch {
      /* ignore */
    }
  }, 14 * 60 * 1000);

  process.on('SIGTERM', () => {
    console.log('🛑 SIGTERM');
    server.close(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    console.log('🛑 SIGINT');
    server.close(() => process.exit(0));
  });
}

export { app, handleTool, trimMessages, toApiMessages };
export default app;