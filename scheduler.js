import crypto from 'node:crypto';
import cron from 'node-cron';
import { getConfig, saveConfig, getMessages, getRecipients } from './storage.js';
import {
  getWhatsAppState,
  sendWhatsAppMessage,
  syncDeliveryAndReplies,
  sleepWhatsApp,
} from './whatsapp.js';

let cronTask = null;
let nextCheckAt = null;
let isChecking = false;

function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function getCurrentMinutesInTimezone(timezone, date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

export function isWithinTimeWindow(startTime, endTime, timezone, date = new Date()) {
  const nowMinutes = getCurrentMinutesInTimezone(timezone, date);
  const startMinutes = timeToMinutes(startTime);
  const endMinutes = timeToMinutes(endTime);

  if (startMinutes <= endMinutes) {
    return nowMinutes >= startMinutes && nowMinutes <= endMinutes;
  }
  // Suporte caso a janela atravesse a meia-noite (ex.: 22:00 até 06:00)
  return nowMinutes >= startMinutes || nowMinutes <= endMinutes;
}

function scheduleNextCheck(intervalMinutes, fromMs = Date.now()) {
  nextCheckAt = fromMs + intervalMinutes * 60 * 1000;
}

export function getSchedulerStatus() {
  const config = getConfig();
  return {
    enabled: config.enabled,
    nextCheckAt: config.enabled && nextCheckAt ? new Date(nextCheckAt).toISOString() : null,
    lastCheckAt: config.lastCheckAt,
    lastSentAt: config.lastSentAt,
    lastResult: config.lastResult,
    lastSent: config.lastSent,
  };
}

export function refreshScheduler() {
  const config = getConfig();
  if (config.enabled) {
    scheduleNextCheck(config.intervalMinutes);
  } else {
    nextCheckAt = null;
  }
}

function recordCheckOutcome(config, nowIso, message, extra = {}) {
  const updated = {
    ...config,
    lastCheckAt: nowIso,
    lastResult: message,
    ...extra,
  };
  saveConfig(updated);
  return updated;
}

export async function runProbabilisticCheck(now = new Date()) {
  if (isChecking) {
    return { sent: false, reason: 'Verificação já em andamento.' };
  }

  isChecking = true;
  const nowIso = now.toISOString();
  let wokeForSync = false;

  try {
    let config = getConfig();

    // 1. Confirmar se a automação está ativa
    if (!config.enabled) {
      return { sent: false, reason: 'Automação pausada.' };
    }

    // 2. Confirmar se o WhatsApp está pareado (standby ou conectado; não acumula disparos se desconectado)
    const waState = getWhatsAppState();
    if (!waState.paired) {
      const msg = 'Ignorado: WhatsApp não pareado.';
      recordCheckOutcome(config, nowIso, msg);
      console.log(`[SCHEDULER] ${msg}`);
      return { sent: false, reason: msg };
    }

    // 3. Conferir se o horário atual está dentro da janela configurada
    if (!isWithinTimeWindow(config.startTime, config.endTime, config.timezone, now)) {
      const msg = `Ignorado: fora da janela (${config.startTime}–${config.endTime}).`;
      recordCheckOutcome(config, nowIso, msg);
      console.log(`[SCHEDULER] ${msg}`);
      return { sent: false, reason: msg };
    }

    // 4. Limite de frequência (intervalo mínimo entre envios, sobrevive a reinicializações)
    if (config.lastSentAt) {
      const elapsedMs = now.getTime() - new Date(config.lastSentAt).getTime();
      const minMs = config.minSendIntervalMinutes * 60 * 1000;
      if (elapsedMs >= 0 && elapsedMs < minMs) {
        const remainingMin = Math.ceil((minMs - elapsedMs) / 60000);
        const msg = `Ignorado: aguardando intervalo mínimo (${remainingMin} min restante(s)).`;
        recordCheckOutcome(config, nowIso, msg);
        console.log(`[SCHEDULER] ${msg}`);
        return { sent: false, reason: msg };
      }
    }

    // 5. Verificar se existe ao menos uma mensagem habilitada
    const activeMessages = getMessages().filter((m) => m.active);
    if (activeMessages.length === 0) {
      const msg = 'Ignorado: nenhuma mensagem ativa cadastrada.';
      recordCheckOutcome(config, nowIso, msg);
      console.log(`[SCHEDULER] ${msg}`);
      return { sent: false, reason: msg };
    }

    // 6. Verificar se existe um destinatário habilitado e autorizado
    const activeRecipients = getRecipients().filter((r) => r.active);
    let recipient = null;

    if (config.selectedRecipientId) {
      recipient = activeRecipients.find((r) => r.id === config.selectedRecipientId) || null;
      if (!recipient) {
        const msg = 'Ignorado: destinatário selecionado está inativo ou foi removido.';
        recordCheckOutcome(config, nowIso, msg);
        console.log(`[SCHEDULER] ${msg}`);
        return { sent: false, reason: msg };
      }
    } else {
      if (activeRecipients.length === 0) {
        const msg = 'Ignorado: nenhum destinatário ativo cadastrado.';
        recordCheckOutcome(config, nowIso, msg);
        console.log(`[SCHEDULER] ${msg}`);
        return { sent: false, reason: msg };
      }
      recipient = activeRecipients[crypto.randomInt(0, activeRecipients.length)];
    }

    // 7. Verificar se a última mensagem enviada foi lida e respondida (somente envia se foi respondida)
    if (config.requireReply && config.lastSent && !config.lastSent.replied) {
      wokeForSync = true;
      await syncDeliveryAndReplies(8000);
      config = getConfig();

      if (!config.lastSent?.replied) {
        const lidaTxt = config.lastSent?.read ? 'Sim' : 'Não';
        const msg = `Bloqueado: aguardando resposta de "${config.lastSent?.recipientName || 'destinatário'}" (Lida: ${lidaTxt} | Respondida: Não).`;
        recordCheckOutcome(config, nowIso, msg);
        console.log(`[SCHEDULER] ${msg}`);
        return { sent: false, reason: msg };
      }
    }

    // 8. Sorteio probabilístico entre 1 e config.probability (chance = 1 / probability)
    const roll = crypto.randomInt(1, config.probability + 1);
    if (roll !== 1) {
      const msg = `Sem envio nesta verificação (sorteio ${roll} de ${config.probability}).`;
      recordCheckOutcome(config, nowIso, msg);
      console.log(`[SCHEDULER] ${msg}`);
      return { sent: false, reason: msg };
    }

    // 9. Selecionar uma mensagem habilitada aleatoriamente
    const chosenMessage = activeMessages[crypto.randomInt(0, activeMessages.length)];

    // 10. Acordar, enviar e voltar imediatamente para standby (offline)
    const messageId = await sendWhatsAppMessage(recipient.target, chosenMessage.content);
    wokeForSync = false; // sendWhatsAppMessage já colocou em standby

    // 11. Registrar horário, resultado e rastreio de leitura/resposta
    const successMsg = `Enviado "${chosenMessage.name}" para "${recipient.name}".`;
    recordCheckOutcome(config, nowIso, successMsg, {
      lastSentAt: nowIso,
      lastSent: {
        messageId,
        recipientJid: recipient.target,
        recipientName: recipient.name,
        messageName: chosenMessage.name,
        sentAt: nowIso,
        read: false,
        readAt: null,
        replied: false,
        repliedAt: null,
      },
    });
    console.log(`[SCHEDULER] ${successMsg}`);
    return { sent: true, reason: successMsg };
  } catch (err) {
    const config = getConfig();
    const errMsg = `Erro no envio: ${err.message}`;
    recordCheckOutcome(config, nowIso, errMsg);
    console.error(`[SCHEDULER] ${errMsg}`);
    return { sent: false, reason: errMsg };
  } finally {
    if (wokeForSync) {
      await sleepWhatsApp().catch(() => {});
    }
    isChecking = false;
  }
}

export function startScheduler() {
  if (cronTask) {
    cronTask.stop();
  }

  refreshScheduler();

  // Verifica a cada minuto se o próximo horário de verificação foi atingido
  cronTask = cron.schedule('* * * * *', async () => {
    const config = getConfig();
    if (!config.enabled) {
      nextCheckAt = null;
      return;
    }

    const nowMs = Date.now();
    if (!nextCheckAt) {
      scheduleNextCheck(config.intervalMinutes, nowMs);
      return;
    }

    if (nowMs >= nextCheckAt) {
      scheduleNextCheck(config.intervalMinutes, nowMs);
      await runProbabilisticCheck(new Date(nowMs));
    }
  });

  console.log('[SCHEDULER] Motor de verificação periódica iniciado.');
}

export function stopScheduler() {
  if (cronTask) {
    cronTask.stop();
    cronTask = null;
  }
}
