import crypto from 'node:crypto';
import express from 'express';
import {
  getConfig,
  saveConfig,
  validateConfigUpdate,
  getMessages,
  saveMessages,
  validateMessagePayload,
  getRecipients,
  saveRecipients,
  validateRecipientPayload,
  generateId,
} from './storage.js';
import {
  getWhatsAppState,
  connectWhatsApp,
  disconnectWhatsApp,
  listWhatsAppGroups,
} from './whatsapp.js';
import { getSchedulerStatus, refreshScheduler } from './scheduler.js';

const SESSION_COOKIE_NAME = 'wss_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutos
const MAX_LOGIN_ATTEMPTS = 5;

const sessions = new Map();
const loginAttempts = new Map();

function parseCookies(cookieHeader = '') {
  const result = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      result[key] = decodeURIComponent(val);
    }
  }
  return result;
}

function safeCompare(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    return { blocked: false, retryAfterSec: 0 };
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    return { blocked: true, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { blocked: false, retryAfterSec: 0 };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearLoginFailures(ip) {
  loginAttempts.delete(ip);
}

function getActiveSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (!sid) return null;

  const session = sessions.get(sid);
  if (!session) return null;

  if (Date.now() > session.expiresAt) {
    sessions.delete(sid);
    return null;
  }

  return { sid, ...session };
}

function setSessionCookie(req, res, sid) {
  const isProdHttps = process.env.NODE_ENV === 'production' || req.secure;
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(sid)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isProdHttps) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const isProdHttps = process.env.NODE_ENV === 'production' || req.secure;
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (isProdHttps) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function createApiRouter(adminPassword) {
  const router = express.Router();

  // --- Autenticação ---
  router.get('/auth/me', (req, res) => {
    const session = getActiveSession(req);
    if (!session) {
      return res.json({ authenticated: false });
    }
    return res.json({
      authenticated: true,
      csrfToken: session.csrfToken,
    });
  });

  router.post('/auth/login', (req, res) => {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (rate.blocked) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      return res.status(429).json({
        error: `Muitas tentativas de login. Tente novamente em ${Math.ceil(rate.retryAfterSec / 60)} minuto(s).`,
      });
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password || !safeCompare(password, adminPassword)) {
      recordFailedLogin(ip);
      return res.status(401).json({ error: 'Senha administrativa inválida.' });
    }

    clearLoginFailures(ip);

    const sid = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, {
      csrfToken,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });

    setSessionCookie(req, res, sid);
    return res.json({
      authenticated: true,
      csrfToken,
    });
  });

  // --- Middleware de sessão + CSRF para todas as demais rotas ---
  router.use((req, res, next) => {
    const session = getActiveSession(req);
    if (!session) {
      return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const headerToken = String(req.headers['x-csrf-token'] || '');
      if (!headerToken || !safeCompare(headerToken, session.csrfToken)) {
        return res.status(403).json({ error: 'Token CSRF inválido.' });
      }
    }

    req.session = session;
    return next();
  });

  router.post('/auth/logout', (req, res) => {
    sessions.delete(req.session.sid);
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  });

  // --- Painel / Estado geral ---
  router.get('/status', (_req, res) => {
    return res.json({
      whatsapp: getWhatsAppState(),
      scheduler: getSchedulerStatus(),
      config: getConfig(),
    });
  });

  // --- WhatsApp ---
  router.post('/whatsapp/connect', async (_req, res) => {
    const state = await connectWhatsApp();
    return res.json(state);
  });

  router.post('/whatsapp/disconnect', async (_req, res) => {
    const state = await disconnectWhatsApp();
    return res.json(state);
  });

  router.get('/whatsapp/groups', async (_req, res) => {
    try {
      const groups = await listWhatsAppGroups();
      return res.json({ groups });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });

  // --- Automação / Configuração ---
  router.get('/config', (_req, res) => {
    return res.json({
      config: getConfig(),
      scheduler: getSchedulerStatus(),
    });
  });

  router.put('/config', (req, res) => {
    const current = getConfig();
    const { errors, value } = validateConfigUpdate(req.body || {}, current);

    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    if (value.selectedRecipientId) {
      const exists = getRecipients().some((r) => r.id === value.selectedRecipientId);
      if (!exists) {
        return res.status(400).json({ error: 'O destinatário selecionado não existe.' });
      }
    }

    saveConfig(value);
    refreshScheduler();

    return res.json({
      config: value,
      scheduler: getSchedulerStatus(),
    });
  });

  router.post('/automation/toggle', (_req, res) => {
    const current = getConfig();
    const next = { ...current, enabled: !current.enabled };
    saveConfig(next);
    refreshScheduler();

    return res.json({
      config: next,
      scheduler: getSchedulerStatus(),
    });
  });

  // --- Mensagens ---
  router.get('/messages', (_req, res) => {
    return res.json({ messages: getMessages() });
  });

  router.post('/messages', (req, res) => {
    const { errors, value } = validateMessagePayload(req.body);
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    const messages = getMessages();
    const created = { id: generateId(), ...value };
    messages.push(created);
    saveMessages(messages);

    return res.status(201).json({ message: created, messages });
  });

  router.put('/messages/:id', (req, res) => {
    const messages = getMessages();
    const index = messages.findIndex((m) => m.id === req.params.id);
    if (index === -1) {
      return res.status(404).json({ error: 'Mensagem não encontrada.' });
    }

    const { errors, value } = validateMessagePayload({
      ...messages[index],
      ...req.body,
    });
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    messages[index] = { id: messages[index].id, ...value };
    saveMessages(messages);

    return res.json({ message: messages[index], messages });
  });

  router.delete('/messages/:id', (req, res) => {
    const messages = getMessages();
    const filtered = messages.filter((m) => m.id !== req.params.id);
    if (filtered.length === messages.length) {
      return res.status(404).json({ error: 'Mensagem não encontrada.' });
    }

    saveMessages(filtered);
    return res.json({ messages: filtered });
  });

  // --- Destinatários ---
  router.get('/recipients', (_req, res) => {
    return res.json({ recipients: getRecipients() });
  });

  router.post('/recipients', (req, res) => {
    const { errors, value } = validateRecipientPayload(req.body);
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    const recipients = getRecipients();
    if (recipients.some((r) => r.target === value.target)) {
      return res.status(409).json({ error: 'Este destinatário já está cadastrado.' });
    }

    const created = { id: generateId(), ...value };
    recipients.push(created);
    saveRecipients(recipients);

    return res.status(201).json({ recipient: created, recipients });
  });

  router.put('/recipients/:id', (req, res) => {
    const recipients = getRecipients();
    const index = recipients.findIndex((r) => r.id === req.params.id);
    if (index === -1) {
      return res.status(404).json({ error: 'Destinatário não encontrado.' });
    }

    const { errors, value } = validateRecipientPayload({
      ...recipients[index],
      ...req.body,
    });
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    const duplicate = recipients.some(
      (r, idx) => idx !== index && r.target === value.target
    );
    if (duplicate) {
      return res.status(409).json({ error: 'Já existe outro destinatário com este número/grupo.' });
    }

    recipients[index] = { id: recipients[index].id, ...value };
    saveRecipients(recipients);

    return res.json({ recipient: recipients[index], recipients });
  });

  router.delete('/recipients/:id', (req, res) => {
    const recipients = getRecipients();
    const filtered = recipients.filter((r) => r.id !== req.params.id);
    if (filtered.length === recipients.length) {
      return res.status(404).json({ error: 'Destinatário não encontrado.' });
    }

    saveRecipients(filtered);

    // Se o destinatário removido era o selecionado na automação, limpa a seleção
    const config = getConfig();
    if (config.selectedRecipientId === req.params.id) {
      saveConfig({ ...config, selectedRecipientId: null });
    }

    return res.json({ recipients: filtered });
  });

  return router;
}
