import { MoviePlayer, YouTubePlayer } from './players.js';
import { Sync } from './sync.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window */ } },
};
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');

const PEOPLE = ['Kayne', 'Renee']; // each has a colour in style.css
const me = newId();
const isTouch = matchMedia('(pointer: coarse)').matches;
let room = null;
let library = [];
let socket;
let myName = PEOPLE.find((p) => p === store.get('name')) ?? '';
let scrubbing = false;

/* ---------- Clock: line this device up with the server's time ---------- */

const clock = {
  offset: 0,
  samples: [],
  now() { return Date.now() + this.offset; },
  pong({ t, now }) {
    const rtt = Date.now() - t;
    this.samples = [...this.samples, { rtt, offset: now + rtt / 2 - Date.now() }].slice(-12);
    this.offset = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
  },
};
const ping = () => send({ type: 'ping', t: Date.now() });

/* ---------- Joining ---------- */

async function openLobby(message = '') {
  const { signedIn } = await fetch('/api/session').then((r) => r.json());
  $('app').hidden = true;
  $('lobby').hidden = false;
  $('password-row').hidden = signedIn;
  $('password').required = !signedIn;
  $('join-error').textContent = message;
  if (!isTouch && !signedIn) $('password').focus();
}

document.querySelectorAll('button[data-who]').forEach((b) => (b.onclick = () => joinAs(b.dataset.who)));
$('join').addEventListener('submit', (e) => {
  // Pressing Enter in the password box: only guess who it is if this device has been here before.
  e.preventDefault();
  if (myName) joinAs(myName);
  else $('join-error').textContent = 'Now pick your name.';
});

async function joinAs(name) {
  myName = name;
  $('join-error').textContent = '';
  $('movie').load(); // a tap is what lets iPhones start video later on
  if (!$('password-row').hidden) {
    const res = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value }),
    }).catch(() => null);
    if (!res?.ok) {
      $('join-error').textContent = res ? (await res.json()).error : "Can't reach the room. Is the laptop on?";
      return;
    }
  }
  store.set('name', myName);
  $('password').value = '';
  $('lobby').hidden = true;
  $('app').hidden = false;
  connect();
}

/* ---------- Connection ---------- */

let retry = 0;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
  socket = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    retry = 0;
    $('offline').hidden = true;
    clock.samples = [];
    send({ type: 'hello', id: me, name: myName });
    for (let i = 0; i < 6; i++) setTimeout(ping, i * 150);
  };
  ws.onmessage = ({ data }) => receive(JSON.parse(data));
  ws.onclose = async ({ code }) => {
    if (code === 4000 || ws !== socket) return;
    $('offline').hidden = false;
    if (!opened) {
      const session = await fetch('/api/session').then((r) => r.json()).catch(() => null);
      if (session && !session.signedIn) {
        $('offline').hidden = true;
        return openLobby('Please enter the room password again.');
      }
    }
    setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
}
setInterval(ping, 5000);

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function receive(m) {
  switch (m.type) {
    case 'pong': return clock.pong(m);
    case 'state': return showRoom(m.state);
    case 'library': return showLibrary(m.items);
    case 'notice': return toast(m.text);
    case 'react': return floatEmoji(m.emoji);
    case 'chat':
      addMessage(m.message);
      if (m.from !== me && (activeTab !== 'chat' || isWide())) {
        $('tab-chat').classList.toggle('unread', activeTab !== 'chat');
        toast(`${m.message.name}: ${m.message.text}`);
      }
      return;
    case 'welcome':
      $('messages').replaceChildren();
      m.chat.forEach(addMessage);
      if (!m.chat.length) $('messages').append(el('li', { className: 'none', textContent: 'Messages you send each other show up here.' }));
      return showLibrary(m.items);
  }
}

/* ---------- Player ---------- */

const players = {};
const sync = new Sync({
  players, send, clock, me,
  onBlocked: (blocked, kind) => {
    $('tap').hidden = !(blocked && kind === 'movie');
    if (blocked && kind === 'youtube') toast('Tap the video to start it on this device.');
  },
  onError: (text) => toast(text, 8000),
});
players.movie = new MoviePlayer($('movie'), sync.handlers('movie'));
players.youtube = new YouTubePlayer($('youtube'), sync.handlers('youtube'));
if (location.hash === '#debug') window.sync = sync;

$('tap').onclick = () => sync.player?.play();

