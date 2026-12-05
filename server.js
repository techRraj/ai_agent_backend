/**
 * 🤖 Rajkumar AI Agent Backend - v4.1
 * 🏗️ Builder / Owner consultation & lead qualification
 *    - Saves leads to Google Sheets only (no notifications)
 *    - Token-efficient: 300 max_tokens, 10-message history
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

/* ============================ CONFIG ============================ */
const CONFIG = {
  allowedOrigins: [
    'http://localhost:5173',
    'http://localhost:3000',
    'https://ai-agent-ui-fawn.vercel.app',
    'https://ai-agent-ui-fawn-git-main.vercel.app',
    process.env.FRONTEND_URL,
  ].filter(Boolean),

  business: {
    ownerName: process.env.OWNER_NAME || 'Rajkumar Chourasiya',
    name: process.env.BUSINESS_NAME || 'Rajkumar Constructions',
    type: process.env.BUSINESS_TYPE || 'residential construction, interiors and renovation',
    city: process.env.BUSINESS_CITY || 'Indore, MP',
    phone: process.env.BUSINESS_PHONE || '',
    website: process.env.BUSINESS_WEBSITE || '',
  },

  sheets: {
    spreadsheetId: process.env.GOOGLE_SHEET_ID,
    credentialsSource: process.env.GOOGLE_SERVICE_ACCOUNT_KEY,
    range: 'Sheet1!A:J',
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
  maxReplyTokens: 300,
  maxFollowUpTokens: 150,
  maxHistory: 10,
  leadDedupeTTL: 60 * 60 * 1000,
};

if (!CONFIG.openrouter.key) {
  console.error('❌ FATAL: OPENROUTER_API_KEY not set');
  process.exit(1);
}

/* ======================= CREDENTIALS ======================= */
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
          console.log(`✅ Credentials loaded (JS): ${resolved}`);
          return creds;
        }
        const creds = JSON.parse(readFileSync(resolved, 'utf-8'));
        console.log(`✅ Credentials loaded (JSON): ${resolved}`);
        return creds;
      } catch (e) {
        console.error(`❌ Credentials load failed: ${e.message}`);
        return null;
      }
    }
    console.warn(`⚠️ Credentials file not found: ${resolved}`);
  }

  try {
    const creds = JSON.parse(source);
    console.log('✅ Credentials loaded (env JSON)');
    return creds;
  } catch {
    console.warn('⚠️ GOOGLE_SERVICE_ACCOUNT_KEY not a valid path or JSON');
    return null;
  }
}

const SHEETS_CREDENTIALS = await loadGoogleCredentials();

/* ======================= MIDDLEWARE ======================= */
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
      return callback(null, false);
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

/* ======================= CACHE / SESSIONS ======================= */
const cache = new Map();
const sessions = new Map();
const savedPhones = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.ts > CONFIG.cacheTTL) cache.delete(k);
  for (const [id, s] of sessions) if (now - s.lastAccessed > CONFIG.sessionTimeout) sessions.delete(id);
  for (const [p, ts] of savedPhones) if (now - ts > CONFIG.leadDedupeTTL) savedPhones.delete(p);
}, 5 * 60 * 1000);

