import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  WAMessageStatus,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { AUTH_DIR, getConfig, updateLastSentStatus } from './storage.js';

const IDLE_SLEEP_MS = 12000;
const CONNECT_TIMEOUT_MS = 25000;

// Logger silencioso compatível com a interface esperada pelo Baileys
const silentLogger = {
  level: 'silent',
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

let sock = null;
// disconnected | connecting | qr | connected | standby | logged_out
let status = 'disconnected';
let qrDataUrl = null;
let phoneNumber = null;
let lastError = null;
let isConnecting = false;
let manualDisconnect = false;
let intentionalSleep = false;
let idleSleepTimer = null;
let openWaiters = [];

function hasSavedSession() {
  return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
}

function readSavedPhoneNumber() {
  try {
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) return null;
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));
    const rawId = creds?.me?.id || '';
    return rawId ? rawId.split(':')[0].split('@')[0] : null;
  } catch {
    return null;
  }
}

function clearIdleSleepTimer() {
  if (idleSleepTimer) {
    clearTimeout(idleSleepTimer);
    idleSleepTimer = null;
  }
}

function scheduleIdleSleep(delayMs = IDLE_SLEEP_MS) {
  clearIdleSleepTimer();
  idleSleepTimer = setTimeout(() => {
    idleSleepTimer = null;
    if (status === 'connected') {
      sleepWhatsApp().catch((err) => {
        console.warn('[WHATSAPP] Erro ao entrar em modo standby:', err.message);
      });
    }
  }, delayMs);
}

function resolveOpenWaiters(err = null) {
  const waiters = openWaiters;
  openWaiters = [];
  for (const w of waiters) {
    clearTimeout(w.timer);
    if (err) w.reject(err);
    else w.resolve();
  }
}

function normalizeDigits(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0].replace(/\D/g, '');
}

function jidMatchesTarget(candidateJid, targetJid) {
  if (!candidateJid || !targetJid) return false;
  if (candidateJid === targetJid) return true;
  if (targetJid.endsWith('@g.us')) {
    return candidateJid === targetJid;
  }
  const candDigits = normalizeDigits(candidateJid);
  const targetDigits = normalizeDigits(targetJid);
  return Boolean(candDigits && targetDigits && candDigits === targetDigits);
}

function hasUserReplyContent(message) {
  if (!message || typeof message !== 'object') return false;
  const ignoredKeys = new Set([
    'protocolMessage',
    'senderKeyDistributionMessage',
    'messageContextInfo',
  ]);
  return Object.keys(message).some((key) => !ignoredKeys.has(key));
}

function handleReadStatusUpdate(messageId) {
  const config = getConfig();
  const last = config.lastSent;
  if (!last || !last.messageId || last.read) return;
  if (messageId !== last.messageId) return;

  const nowIso = new Date().toISOString();
  updateLastSentStatus({ read: true, readAt: nowIso });
  console.log(`[WHATSAPP] Confirmação de leitura detectada para mensagem enviada a ${last.recipientName}.`);
}

function handleIncomingMessages(messages = []) {
  const config = getConfig();
  const last = config.lastSent;
  if (!last || last.replied) return;

  const sentAtMs = new Date(last.sentAt).getTime();

  for (const msg of messages) {
    if (!msg?.key || msg.key.fromMe) continue;
    if (msg.key.remoteJid === 'status@broadcast') continue;
    if (!hasUserReplyContent(msg.message)) continue;

    const candidates = [msg.key.remoteJid, msg.key.remoteJidAlt].filter(Boolean);
    const fromTarget = candidates.some((jid) => jidMatchesTarget(jid, last.recipientJid));
    if (!fromTarget) continue;

    const rawTs = Number(msg.messageTimestamp || 0);
    const msgTimeMs = rawTs > 0 ? rawTs * 1000 : Date.now();
    if (msgTimeMs + 5000 < sentAtMs) continue;

    const nowIso = new Date().toISOString();
    updateLastSentStatus({
      read: true,
      readAt: last.readAt || nowIso,
      replied: true,
      repliedAt: nowIso,
    });
    console.log(`[WHATSAPP] Resposta detectada de ${last.recipientName}! Próximo envio liberado.`);
    break;
  }
}