function showRoom(next) {
  room = next;
  sync.update(room);
  const { media, playing, waiting, clients, queue } = room;
  $('empty').hidden = Boolean(media);
  $('now-title').textContent = media?.title ?? 'Two Seats';
  document.title = media ? `${media.title} · Two Seats` : 'Two Seats';
  for (const id of ['toggle', 'back', 'forward', 'seek']) $(id).disabled = !media;
  $('toggle').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('toggle-path').setAttribute('d', playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4l13 8-13 8z');
  $('next').hidden = !queue.length;

  // One seat each, even when someone has two devices open.
  $('seats').replaceChildren(...PEOPLE.map((name) => {
    const here = clients.filter((c) => c.name === name);
    const seat = el('li', { className: 'seat', title: here.length ? `${name} is here` : `${name} isn't here` }, el('i'), el('span', { textContent: name }));
    seat.dataset.who = name;
    seat.classList.toggle('empty-seat', !here.length);
    seat.classList.toggle('held', here.some((c) => waiting.includes(c.id)));
    return seat;
  }));

  const names = waiting.map((id) => (id === me ? 'you' : clients.find((c) => c.id === id)?.name)).filter(Boolean);
  clearTimeout(showRoom.timer);
  if (playing && names.length) {
    $('waiting-text').textContent = `Waiting for ${names.join(' and ')} to load`;
    showRoom.timer = setTimeout(() => ($('waiting').hidden = false), 900); // hide brief hiccups
  } else {
    $('waiting').hidden = true;
  }
  showQueue();
  showOptions();
  keepAwake();
}

let optionsKey = '';
function showOptions() {
  const media = room?.media;
  const movie = media?.kind === 'movie' ? library.find((m) => m.id === media.id) : null;
  const key = JSON.stringify([media?.key, movie?.subtitles, movie?.low, sync.quality]);
  if (key === optionsKey) return;
  optionsKey = key;
  $('quality').hidden = !movie?.low;
  $('quality').value = sync.quality;
  $('subs').hidden = !movie?.subtitles.length;
  const chosen = $('subs').value;
  $('subs').replaceChildren(el('option', { value: '', textContent: 'Subs off' }),
    ...(movie?.subtitles ?? []).map((label, i) => el('option', { value: label, textContent: label })));
  $('movie').replaceChildren(...(movie?.subtitles ?? []).map((label, i) =>
    el('track', { kind: 'subtitles', label, src: `/media/${movie.id}/sub/${i}` })));
  if (movie?.subtitles.includes(chosen)) $('subs').value = chosen;
  applySubtitles();
}
function applySubtitles() {
  [...$('movie').textTracks].forEach((t) => (t.mode = t.label === $('subs').value ? 'showing' : 'disabled'));
}
$('subs').onchange = applySubtitles;
$('quality').onchange = () => {
  sync.setQuality($('quality').value);
  store.set('quality', sync.quality);
  showOptions();
};

const position = () => Math.max(0, sync.target());
const toggle = () => room?.media && send({ type: room.playing ? 'pause' : 'play', position: room.playing ? sync.player?.time : position() });
const jump = (s) => {
  if (!room?.media) return;
  const end = sync.player?.duration || Infinity;
  send({ type: 'seek', position: Math.max(0, Math.min(end - 1, position() + s)) });
};
$('toggle').onclick = toggle;
$('back').onclick = () => jump(-10);
$('forward').onclick = () => jump(10);
$('next').onclick = () => send({ type: 'next' });
$('keep-going').onclick = () => send({ type: 'stopWaiting' });
$('seek').oninput = () => {
  scrubbing = true;
  showTime(Number($('seek').value));
};
$('seek').onchange = () => {
  scrubbing = false;
  send({ type: 'seek', position: Number($('seek').value) });
};

const clockText = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600);
  const mm = Math.floor(s / 60) % 60;
  return `${h ? `${h}:${String(mm).padStart(2, '0')}` : mm}:${String(s % 60).padStart(2, '0')}`;
};
function showTime(t) {
  const text = `${clockText(t)} / ${clockText(sync.player?.duration)}`;
  $('time').textContent = text;
  $('seek').setAttribute('aria-valuetext', text);
}
setInterval(() => {
  if (scrubbing) return;
  const duration = sync.player?.duration || 0;
  const t = duration ? Math.min(duration, position()) : position();
  $('seek').max = duration || 1;
  $('seek').value = room?.media ? t : 0;
  showTime(room?.media ? t : 0);
}, 250);

// iPhones and iPads only let the hardware buttons change volume.
const probe = document.createElement('video');
probe.volume = 0.5;
setTimeout(() => ($('volume-row').hidden = probe.volume !== 0.5));
$('volume').oninput = () => {
  const v = Number($('volume').value);
  Object.values(players).forEach((p) => p.setVolume(v));
  store.set('volume', v);
};
$('volume').value = store.get('volume') ?? 1;
Object.values(players).forEach((p) => p.setVolume(Number($('volume').value)));
if (store.get('quality') === 'low') sync.quality = 'low';

