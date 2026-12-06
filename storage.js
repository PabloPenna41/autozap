import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
export const AUTH_DIR = path.join(DATA_DIR, 'auth_info');

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const RECIPIENTS_FILE = path.join(DATA_DIR, 'recipients.json');

const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_CONFIG = {
  enabled: false,
  intervalMinutes: 15,
  probability: 10,
  startTime: '07:00',
  endTime: '22:00',
  timezone: 'America/Sao_Paulo',
  minSendIntervalMinutes: 30,
  requireReply: true,
  selectedRecipientId: null,
  lastSentAt: null,
  lastCheckAt: null,
  lastResult: null,
  lastSent: null,
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDataDir();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback) {
  ensureDataDir();
  if (!fs.existsSync(filePath)) {
    writeJsonAtomic(filePath, fallback);
    return structuredClone(fallback);
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[STORAGE] Erro ao ler ${path.basename(filePath)}, restaurando padrão:`, err.message);
    writeJsonAtomic(filePath, fallback);
    return structuredClone(fallback);
  }
}

export function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function normalizePhoneToJid(input) {
  const clean = String(input || '').trim();
  if (clean.endsWith('@s.whatsapp.net')) {
    const digits = clean.replace('@s.whatsapp.net', '').replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 15 ? `${digits}@s.whatsapp.net` : null;
  }
  const digits = clean.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    return null;
  }
  return `${digits}@s.whatsapp.net`;
}

export function validateConfigUpdate(input, current = DEFAULT_CONFIG) {
  const errors = [];
  const next = { ...current };

  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      errors.push('O campo "enabled" deve ser booleano.');
    } else {
      next.enabled = input.enabled;
    }
  }

  if (input.requireReply !== undefined) {
    if (typeof input.requireReply !== 'boolean') {
      errors.push('O campo "requireReply" deve ser booleano.');
    } else {
      next.requireReply = input.requireReply;
    }
  }

  if (input.intervalMinutes !== undefined) {
    const val = Number(input.intervalMinutes);
    if (!Number.isInteger(val) || val < 1 || val > 1440) {
      errors.push('Intervalo de verificação deve ser um inteiro entre 1 e 1440 minutos.');
    } else {
      next.intervalMinutes = val;
    }
  }

  if (input.probability !== undefined) {
    const val = Number(input.probability);
    if (!Number.isInteger(val) || val < 1 || val > 30) {
      errors.push('Probabilidade deve ser um inteiro entre 1 e 30.');
    } else {
      next.probability = val;
    }
  }

  if (input.minSendIntervalMinutes !== undefined) {
    const val = Number(input.minSendIntervalMinutes);
    if (!Number.isInteger(val) || val < 1 || val > 1440) {
      errors.push('Intervalo mínimo entre envios deve ser um inteiro entre 1 e 1440 minutos.');
    } else {
      next.minSendIntervalMinutes = val;
    }
  }

  if (input.startTime !== undefined) {
    const val = String(input.startTime).trim();
    if (!TIME_REGEX.test(val)) {
      errors.push('Horário inicial inválido (use HH:MM).');
    } else {
      next.startTime = val;
    }
  }

  if (input.endTime !== undefined) {
    const val = String(input.endTime).trim();
    if (!TIME_REGEX.test(val)) {
      errors.push('Horário final inválido (use HH:MM).');
    } else {
      next.endTime = val;
    }
  }

  if (input.timezone !== undefined) {
    const val = String(input.timezone).trim();
    if (!isValidTimezone(val)) {
      errors.push('Fuso horário inválido (exemplo: America/Sao_Paulo).');
    } else {
      next.timezone = val;
    }
  }

  if (input.selectedRecipientId !== undefined) {
    if (input.selectedRecipientId === null || input.selectedRecipientId === '') {
      next.selectedRecipientId = null;
    } else if (typeof input.selectedRecipientId === 'string') {
      next.selectedRecipientId = input.selectedRecipientId.trim();
    } else {
      errors.push('Destinatário selecionado inválido.');
    }
  }

  return { errors, value: next };
}

function sanitizeLastSent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.recipientJid !== 'string' || typeof raw.sentAt !== 'string') return null;
  return {
    messageId: typeof raw.messageId === 'string' ? raw.messageId : null,
    recipientJid: raw.recipientJid,
    recipientName: typeof raw.recipientName === 'string' ? raw.recipientName : '',
    messageName: typeof raw.messageName === 'string' ? raw.messageName : '',
    sentAt: raw.sentAt,
    read: Boolean(raw.read),
    readAt: typeof raw.readAt === 'string' ? raw.readAt : null,
    replied: Boolean(raw.replied),
    repliedAt: typeof raw.repliedAt === 'string' ? raw.repliedAt : null,
  };
}

export function getConfig() {
  const raw = readJsonSafe(CONFIG_FILE, DEFAULT_CONFIG);
  const { value } = validateConfigUpdate(raw, DEFAULT_CONFIG);
  value.lastSentAt = typeof raw.lastSentAt === 'string' ? raw.lastSentAt : null;
  value.lastCheckAt = typeof raw.lastCheckAt === 'string' ? raw.lastCheckAt : null;
  value.lastResult = typeof raw.lastResult === 'string' ? raw.lastResult : null;
  value.lastSent = sanitizeLastSent(raw.lastSent);
  return value;
}

export function saveConfig(nextConfig) {
  writeJsonAtomic(CONFIG_FILE, nextConfig);
  return nextConfig;
}

export function updateLastSentStatus(patch) {
  const config = getConfig();
  if (!config.lastSent) return null;
  const updated = {
    ...config,
    lastSent: {
      ...config.lastSent,
      ...patch,
    },
  };
  saveConfig(updated);
  return updated.lastSent;
}

export function getMessages() {
  const raw = readJsonSafe(MESSAGES_FILE, []);
  if (!Array.isArray(raw)) {
    writeJsonAtomic(MESSAGES_FILE, []);
    return [];
  }
  return raw.filter(
    (m) =>
      m &&
      typeof m.id === 'string' &&
      typeof m.name === 'string' &&
      typeof m.content === 'string' &&
      typeof m.active === 'boolean'
  );
}

export function saveMessages(messages) {
  writeJsonAtomic(MESSAGES_FILE, messages);
  return messages;
}

export function validateMessagePayload(body) {
  const errors = [];
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const content = typeof body?.content === 'string' ? body.content.trim() : '';
  const active = body?.active === undefined ? true : Boolean(body.active);

  if (!name || name.length > 80) {
    errors.push('O nome da mensagem é obrigatório (máximo 80 caracteres).');
  }
  if (!content || content.length > 2000) {
    errors.push('O conteúdo da mensagem é obrigatório (máximo 2000 caracteres).');
  }

  return { errors, value: { name, content, active } };
}

export function getRecipients() {
  const raw = readJsonSafe(RECIPIENTS_FILE, []);
  if (!Array.isArray(raw)) {
    writeJsonAtomic(RECIPIENTS_FILE, []);
    return [];
  }
  return raw.filter(
    (r) =>
      r &&
      typeof r.id === 'string' &&
      typeof r.name === 'string' &&
      typeof r.target === 'string' &&
      (r.type === 'contact' || r.type === 'group') &&
      typeof r.active === 'boolean'
  );
}

export function saveRecipients(recipients) {
  writeJsonAtomic(RECIPIENTS_FILE, recipients);
  return recipients;
}

export function validateRecipientPayload(body) {
  const errors = [];
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const type = body?.type === 'group' ? 'group' : 'contact';
  const active = body?.active === undefined ? true : Boolean(body.active);
  const rawTarget = typeof body?.target === 'string' ? body.target.trim() : '';

  if (!name || name.length > 80) {
    errors.push('O nome do destinatário é obrigatório (máximo 80 caracteres).');
  }

  let target = null;
  if (type === 'contact') {
    target = normalizePhoneToJid(rawTarget);
    if (!target) {
      errors.push('Número inválido. Informe com DDI e DDD (ex.: 5511999999999).');
    }
  } else {
    if (!rawTarget.endsWith('@g.us')) {
      errors.push('Identificador de grupo inválido.');
    } else {
      target = rawTarget;
    }
  }

  return { errors, value: { name, type, target, active } };
}

export function generateId() {
  return crypto.randomUUID();
}