export function getWhatsAppState() {
  const saved = hasSavedSession();
  return {
    status,
    connected: status === 'connected',
    paired: status === 'connected' || status === 'standby',
    qrDataUrl: status === 'qr' ? qrDataUrl : null,
    phoneNumber: phoneNumber || (saved ? readSavedPhoneNumber() : null),
    lastError,
    hasSavedSession: saved,
  };
}

export async function initWhatsAppOnStartup() {
  if (hasSavedSession()) {
    status = 'standby';
    phoneNumber = readSavedPhoneNumber();
    console.log('[WHATSAPP] Sessão salva encontrada. Iniciando em modo standby (offline até a hora de verificar/enviar).');
  } else {
    status = 'disconnected';
    console.log('[WHATSAPP] Nenhuma sessão salva. Aguardando pareamento pelo painel web.');
  }
}

async function openSocket({ autoSleepAfterOpen = true } = {}) {
  if (status === 'connected' && sock) {
    if (autoSleepAfterOpen) scheduleIdleSleep();
    return;
  }

  if (isConnecting) {
    return;
  }

  // Se a sessão anterior foi encerrada por loggedOut, limpa os arquivos antes de parear de novo
  if (status === 'logged_out' && fs.existsSync(AUTH_DIR)) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  }

  clearIdleSleepTimer();
  manualDisconnect = false;
  intentionalSleep = false;
  isConnecting = true;
  status = 'connecting';
  qrDataUrl = null;
  lastError = null;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (err) {
      console.warn('[WHATSAPP] Falha ao consultar versão mais recente, usando padrão:', err.message);
    }

    const socket = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      browser: Browsers.ubuntu('SmartScheduler'),
      logger: silentLogger,
      syncFullHistory: false,
      markOnlineOnConnect: false, // Nunca marca como Online apenas ao conectar
    });

    sock = socket;

    socket.ev.on('creds.update', saveCreds);

    socket.ev.on('messages.update', (updates) => {
      for (const item of updates) {
        if (item?.update?.status >= WAMessageStatus.READ) {
          handleReadStatusUpdate(item?.key?.id);
        }
      }
    });

    socket.ev.on('message-receipt.update', (updates) => {
      for (const item of updates) {
        if (item?.receipt?.readTimestamp || item?.receipt?.playedTimestamp) {
          handleReadStatusUpdate(item?.key?.id);
        }
      }
    });

    socket.ev.on('messages.upsert', (event) => {
      handleIncomingMessages(event?.messages || []);
    });

    socket.ev.on('connection.update', async (update) => {
      if (sock !== socket) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          status = 'qr';
          lastError = null;
          console.log('[WHATSAPP] QR Code gerado. Aguardando leitura pelo painel web.');
        } catch (err) {
          lastError = 'Falha ao gerar imagem do QR Code.';
          console.error('[WHATSAPP] Erro ao converter QR Code:', err.message);
        }
      }

      if (connection === 'open') {
        isConnecting = false;
        status = 'connected';
        qrDataUrl = null;
        lastError = null;
        const rawId = socket.user?.id || '';
        phoneNumber = rawId ? rawId.split(':')[0].split('@')[0] : readSavedPhoneNumber();
        console.log('[WHATSAPP] Sessão conectada temporariamente (markOnlineOnConnect=false).');
        resolveOpenWaiters();

        if (autoSleepAfterOpen) {
          scheduleIdleSleep();
        }
      }

      if (connection === 'close') {
        isConnecting = false;
        qrDataUrl = null;
        sock = null;
        clearIdleSleepTimer();

        if (manualDisconnect) {
          status = 'disconnected';
          phoneNumber = null;
          resolveOpenWaiters(new Error('WhatsApp desconectado manualmente.'));
          console.log('[WHATSAPP] Desconectado manualmente pelo painel.');
          return;
        }

        if (intentionalSleep) {
          status = hasSavedSession() ? 'standby' : 'disconnected';
          intentionalSleep = false;
          resolveOpenWaiters(new Error('WhatsApp entrou em modo standby.'));
          console.log('[WHATSAPP] Socket encerrado. Conta agora offline (standby).');
          return;
        }

        const statusCode = lastDisconnect?.error?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          status = 'logged_out';
          phoneNumber = null;
          lastError = 'Sessão desconectada no WhatsApp. Clique em "Conectar WhatsApp" para parear novamente.';
          resolveOpenWaiters(new Error('Sessão WhatsApp encerrada (loggedOut).'));
          console.error('[WHATSAPP] Sessão encerrada (loggedOut). Reconexão automática cancelada.');
          return;
        }

        // Durante pareamento/operação sob demanda, retorna a standby se houver sessão salva
        status = hasSavedSession() ? 'standby' : 'disconnected';
        lastError = null;
        resolveOpenWaiters(new Error(`Conexão encerrada (código: ${statusCode ?? 'desconhecido'}).`));
      }
    });
  } catch (err) {
    isConnecting = false;
    status = hasSavedSession() ? 'standby' : 'disconnected';
    lastError = 'Não foi possível iniciar a conexão com o WhatsApp.';
    resolveOpenWaiters(err);
    console.error('[WHATSAPP] Erro ao conectar:', err.message);
  }
}