/* ---------- Full screen ---------- */

const isWide = () => Boolean(document.fullscreenElement) || $('app').classList.contains('wide');
$('full').onclick = () => {
  if (document.fullscreenElement) return document.exitFullscreen();
  if ($('app').classList.contains('wide')) return $('app').classList.remove('wide');
  if ($('theater').requestFullscreen) return $('theater').requestFullscreen().catch(() => $('app').classList.add('wide'));
  if (room?.media?.kind === 'movie' && $('movie').webkitEnterFullscreen) {
    try {
      return $('movie').webkitEnterFullscreen();
    } catch { /* not loaded yet */ }
  }
  $('app').classList.add('wide');
};
let idleTimer;
function wake() {
  $('theater').classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    // Mouse moves over YouTube never reach this page, so its controls stay put.
    if (isWide() && room?.playing && room.media?.kind === 'movie') $('theater').classList.add('idle');
  }, 3000);
}
for (const type of ['pointermove', 'pointerdown', 'keydown']) document.addEventListener(type, wake);
document.addEventListener('fullscreenchange', wake);

document.addEventListener('keydown', (e) => {
  if ($('app').hidden || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input, select, button, a')) return;
  const action = { ' ': toggle, k: toggle, ArrowLeft: () => jump(-10), ArrowRight: () => jump(10), f: () => $('full').click() }[e.key];
  if (!action) return;
  e.preventDefault();
  action();
});

let lock = null;
async function keepAwake() {
  if (!room?.playing || document.visibilityState !== 'visible') {
    lock?.release();
    lock = null;
  } else if (!lock || lock.released) {
    lock = await navigator.wakeLock?.request('screen').catch(() => null);
  }
}
document.addEventListener('visibilitychange', keepAwake);

/* ---------- Tabs, chat and reactions ---------- */

let activeTab;
function openTab(name) {
  activeTab = name;
  for (const t of ['chat', 'queue', 'movies']) {
    $(`panel-${t}`).hidden = t !== name;
    $(`tab-${t}`).setAttribute('aria-selected', String(t === name));
  }
  if (name === 'chat') {
    $('tab-chat').classList.remove('unread');
    $('messages').scrollTop = $('messages').scrollHeight;
  }
}
for (const t of ['chat', 'queue', 'movies']) $(`tab-${t}`).onclick = () => openTab(t);
document.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => {
  openTab(b.dataset.open);
  if (b.dataset.open === 'queue') $('yt-link').focus();
}));
openTab('chat');

function addMessage({ name, text }) {
  const list = $('messages');
  list.querySelector('.none')?.remove();
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const item = el('li', {}, el('b', { textContent: name }), text);
  item.dataset.who = name;
  list.append(item);
  if (atEnd) list.scrollTop = list.scrollHeight;
}
$('chat-form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chat-text').value.trim();
  if (!text) return;
  send({ type: 'chat', text });
  $('chat-text').value = '';
};
for (const emoji of ['😂', '😍', '😱', '😭', '👏', '❤️']) {
  $('emoji').append(el('button', { type: 'button', textContent: emoji, ariaLabel: `React with ${emoji}`, onclick: () => send({ type: 'react', emoji }) }));
}
function floatEmoji(emoji) {
  const b = el('b', { textContent: emoji });
  b.style.left = `${10 + Math.random() * 75}%`;
  $('reactions').append(b);
  setTimeout(() => b.remove(), 2800);
}
function toast(text, ms = 4500) {
  const p = el('p', { textContent: text });
  $('toasts').append(p);
  while ($('toasts').children.length > 3) $('toasts').firstChild.remove();
  setTimeout(() => p.remove(), ms);
}

// The iPhone keyboard covers the page instead of shrinking it.
const view = window.visualViewport;
view?.addEventListener('resize', () => {
  document.documentElement.style.setProperty('--vh', `${view.height}px`);
  scrollTo(0, 0);
});
for (const [type, on] of [['focusin', true], ['focusout', false]]) {
  $('panel-chat').addEventListener(type, (e) => {
    if (e.target === $('chat-text') && isTouch) $('app').classList.toggle('typing', on);
  });
}

/* ---------- Queue ---------- */

