import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Auth } from './auth.js';
import { isAllowedUpload, Library } from './library.js';
import { Room } from './room.js';
import { parseYouTubeId, youTubeTitle } from './youtube.js';

const DATA = process.env.DATA_DIR ?? '/data';
const MOVIES = process.env.MOVIES_DIR ?? '/movies';
const PORT = Number(process.env.APP_PORT ?? 8080);
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const STATE_FILE = path.join(DATA, 'room.json');
const CHUNK_LIMIT = 16 * 1024 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // YouTube refuses to play embeds that hide which site they're on.
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Robots-Tag': 'noindex',
  'Content-Security-Policy': [
    "default-src 'self'", "script-src 'self' https://www.youtube.com https://s.ytimg.com",
    'frame-src https://www.youtube.com', "img-src 'self' data: https://i.ytimg.com",
    "connect-src 'self' ws: wss:", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
  ].join('; '),
};

const saved = await fs.readFile(STATE_FILE, 'utf8').then(JSON.parse).catch(() => ({}));
const auth = new Auth(DATA);
const room = new Room({ saved });
const sockets = new Map(); // client id -> socket
const library = new Library({
  moviesDir: MOVIES,
  dataDir: DATA,
  onChange: () => broadcast({ type: 'library', items: library.list() }),
});

/* ---------- HTTP ---------- */

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
  try {
    await route(req, res);
  } catch (e) {
    if (e.code === 'ERR_STREAM_PREMATURE_CLOSE' || e.code === 'ECONNRESET') return;
    console.error(`${req.method} ${req.url.split('?')[0]}:`, e.message);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong on the server.' });
    else res.destroy();
  }
});
server.requestTimeout = 0; // long uploads on slow connections

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const reading = req.method === 'GET' || req.method === 'HEAD';
  if (!reading && !sameOrigin(req)) return json(res, 403, { error: 'Wrong origin.' });

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const { password } = JSON.parse((await body(req, 4096)).toString() || '{}');
    const result = auth.check(password ?? '');
    if (result === 'slow-down') return json(res, 429, { error: 'Too many tries. Wait five minutes.' });
    if (result === 'wrong') return json(res, 401, { error: "That password isn't right." });
    res.setHeader('Set-Cookie', auth.cookie(req.headers['x-forwarded-proto'] === 'https'));
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/session') return json(res, 200, { signedIn: auth.signedIn(req) });
  if (reading && !/^\/(api|media)\//.test(url.pathname)) return sendStatic(res, url.pathname);

  if (!auth.signedIn(req)) return json(res, 401, { error: 'Sign in first.' });

  const media = /^\/media\/([0-9a-f]{16})\/(high|low)$/.exec(url.pathname);
  if (media && reading) {
    const file = library.items.get(media[1])?.[media[2]];
    return file ? sendVideo(req, res, file) : json(res, 404, { error: 'Not found.' });
  }
  const sub = /^\/media\/([0-9a-f]{16})\/sub\/(\d{1,2})$/.exec(url.pathname);
  if (sub && reading) {
    const text = await library.subtitle(sub[1], Number(sub[2]));
    if (text === null) return json(res, 404, { error: 'Not found.' });
    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
    return res.end(text);
  }
  const movie = /^\/api\/movies\/([0-9a-f]{16})$/.exec(url.pathname);
  if (movie && req.method === 'DELETE') {
    const removed = await library.remove(movie[1]);
    if (removed) {
      room.forget(movie[1]);
      sendState();
    }
    return json(res, removed ? 200 : 404, { ok: removed });
  }
  if (url.pathname === '/api/upload' && req.method === 'POST') return upload(req, res, url.searchParams);
  json(res, 404, { error: 'Not found.' });
}

// Uploads come in chunks so a dropped connection only costs one of them.
async function upload(req, res, q) {
  const name = path.basename(String(q.get('name')).replaceAll('\\', '/')).replace(/[\x00-\x1f]/g, '').replace(/^\.+/, '');
  const id = q.get('id') ?? '';
  const offset = Number(q.get('offset'));
  const total = Number(q.get('total'));
  if (!isAllowedUpload(name) || Buffer.byteLength(name) > 240) return json(res, 400, { error: "That file type isn't supported." });
  if (!/^[\w-]{8,64}$/.test(id) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || total <= 0) {
    return json(res, 400, { error: 'Bad upload.' });
  }
  const part = path.join(library.uploadsDir, `${id}.part`);
  const size = await fs.stat(part).then((s) => s.size, () => 0);
  if (offset !== size) return json(res, 409, { size });
  if (offset === 0) {
    const { bavail, bsize } = await fs.statfs(library.uploadsDir);
    if (bavail * bsize < total + 2e9) return json(res, 507, { error: "There isn't enough free disk space." });
  }
  const chunk = await body(req, Math.min(CHUNK_LIMIT, total - offset));
  await pipeline([chunk], createWriteStream(part, { flags: 'a' }));
  if (offset + chunk.length < total) return json(res, 200, { size: offset + chunk.length });

  const { name: stem, ext } = path.parse(name);
  let target = path.join(MOVIES, name);
  for (let n = 2; await fs.access(target).then(() => true, () => false); n++) target = path.join(MOVIES, `${stem} (${n})${ext}`);
  await fs.rename(part, target).catch(async (e) => {
    if (e.code !== 'EXDEV') throw e; // movies and data can be separate mounts
    await fs.copyFile(part, `${target}.part`);
    await fs.rename(`${target}.part`, target);
    await fs.rm(part);
  });
  json(res, 200, { size: total, done: true });
}