export async function connectWhatsApp() {
  if (status === 'connected' || isConnecting) {
    return getWhatsAppState();
  }
  await openSocket({ autoSleepAfterOpen: true });
  return getWhatsAppState();
}

export async function sleepWhatsApp() {
  clearIdleSleepTimer();
  const activeSocket = sock;
  if (!activeSocket) {
    status = hasSavedSession() ? 'standby' : 'disconnected';
    return getWhatsAppState();
  }

  intentionalSleep = true;
  try {
    await activeSocket.sendPresenceUpdate('unavailable');
  } catch {
    // ignora erro se o socket já estiver fechando
  }

  try {
    activeSocket.end(undefined);
  } catch {
    // ignora erro ao encerrar socket
  }

  sock = null;
  isConnecting = false;
  status = hasSavedSession() ? 'standby' : 'disconnected';
  return getWhatsAppState();
}

export async function wakeWhatsApp(timeoutMs = CONNECT_TIMEOUT_MS) {
  if (!hasSavedSession()) {
    throw new Error('WhatsApp não pareado. Conecte pelo painel usando QR Code.');
  }

  if (status === 'connected' && sock) {
    clearIdleSleepTimer();
    return;
  }

  const waitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      openWaiters = openWaiters.filter((w) => w.resolve !== resolve);
      reject(new Error('Tempo esgotado ao acordar sessão do WhatsApp.'));
    }, timeoutMs);
    openWaiters.push({ resolve, reject, timer });
  });

  await openSocket({ autoSleepAfterOpen: false });
  await waitPromise;
}

export async function syncDeliveryAndReplies(waitMs = 8000) {
  await wakeWhatsApp();

  // Aguarda eventos pendentes (recibos de leitura e respostas) chegarem do servidor do WhatsApp
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    const cfg = getConfig();
    if (!cfg.lastSent || cfg.lastSent.replied) {
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function disconnectWhatsApp() {
  clearIdleSleepTimer();
  manualDisconnect = true;
  intentionalSleep = false;
  isConnecting = false;

  const activeSocket = sock;
  sock = null;

  if (activeSocket) {
    try {
      await activeSocket.logout();
    } catch {
      try {
        activeSocket.end(undefined);
      } catch {
        // ignora erros ao encerrar socket já fechado
      }
    }
  }

  if (fs.existsSync(AUTH_DIR)) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  }

  status = 'disconnected';
  qrDataUrl = null;
  phoneNumber = null;
  lastError = null;

  return getWhatsAppState();
}

export async function listWhatsAppGroups() {
  await wakeWhatsApp();
  try {
    const participating = await sock.groupFetchAllParticipating();
    return Object.values(participating)
      .map((group) => ({
        target: group.id,
        name: group.subject || 'Grupo sem nome',
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  } finally {
    scheduleIdleSleep(5000);
  }
}

export async function sendWhatsAppMessage(jid, text) {
  await wakeWhatsApp();
  try {
    try {
      await sock.sendPresenceUpdate('available', jid);
    } catch {
      // presença é opcional
    }

    const sent = await sock.sendMessage(jid, { text });

    // Breve pausa para garantir entrega do pacote antes de ficar offline
    await new Promise((r) => setTimeout(r, 1500));

    try {
      await sock.sendPresenceUpdate('unavailable', jid);
    } catch {
      // ignora erro de presença
    }

    return sent?.key?.id || null;
  } finally {
    await sleepWhatsApp();
  }
}
