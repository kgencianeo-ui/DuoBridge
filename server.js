import 'dotenv/config';
import express from 'express';
import http from 'http';
import cors from 'cors';
import multer from 'multer';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GROQ = 'https://api.groq.com/openai/v1';
const MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
const VISION_MODEL = 'qwen/qwen3.8-27b';
const PORT = process.env.PORT || 3000;
let modelIdx = 0;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 1e6 });
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const audioExtensions = {
  'audio/webm': 'webm',
  'audio/mp4': 'mp4',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mpga': 'mpga',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/aac': 'aac'
};
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype))
});

class ApiError extends Error {
  constructor(message, status = 500) { super(message); this.status = status; }
}
const stripThink = (s = '') => s.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

async function groqFetch(endpoint, options) {
  if (!process.env.GROQ_API_KEY) throw new ApiError('GROQ_API_KEY is missing. Add it to your .env file.', 500);
  const res = await fetch(GROQ + endpoint, {
    ...options,
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, ...(options.headers || {}) }
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.error?.message || ''; } catch {}
    throw new ApiError(detail || `Groq error ${res.status}`, res.status);
  }
  return res;
}
async function chat(model, body) {
  const res = await groqFetch('/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, ...body })
  });
  const data = await res.json();
  return stripThink(data.choices?.[0]?.message?.content || '');
}

// Auto-detects the source language and rotates free models on 429
async function translateToRecipient(text, recipientLanguage) {
  if (!text || !text.trim()) return '';
  const system = `You are a real-time 1-on-1 translator. Automatically detect the language of the input text and translate it naturally into ${recipientLanguage}. If the text is already written in ${recipientLanguage}, return it cleanly as-is. Return ONLY the translated text—no quotes, labels, or explanations.`;
  for (let i = 0; i < MODELS.length; i++) {
    const idx = (modelIdx + i) % MODELS.length;
    try {
      const out = await chat(MODELS[idx], {
        temperature: 0.2,
        messages: [{ role: 'system', content: system }, { role: 'user', content: text }]
      });
      modelIdx = idx;
      return out;
    } catch (e) { if (e.status !== 429) throw e; }
  }
  modelIdx = (modelIdx + 1) % MODELS.length;
  throw new ApiError('Rate limit reached on all free models. Please wait a moment and try again.', 429);
}

// ---------- Sessions ----------
const sessions = new Map(); // sessionCode -> Map(socketId -> { name, targetLanguage })
const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const genCode = () => {
  let code;
  do { code = Array.from(crypto.randomBytes(6), b => CHARS[b % CHARS.length]).join(''); } while (sessions.has(code));
  return code;
};
const partnerOf = (code, id) => {
  const s = sessions.get(code);
  if (!s) return null;
  for (const [socketId, u] of s) if (socketId !== id) return { socketId, ...u };
  return null;
};
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const clean = (s, max, fallback) => String(s || fallback).trim().slice(0, max) || fallback;

function resolvePair(sessionCode, senderId) {
  const code = String(sessionCode || '').toUpperCase();
  const session = sessions.get(code);
  const sender = session?.get(senderId);
  if (!sender) throw new ApiError('You are not in an active session.', 400);
  const partner = partnerOf(code, senderId);
  if (!partner) throw new ApiError('Waiting for your partner to join before you can send.', 409);
  return { code, sender, partner };
}
const emitMessage = (code, msg) => io.to(code).emit('new-message', msg);

