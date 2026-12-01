import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { DATA_DIR, getConfig, getMessages, getRecipients } from './storage.js';
import { initWhatsAppOnStartup } from './whatsapp.js';
import { startScheduler } from './scheduler.js';
import { createApiRouter } from './routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();

if (!ADMIN_PASSWORD) {
  console.error('[ERRO] Defina ADMIN_PASSWORD no arquivo .env antes de iniciar o servidor.');
  process.exit(1);
}

// Inicializa arquivos JSON no diretório persistente
getConfig();
getMessages();
getRecipients();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Cabeçalhos básicos de segurança
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.json({ limit: '128kb' }));

// API REST protegida na mesma origem
app.use('/api', createApiRouter(ADMIN_PASSWORD));

// Arquivos estáticos públicos (nunca expõe DATA_DIR, config.json ou auth_info)
app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[SERVER] WhatsApp Smart Scheduler ativo na porta ${PORT}`);
  console.log(`[SERVER] Diretório de dados persistentes: ${DATA_DIR}`);
});

startScheduler();
initWhatsAppOnStartup().catch((err) => {
  console.error('[WHATSAPP] Erro ao restaurar sessão inicial:', err.message);
});