async function sendStatic(res, pathname) {
  let name = 'index.html';
  try {
    if (pathname !== '/') name = decodeURIComponent(pathname);
  } catch {
    return json(res, 400, { error: 'Bad address.' });
  }
  const file = path.join(PUBLIC, name);
  const type = TYPES[path.extname(file)];
  const data = file.startsWith(PUBLIC) && type ? await fs.readFile(file).catch(() => null) : null;
  if (!data) return json(res, 404, { error: 'Not found.' });
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(data);
}

async function sendVideo(req, res, file) {
  const { size } = await fs.stat(file);
  let start = 0;
  let end = size - 1;
  let code = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else {
      start = Math.max(0, size - Number(range[2]));
    }
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    code = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.writeHead(code, {
    'Content-Type': 'video/mp4', 'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-transform',
  });
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(file, { start, end }), res);
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function body(req, limit) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new Error('request body too large');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

function sameOrigin(req) {
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/* ---------- Live room ---------- */

const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/live' || !sameOrigin(req) || !auth.signedIn(req)) {
    return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
  }
  wss.handleUpgrade(req, socket, head, onSocket);
});

function onSocket(ws) {
  let me = null;
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {});
  ws.on('message', async (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m?.type === 'ping') return send(ws, { type: 'pong', t: m.t, now: Date.now() });
    if (m?.type === 'hello' && !me) {
      if (!/^[\w-]{8,64}$/.test(m.id ?? '')) return;
      me = { id: m.id, name: String(m.name ?? '').trim().slice(0, 24) || 'Someone' };
      const old = sockets.get(me.id);
      sockets.set(me.id, ws);
      old?.close(4000, 'replaced');
      room.join(me.id, me.name);
      send(ws, { type: 'welcome', chat: room.chat, items: library.list() });
      if (!old) broadcast({ type: 'notice', text: `${me.name} sat down` }, ws);
      return sendState();
    }
    if (me && sockets.get(me.id) === ws) await handle(ws, me, m);
  });
  ws.on('close', () => {
    if (!me || sockets.get(me.id) !== ws) return;
    sockets.delete(me.id);
    room.leave(me.id);
    broadcast({ type: 'notice', text: `${me.name} left` });
    sendState();
  });
}

async function handle(ws, me, m) {
  switch (m.type) {
    case 'play': room.play(m.position); break;
    case 'pause': room.pause(m.position); break;
    case 'seek': room.seek(m.position); break;
    case 'next': room.next(); break;
    case 'rate':
      if (room.setRate(m.rate)) broadcast({ type: 'notice', text: `${me.name} set the speed to ${room.rate}×` }, ws);
      break;
    case 'ended': room.ended(m.key); break;
    case 'dequeue': room.dequeue(m.key); break;
    case 'playQueued': room.playQueued(m.key); break;
    case 'stopWaiting': room.stopWaiting(); break;
    case 'status':
      if (!room.status(me.id, m)) return;
      break;
    case 'add': {
      const item = await resolve(m);
      if (!item) return send(ws, { type: 'notice', text: "That isn't a YouTube link I recognise." });
      if (m.now) room.load(item);
      else room.enqueue(item);
      broadcast({ type: 'notice', text: `${me.name} ${m.now ? 'put on' : 'added'} ${item.title}` }, ws);
      break;
    }
    case 'chat': {
      const text = String(m.text ?? '').trim().slice(0, 1000);
      if (text) broadcast({ type: 'chat', message: room.say(me.name, text), from: me.id });
      return;
    }
    case 'react':
      if (typeof m.emoji === 'string' && m.emoji.length <= 8) broadcast({ type: 'react', emoji: m.emoji });
      return;
    default: return;
  }
  sendState();
}

async function resolve(m) {
  if (m.kind === 'movie') {
    const movie = library.items.get(m.id);
    return movie?.status === 'ready' ? room.makeItem({ kind: 'movie', id: movie.id, title: movie.title }) : null;
  }
  const id = parseYouTubeId(m.link);
  return id && room.makeItem({ kind: 'youtube', id, title: await youTubeTitle(id) });
}

function send(ws, data) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
}

function broadcast(data, except) {
  for (const ws of sockets.values()) if (ws !== except) send(ws, data);
}

function sendState() {
  broadcast({ type: 'state', state: room.snapshot() });
}

setInterval(() => {
  if (room.tick()) sendState();
}, 1000);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) {
      ws.terminate();
      continue;
    }
    ws.alive = false;
    ws.ping();
  }
}, 10_000);

/* ---------- Saving ---------- */

let lastSaved = '';
async function save() {
  const text = JSON.stringify(room.save());
  if (text === lastSaved) return;
  await fs.writeFile(`${STATE_FILE}.tmp`, text);
  await fs.rename(`${STATE_FILE}.tmp`, STATE_FILE);
  lastSaved = text;
}
setInterval(() => save().catch((e) => console.error('save failed:', e.message)), 5000);
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => save().catch(() => {}).finally(() => process.exit(0)));
}

await library.start();
server.listen(PORT, () => console.log(`Two Seats is ready on port ${PORT}. The room password is in data/password.txt`));