// ---------- REST ----------
app.post('/api/translate', async (req, res) => {
  try {
    const { text, targetLang } = req.body || {};
    if (!text || !targetLang) return res.status(400).json({ error: 'text and targetLang are required' });
    res.json({ translatedText: await translateToRecipient(text, targetLang) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.post('/api/voice-message', audioUpload.single('audio'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No audio received.' });
    const audioMimeType = req.file.mimetype.split(';')[0].toLowerCase();
    const audioExtension = audioExtensions[audioMimeType];
    if (!audioExtension) return res.status(415).json({ error: 'Unsupported audio format. Please update your browser and try again.' });
    const { sessionCode, senderId, targetLang } = req.body;
    const pair = sessionCode ? resolvePair(sessionCode, senderId) : null;
    if (!pair && !targetLang) return res.status(400).json({ error: 'sessionCode or targetLang is required.' });

    const form = new FormData();
    form.append('file', new Blob([req.file.buffer], { type: audioMimeType }), `voice.${audioExtension}`);
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'json'); // no language param: Whisper auto-detects
    const tr = await (await groqFetch('/audio/transcriptions', { method: 'POST', body: form })).json();
    const originalText = (tr.text || '').trim();
    if (!originalText) return res.status(422).json({ error: 'No speech detected. Please try again.' });

    const recipientLanguage = pair ? pair.partner.targetLanguage : targetLang;
    const translatedText = await translateToRecipient(originalText, recipientLanguage);
    if (pair) {
      emitMessage(pair.code, {
        id: newId(), type: 'voice', senderId, senderName: pair.sender.name, originalText, translatedText,
        recipientLanguage, audioUrl: `data:${audioMimeType};base64,${req.file.buffer.toString('base64')}`, timestamp: Date.now()
      });
    }
    res.json({ originalText, translatedText });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.post('/api/image-translate', imageUpload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Please upload a PNG, JPG or WEBP image (max 10 MB).' });
    const { sessionCode, senderId, targetLang } = req.body;
    const pair = sessionCode ? resolvePair(sessionCode, senderId) : null;
    if (!pair && !targetLang) return res.status(400).json({ error: 'sessionCode or targetLang is required.' });
    const recipientLanguage = pair ? pair.partner.targetLanguage : targetLang;

    const dataUrl = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
    const raw = await chat(VISION_MODEL, {
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: `Automatically detect any language visible in this image/screenshot, extract ALL visible text, and translate it into ${recipientLanguage}. Return strict JSON only: {"extractedText":"...","translatedText":"..."}. If there is no text, use empty strings.` },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }]
    });
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); }
    const result = { extractedText: parsed.extractedText || '', translatedText: parsed.translatedText || '' };
    if (pair) {
      emitMessage(pair.code, {
        id: newId(), type: 'image', senderId, senderName: pair.sender.name, imageUrl: dataUrl,
        originalText: result.extractedText, translatedText: result.translatedText, recipientLanguage, timestamp: Date.now()
      });
    }
    res.json(result);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.use((err, _req, res, _next) => res.status(err.status || 400).json({ error: err.message || 'Request failed' }));

// ---------- Socket.IO ----------
io.on('connection', (socket) => {
  const fail = (e) => socket.emit('api-error', { message: e.message, status: e.status || 500 });

  function leave() {
    const code = socket.data.session;
    if (!code) return;
    socket.data.session = null;
    socket.leave(code);
    const s = sessions.get(code);
    if (!s) return;
    const u = s.get(socket.id);
    s.delete(socket.id);
    if (s.size === 0) return void sessions.delete(code);
    io.to(code).emit('partner-disconnected', { name: u?.name || 'Your partner' });
  }

  socket.on('create-session', ({ name, targetLanguage } = {}) => {
    leave();
    const code = genCode();
    sessions.set(code, new Map([[socket.id, { name: clean(name, 24, 'Person 1'), targetLanguage: clean(targetLanguage, 60, 'English') }]]));
    socket.join(code);
    socket.data.session = code;
    socket.emit('session-created', { sessionCode: code, id: socket.id });
  });

  socket.on('join-session', ({ sessionCode, name, targetLanguage } = {}) => {
    const code = String(sessionCode || '').toUpperCase().trim();
    const s = sessions.get(code);
    if (!s) return socket.emit('session-error', { message: 'Invalid or expired invite code.' });
    if (s.has(socket.id)) return;
    if (s.size >= 2) return socket.emit('session-error', { message: 'This private session is locked (2/2 people already connected).' });
    leave();
    s.set(socket.id, { name: clean(name, 24, 'Person 2'), targetLanguage: clean(targetLanguage, 60, 'English') });
    socket.join(code);
    socket.data.session = code;
    for (const [id, u] of s) {
      const p = partnerOf(code, id);
      io.to(id).emit('session-ready', { sessionCode: code, id, partnerName: p.name, partnerLanguage: p.targetLanguage });
    }
  });

  socket.on('update-language', ({ sessionCode, targetLanguage } = {}) => {
    const code = String(sessionCode || '').toUpperCase();
    const me = sessions.get(code)?.get(socket.id);
    if (!me) return;
    me.targetLanguage = clean(targetLanguage, 60, me.targetLanguage);
    const p = partnerOf(code, socket.id);
    if (p) io.to(p.socketId).emit('partner-language-updated', { name: me.name, language: me.targetLanguage });
  });

  socket.on('live-typing', async ({ sessionCode, draftText } = {}) => {
    const code = String(sessionCode || '').toUpperCase();
    const me = sessions.get(code)?.get(socket.id);
    const partner = partnerOf(code, socket.id);
    if (!me || !partner) return;
    if (!draftText || !String(draftText).trim()) return io.to(partner.socketId).emit('partner-typing-preview', { text: '', name: me.name });
    try {
      const text = await translateToRecipient(String(draftText).slice(0, 2000), partner.targetLanguage);
      io.to(partner.socketId).emit('partner-typing-preview', { text, name: me.name });
    } catch (e) { if (e.status === 429) fail(e); }
  });

  socket.on('send-message', async ({ sessionCode, text } = {}) => {
    const code = String(sessionCode || '').toUpperCase();
    const me = sessions.get(code)?.get(socket.id);
    if (!me || !text || !String(text).trim()) return;
    const partner = partnerOf(code, socket.id);
    if (!partner) return fail(new ApiError('Waiting for your partner to join before you can send.', 409));
    try {
      const original = String(text).slice(0, 4000);
      const translatedText = await translateToRecipient(original, partner.targetLanguage);
      emitMessage(code, {
        id: newId(), type: 'text', senderId: socket.id, senderName: me.name, originalText: original,
        translatedText, recipientLanguage: partner.targetLanguage, timestamp: Date.now()
      });
      io.to(partner.socketId).emit('partner-typing-preview', { text: '', name: me.name });
    } catch (e) { fail(e); }
  });

  socket.on('leave-session', leave);
  socket.on('disconnect', leave);
});

server.listen(PORT, () => console.log(`DuoBridge Translate running at http://localhost:${PORT}`));
