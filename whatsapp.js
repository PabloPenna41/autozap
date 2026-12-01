import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { AUTH_DIR } from './storage.js';

const RECONNECT_DELAY_MS = 5000;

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
let status = 'disconnected'; // disconnected | connecting | qr | connected | logged_out
let qrDataUrl = null;
let phoneNumber = null;
let lastError = null;
let isConnecting = false;
let manualDisconnect = false;
let reconnectTimer = null;

function hasSavedSession() {
  return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

export function getWhatsAppState() {
  return {
    status,
    connected: status === 'connected',
    qrDataUrl: status === 'qr' ? qrDataUrl : null,
    phoneNumber,
    lastError,
    hasSavedSession: hasSavedSession(),
  };
}

export async function initWhatsAppOnStartup() {
  if (hasSavedSession()) {
    console.log('[WHATSAPP] Sessão anterior detectada. Recuperando conexão automaticamente...');
    await connectWhatsApp();
  } else {
    console.log('[WHATSAPP] Nenhuma sessão salva. Aguardando pareamento pelo painel web.');
  }
}

export async function connectWhatsApp() {
  // Evita múltiplas conexões simultâneas
  if (isConnecting || status === 'connected') {
    return getWhatsAppState();
  }

  // Se a sessão anterior foi encerrada por loggedOut, limpa os arquivos antes de parear de novo
  if (status === 'logged_out' && fs.existsSync(AUTH_DIR)) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  }

  clearReconnectTimer();
  manualDisconnect = false;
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
    });

    sock = socket;

    socket.ev.on('creds.update', saveCreds);

    socket.ev.on('connection.update', async (update) => {
      // Ignora eventos de instâncias antigas do socket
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
        phoneNumber = rawId ? rawId.split(':')[0].split('@')[0] : null;
        clearReconnectTimer();
        console.log('[WHATSAPP] Conectado com sucesso.');
      }

      if (connection === 'close') {
        isConnecting = false;
        qrDataUrl = null;
        phoneNumber = null;
        sock = null;

        if (manualDisconnect) {
          status = 'disconnected';
          console.log('[WHATSAPP] Desconectado manualmente pelo painel.');
          return;
        }

        const statusCode = lastDisconnect?.error?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          status = 'logged_out';
          lastError = 'Sessão desconectada no WhatsApp. Clique em "Conectar WhatsApp" para parear novamente.';
          console.error('[WHATSAPP] Sessão encerrada (loggedOut). Reconexão automática cancelada.');
          return;
        }

        status = 'connecting';
        lastError = 'Conexão perdida. Tentando reconectar automaticamente...';
        console.warn(
          `[WHATSAPP] Conexão encerrada (código: ${statusCode ?? 'desconhecido'}). Reconectando em ${RECONNECT_DELAY_MS / 1000}s...`
        );

        clearReconnectTimer();
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectWhatsApp().catch((err) => {
            console.error('[WHATSAPP] Erro na reconexão automática:', err.message);
          });
        }, RECONNECT_DELAY_MS);
      }
    });
  } catch (err) {
    isConnecting = false;
    status = 'disconnected';
    lastError = 'Não foi possível iniciar a conexão com o WhatsApp.';
    console.error('[WHATSAPP] Erro ao conectar:', err.message);
  }

  return getWhatsAppState();
}

export async function disconnectWhatsApp() {
  clearReconnectTimer();
  manualDisconnect = true;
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
  if (status !== 'connected' || !sock) {
    throw new Error('WhatsApp não está conectado.');
  }

  const participating = await sock.groupFetchAllParticipating();
  return Object.values(participating)
    .map((group) => ({
      target: group.id,
      name: group.subject || 'Grupo sem nome',
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

export async function sendWhatsAppMessage(jid, text) {
  if (status !== 'connected' || !sock) {
    throw new Error('WhatsApp desconectado.');
  }
  await sock.sendMessage(jid, { text });
}