function showQueue() {
  const items = room.queue.map((item) => el('li', {},
    el('span', { className: 'name', textContent: item.title }, el('span', { className: 'meta', textContent: item.kind === 'movie' ? 'Movie' : 'YouTube' })),
    el('span', { className: 'actions' },
      el('button', { textContent: 'Play', onclick: () => send({ type: 'playQueued', key: item.key }) }),
      el('button', { textContent: 'Remove', onclick: () => send({ type: 'dequeue', key: item.key }) }))));
  $('queue').replaceChildren(...(items.length ? items : [el('li', { className: 'none', textContent: 'The queue is empty. Whatever you add plays next.' })]));
}
$('yt-form').onsubmit = (e) => {
  e.preventDefault();
  const link = $('yt-link').value.trim();
  if (!link) return;
  send({ type: 'add', kind: 'youtube', link, now: e.submitter?.value !== 'later' });
  $('yt-link').value = '';
};

/* ---------- Movies ---------- */

function showLibrary(items) {
  library = items;
  const describe = (m) => ({
    queued: 'Waiting to be prepared',
    converting: `Getting it ready to play, ${Math.round(m.progress * 100)}%`,
    error: m.error,
    ready: m.duration ? clockText(m.duration) : 'Ready',
  })[m.status];
  const rows = items.map((m) => {
    const ready = m.status === 'ready';
    const row = el('li', {},
      el('span', { className: 'name' }, m.title, el('span', { className: 'meta', textContent: describe(m) })),
      el('span', { className: 'actions' },
        ...(ready ? [
          el('button', { textContent: 'Play', onclick: () => send({ type: 'add', kind: 'movie', id: m.id, now: true }) }),
          el('button', { textContent: 'Queue', onclick: () => send({ type: 'add', kind: 'movie', id: m.id }) }),
        ] : []),
        el('button', { textContent: 'Delete', ariaLabel: `Delete ${m.title}`, onclick: () => removeMovie(m) })));
    if (m.status === 'converting') row.append(el('progress', { max: 1, value: m.progress }));
    return row;
  });
  $('movies').replaceChildren(...(rows.length ? rows : [el('li', { className: 'none', textContent: 'No movies yet. Add one above.' })]));
  if (room) showOptions();
}

async function removeMovie(m) {
  if (!confirm(`Delete "${m.title}" from the laptop for good? This removes the original file in the movies folder.`)) return;
  const res = await fetch(`/api/movies/${m.id}`, { method: 'DELETE' }).catch(() => null);
  if (!res?.ok) toast("That movie couldn't be deleted.");
}

const pending = [];
let uploading = false;
function addFiles(files) {
  for (const file of files) {
    const bar = el('progress', { max: file.size, value: 0 });
    const meta = el('span', { className: 'meta', textContent: 'Waiting to upload' });
    const job = { file, bar, meta, id: newId() };
    job.row = el('li', {}, el('span', { className: 'name' }, file.name, meta),
      el('span', { className: 'actions' }, el('button', { textContent: 'Cancel', onclick: () => {
        job.cancelled = true;
        job.row.remove();
      } })), bar);
    $('uploads').append(job.row);
    pending.push(job);
  }
  uploadNext();
}
async function uploadNext() {
  if (uploading) return;
  uploading = true;
  for (let job; (job = pending.shift());) {
    try {
      if (!job.cancelled) await uploadFile(job);
      job.row.remove();
    } catch (e) {
      job.meta.textContent = e.message;
      job.bar.remove();
      job.row.querySelector('button').textContent = 'Dismiss';
    }
  }
  uploading = false;
}
async function uploadFile(job) {
  const { file, bar, meta, id } = job;
  let offset = 0;
  let failures = 0;
  while (offset < file.size && !job.cancelled) {
    const q = new URLSearchParams({ name: file.name, id, offset, total: file.size });
    const res = await fetch(`/api/upload?${q}`, { method: 'POST', body: file.slice(offset, offset + 8 * 1024 * 1024) }).catch(() => null);
    if (!res || res.status >= 500 && res.status !== 507) {
      if (++failures > 8) throw new Error('The upload kept failing. Try again.');
      await new Promise((r) => setTimeout(r, 1000 * failures));
      continue;
    }
    const data = await res.json();
    if (!res.ok && res.status !== 409) throw new Error(data.error);
    failures = 0;
    offset = data.size;
    bar.value = offset;
    meta.textContent = `Uploading, ${Math.round((offset / file.size) * 100)}%`;
  }
}
$('files').onchange = () => {
  addFiles($('files').files);
  $('files').value = '';
};
for (const type of ['dragover', 'dragleave', 'drop']) {
  $('drop').addEventListener(type, (e) => {
    e.preventDefault();
    $('drop').classList.toggle('over', type === 'dragover');
    if (type === 'drop') addFiles(e.dataTransfer.files);
  });
}
addEventListener('beforeunload', (e) => uploading && e.preventDefault());

openLobby().catch(() => {
  $('lobby').hidden = false;
  $('join-error').textContent = "Can't reach the room. Is the laptop on?";
});