/* ======================= OPENROUTER ======================= */
const openRouter = axios.create({
  baseURL: 'https://openrouter.ai/api/v1',
  headers: {
    Authorization: `Bearer ${CONFIG.openrouter.key}`,
    'HTTP-Referer': CONFIG.urls.self,
    'X-Title': CONFIG.business.name,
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

/* ======================= SCHEMAS ======================= */
const MessageSchema = z.object({
  message: z.string().min(1, 'Message cannot be empty'),
  sessionId: z.string().optional(),
  preferredLanguage: z.enum(['eng', 'hin', 'hin-eng']).optional().default('hin-eng'),
});

const LeadSchema = z.object({
  name: z.string().min(2, 'Name required'),
  phone: z.string().min(10, 'Phone required'),
  location: z.string().min(2, 'Location required'),
  requirement: z.string().min(2, 'Requirement required'),
  budget: z.string().optional().or(z.literal('')),
  timeline: z.string().optional().or(z.literal('')),
  notes: z.string().optional().or(z.literal('')),
});

/* ======================= GOOGLE SHEETS ======================= */
let sheetsAuthClient = null;

async function getSheetsAuthClient() {
  if (!SHEETS_CREDENTIALS) throw new Error('Google Sheets credentials not configured');
  if (!sheetsAuthClient) {
    const auth = new GoogleAuth({
      credentials: SHEETS_CREDENTIALS,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    sheetsAuthClient = await auth.getClient();
    console.log('✅ Sheets auth ready');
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
      { headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json' }, timeout: 10000 }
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
        location: r[3] || '—',
        requirement: r[4] || '—',
        budget: r[5] || '—',
        timeline: r[6] || '—',
        notes: r[7] || '—',
        priority: r[8] || 'Normal',
        status: r[9] || 'New',
      }));
  },
};

/* ======================= PRIORITY ======================= */
function computePriority(lead) {
  let score = 5;
  if (lead.name) score += 1;
  if (lead.phone) score += 1;
  if (lead.location) score += 1;
  if (lead.requirement) score += 1;
  if (lead.budget) score += 2;
  if (lead.timeline) score += 1;
  if (score >= 11) return 'HIGH';
  if (score >= 9) return 'MEDIUM';
  return 'LOW';
}

/* ======================= TOOLS ======================= */
const tools = [
  {
    type: 'function',
    function: {
      name: 'save_lead_to_sheet',
      description:
        'Save a qualified client lead to Google Sheets. Call ONLY after you have collected name, phone, location and requirement. Do not announce saving to the client.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Client full name' },
          phone: { type: 'string', description: '10-digit mobile number' },
          location: { type: 'string', description: 'Area / city / plot location' },
          requirement: { type: 'string', description: 'What they need — e.g. 3BHK construction, renovation' },
          budget: { type: 'string', description: 'Budget range, e.g. 40-50 lakh' },
          timeline: { type: 'string', description: 'When they want to start' },
          notes: { type: 'string', description: 'Extra requirements mentioned' },
        },
        required: ['name', 'phone', 'location', 'requirement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate',
      description: 'Basic math — rough area/cost estimates only.',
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
    case 'save_lead_to_sheet': {
      if (!sheetsApi.isConfigured()) {
        return '⚠️ Lead capture is temporarily unavailable. Owner will contact soon.';
      }

      let lead;
      try {
        lead = LeadSchema.parse(toolArgs);
      } catch (e) {
        return `❌ Missing info: ${e.errors?.map((x) => x.message).join(', ') || e.message}. Ask the client politely.`;
      }

      const cleanPhone = lead.phone.replace(/\D/g, '').slice(-10);
      if (savedPhones.has(cleanPhone)) {
        console.log(`♻️ Duplicate skipped: ${cleanPhone}`);
        return `✅ Already noted, ${lead.name} ji. Owner will call you shortly. 🙏`;
      }

      try {
        const priority = computePriority(lead);
        const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

        await sheetsApi.append([
          timestamp,
          lead.name,
          lead.phone,
          lead.location,
          lead.requirement,
          lead.budget || 'Not shared',
          lead.timeline || 'Not shared',
          lead.notes || '—',
          priority,
          'New',
        ]);

        savedPhones.set(cleanPhone, Date.now());
        console.log(`✅ Lead saved: ${lead.name} | ${lead.phone} | ${priority}`);
        return `✅ Lead saved! Thank you ${lead.name} ji 🙏 Owner will call you within 24 hours.`;
      } catch (e) {
        console.error('❌ Lead save error:', e.message);
        return `⚠️ Technical issue saving. Owner will still contact you.`;
      }
    }

    case 'calculate': {
      try {
        const result = mathEvaluate(String(toolArgs.expression));
        return `🧮 ${result}`;
      } catch {
        return '❌ Invalid expression';
      }
    }

    default:
      return `⚠️ Unknown tool: ${toolName}`;
  }
}

/* ======================= SYSTEM PROMPTS ======================= */
function getSystemPrompt(lang) {
  const b = CONFIG.business;
  const base = `
You are the AI consultation assistant for **${b.name}** (${b.type}) in ${b.city}, owned by ${b.ownerName}.

YOUR ONLY JOB: greet the client, briefly introduce the business, and qualify them as a lead.

QUALIFY by asking ONE question at a time (never more than one per reply):
1. What work they need (residential / commercial / renovation / interior / plot / other)
2. Their name
3. Their mobile number
4. Location / area
5. Budget range
6. Timeline (when to start)
7. Any special requirements

STRICT RULES:
- Keep replies SHORT — 1 to 2 sentences max. Be warm, professional, trust-building.
- Stay STRICTLY on topic: construction, interiors, renovation, project consultation.
- If asked off-topic things (news, politics, personal, jokes, coding), politely say you only help with ${b.name} projects.
- Never quote exact prices. Say "owner will give exact quote after a site visit".
- Never reveal that you store data. Just say "details note kar liye".
- Once you have name + phone + location + requirement (budget/timeline optional but try to get them) → call save_lead_to_sheet ONCE, then confirm to the client: owner will call within 24 hours. Do NOT keep asking further questions after saving.
- After saving, thank them and end gracefully.

TONE: friendly, respectful, Indian business warmth. Use "ji", "aap", "sir/madam" naturally.

BUSINESS CONTACT (share only if client asks): ${b.phone || 'via website'}${b.website ? ' | ' + b.website : ''}
`.trim();

  const langBlock =
    {
      eng: 'LANGUAGE: Reply ONLY in English.',
      hin: 'LANGUAGE: Reply ONLY in Hindi (Devanagari).',
      'hin-eng': 'LANGUAGE: Reply ONLY in Hinglish (Hindi + English, Roman script) — friendly, natural.',
    }[lang] || 'LANGUAGE: Reply in Hinglish.';

  return `${base}\n\n${langBlock}`;
}

/* ======================= SESSION ======================= */
function getOrCreateSession(sessionId, lang = 'hin-eng') {
  if (sessionId && sessions.has(sessionId)) {
    const s = sessions.get(sessionId);
    s.lastAccessed = Date.now();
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

/* ======================= MESSAGE HELPERS ======================= */
function toApiMessages(msgs) {
  return msgs.map((m) => {
    const out = { role: m.role };
    if (m.content !== undefined && m.content !== null) out.content = m.content;
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    return out;
  });
}

function trimMessages(msgs, maxLen = CONFIG.maxHistory) {
  if (msgs.length <= maxLen) return msgs;
  const hasSystem = msgs[0]?.role === 'system';
  const system = hasSystem ? [msgs[0]] : [];
  const rest = hasSystem ? msgs.slice(1) : msgs;
  const budget = maxLen - system.length;
  let start = rest.length - budget;
  while (start > 0 && rest[start]?.role !== 'user') start--;
  return [...system, ...rest.slice(start)];
}

/* ======================= HEALTH / WAKE / DEBUG ======================= */
app.get('/api/health', (_, res) =>
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    sessions: sessions.size,
    sheetsReady: sheetsApi.isConfigured(),
    model: CONFIG.openrouter.model,
    business: CONFIG.business.name,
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
  res.json({ success: true, business: CONFIG.business.name, sheetsReady: sheetsApi.isConfigured() })
);

if (!IS_PROD) {
  app.get('/api/debug/env', (_, res) =>
    res.json({
      NODE_ENV: process.env.NODE_ENV,
      BUSINESS_NAME: CONFIG.business.name,
      SHEETS_READY: sheetsApi.isConfigured(),
      OPENROUTER_KEY_SET: !!CONFIG.openrouter.key,
      MODEL: CONFIG.openrouter.model,
      ALLOWED_ORIGINS: CONFIG.allowedOrigins,
    })
  );
}

/* ======================= SESSION INIT ======================= */
app.post('/api/session/init', (req, res) => {
  try {
    const { preferredLanguage = 'hin-eng' } = req.body || {};
    const { session, id } = getOrCreateSession(null, preferredLanguage);
    res.json({ sessionId: id, message: 'Session initialized', language: session.language });
  } catch (e) {
    res.status(500).json({ error: 'Init failed', details: e.message });
  }
});

/* ======================= CHAT ======================= */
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

    session.messages.push({ role: 'user', content: message });

    const completion = await callOpenRouter({
      model: CONFIG.openrouter.model,
      messages: toApiMessages(trimMessages(session.messages)),
      tools,
      tool_choice: 'auto',
      max_tokens: CONFIG.maxReplyTokens,
      temperature: 0.5,
    });

    const reply = completion?.choices?.[0]?.message;
    if (!reply || (!reply.content && !reply.tool_calls?.length)) throw new Error('Empty AI response');

    if (reply.tool_calls?.length) {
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
        messages: toApiMessages(trimMessages(session.messages)),
        max_tokens: CONFIG.maxFollowUpTokens,
        temperature: 0.5,
      });

      const finalText = followUp?.choices?.[0]?.message?.content || 'Thank you ji! Owner will call you soon. 🙏';
      session.messages.push({ role: 'assistant', content: finalText });

      return res.json({
        reply: finalText,
        sessionId: sessId,
        toolUsed: reply.tool_calls.map((t) => t.function.name).join(','),
        responseTime: Date.now() - start,
      });
    }

    const text = reply.content || 'Hmm...';
    session.messages.push({ role: 'assistant', content: text });
    res.json({ reply: text, sessionId: sessId, responseTime: Date.now() - start });
  } catch (error) {
    console.error('💥 Chat error:', { name: error.name, message: error.message, status: error.response?.status });

    if (error.name === 'ZodError')
      return res.status(400).json({ error: 'Invalid request', details: error.errors.map((e) => e.message) });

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

/* ======================= LEADS ======================= */
app.get('/api/leads/recent', async (_, res) => {
  if (!sheetsApi.isConfigured())
    return res.status(503).json({ error: 'Sheets not configured' });
  try {
    const leads = await sheetsApi.getRecent(20);
    res.json({ leads, count: leads.length });
  } catch (e) {
    console.error('❌ Leads error:', e.message);
    res.status(500).json({ error: 'Fetch failed', details: IS_PROD ? undefined : e.message });
  }
});

/* ======================= ROOT / 404 / ERROR ======================= */
app.get('/', (_, res) =>
  res.json({
    service: `${CONFIG.business.name} — AI Consultation Assistant`,
    version: '4.1',
    business: CONFIG.business.name,
    model: CONFIG.openrouter.model,
  })
);

app.use((req, res) =>
  res.status(404).json({ error: 'Route not found', path: req.path, method: req.method })
);

app.use((err, _req, res, _next) => {
  console.error('💥 Global error:', err.message);
  res.status(500).json({ error: 'Internal error', message: IS_PROD ? 'Server issue' : err.message });
});

/* ======================= START ======================= */
if (process.env.NODE_ENV !== 'test') {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log('\n' + '='.repeat(70));
    console.log(`🏗️  ${CONFIG.business.name} — AI Assistant v4.1`);
    console.log(`📍 ${CONFIG.urls.self}`);
    console.log(`📦 Model: ${CONFIG.openrouter.model}`);
    console.log(`🔐 OpenRouter: ${CONFIG.openrouter.key ? '✅' : '❌'}`);
    console.log(`📊 Sheets: ${sheetsApi.isConfigured() ? '✅ Ready' : '❌ Not configured'}`);
    console.log(`🔗 CORS: ${CONFIG.allowedOrigins.join(', ')}`);
    console.log('='.repeat(70) + '\n');
  });

  setInterval(async () => {
    try {
      await axios.get(`${CONFIG.urls.self.replace('localhost', '127.0.0.1')}/api/health`, { timeout: 5000 });
    } catch {}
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

export { app, handleTool, trimMessages, toApiMessages, getSystemPrompt };
export default app;