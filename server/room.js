// The room owns the one true playback position. Clients follow it and report
// when they stall, so the server can hold everyone until they catch up.

const HOLD_LIMIT_MS = { movie: 30_000, youtube: 90_000 }; // YouTube ads can be long
const EXEMPT_MS = 60_000;
const MAX_CHAT = 200;
const MAX_QUEUE = 100;

export class Room {
  constructor({ now = Date.now, saved = {} } = {}) {
    this.now = now;
    this.clients = new Map();
    this.waiting = new Map(); // client id -> when we started waiting
    this.exempt = new Map(); // client id -> until when they can't hold the room
    this.media = saved.media ?? null;
    this.position = saved.position ?? 0;
    this.playing = false;
    this.rate = 1;
    this.updatedAt = now();
    this.epoch = 1; // bumps on every deliberate change, so stale reports are ignored
    this.queue = saved.queue ?? [];
    this.chat = saved.chat ?? [];
    this.resume = saved.resume ?? {}; // movie id -> seconds
    this.nextKey = saved.nextKey ?? 1;
  }

  get running() {
    return this.playing && this.waiting.size === 0;
  }

  currentPosition() {
    return this.running ? this.position + ((this.now() - this.updatedAt) / 1000) * this.rate : this.position;
  }

  freeze() {
    this.position = this.currentPosition();
    this.updatedAt = this.now();
  }

  join(id, name) {
    this.clients.set(id, { id, name });
  }

  leave(id) {
    this.freeze();
    this.clients.delete(id);
    this.waiting.delete(id);
    this.updatedAt = this.now();
  }

  play(position) {
    if (!this.media) return;
    this.freeze();
    if (isTime(position)) this.position = position;
    this.playing = true;
    this.waiting.clear();
    this.epoch++;
  }

  pause(position) {
    if (!this.media) return;
    this.freeze();
    if (isTime(position) && Math.abs(position - this.position) < 2) this.position = position;
    this.playing = false;
    this.waiting.clear();
    this.epoch++;
  }

  seek(position) {
    if (!this.media || !isTime(position)) return;
    this.position = position;
    this.updatedAt = this.now();
    this.waiting.clear();
    this.epoch++;
  }

  // YouTube only takes speeds in quarter steps from outside its own menu.
  setRate(rate) {
    const next = Math.min(2, Math.max(0.25, Math.round(rate * 4) / 4));
    if (this.media?.kind !== 'youtube' || !Number.isFinite(next) || next === this.rate) return false;
    this.freeze();
    this.rate = next;
    return true;
  }

  makeItem({ kind, id, title }) {
    return { key: this.nextKey++, kind, id, title };
  }

  load(item) {
    this.rememberPosition();
    this.media = item;
    this.position = item.kind === 'movie' ? (this.resume[item.id] ?? 0) : 0;
    this.updatedAt = this.now();
    this.playing = true;
    this.rate = 1;
    this.exempt.clear();
    // Nobody starts until everybody has the video moving.
    this.waiting = new Map([...this.clients.keys()].map((id) => [id, this.now()]));
    this.epoch++;
  }

  enqueue(item) {
    if (!this.media) return this.load(item);
    if (this.queue.length < MAX_QUEUE) this.queue.push(item);
  }

  dequeue(key) {
    this.queue = this.queue.filter((i) => i.key !== key);
  }

  playQueued(key) {
    const item = this.queue.find((i) => i.key === key);
    if (!item) return;
    this.dequeue(key);
    this.load(item);
  }

  next() {
    const item = this.queue.shift();
    if (item) this.load(item);
  }

  ended(key) {
    if (this.media?.key !== key || !this.playing) return;
    if (this.media.kind === 'movie') delete this.resume[this.media.id];
    this.playing = false;
    this.position = 0;
    this.updatedAt = this.now();
    this.waiting.clear();
    this.epoch++;
    this.next();
  }

  // A movie was deleted from the library.
  forget(id) {
    this.queue = this.queue.filter((i) => !(i.kind === 'movie' && i.id === id));
    if (this.media?.kind === 'movie' && this.media.id === id) {
      this.media = null;
      this.playing = false;
      this.position = 0;
      this.waiting.clear();
      this.epoch++;
    }
    delete this.resume[id];
  }

  // Returns true when the change is worth broadcasting.
  status(id, { ready, position, epoch }) {
    if (epoch !== this.epoch || !this.playing || !this.clients.has(id)) return false;
    const near = isTime(position) && Math.abs(position - this.currentPosition()) < 5;
    if (!ready) {
      if (this.waiting.has(id) || (this.exempt.get(id) ?? 0) > this.now()) return false;
      if (this.waiting.size === 0) {
        this.freeze();
        // Hold where the stalled person is: the others already have that part.
        if (near) this.position = Math.min(position, this.position);
      }
      this.waiting.set(id, this.now());
      return true;
    }
    if (!this.waiting.delete(id)) return false;
    if (this.waiting.size === 0) {
      if (near) this.position = position;
      this.updatedAt = this.now();
    }
    return true;
  }

  stopWaiting(ids = [...this.waiting.keys()]) {
    let changed = false;
    for (const id of ids) {
      if (!this.waiting.delete(id)) continue;
      this.exempt.set(id, this.now() + EXEMPT_MS);
      changed = true;
    }
    if (changed && this.waiting.size === 0) this.updatedAt = this.now();
    return changed;
  }

  // Never let one broken connection hold the room forever.
  tick() {
    const limit = HOLD_LIMIT_MS[this.media?.kind] ?? 30_000;
    const late = [...this.waiting].filter(([, since]) => this.now() - since > limit);
    return this.stopWaiting(late.map(([id]) => id));
  }

  say(name, text) {
    const message = { name, text, at: this.now() };
    this.chat.push(message);
    if (this.chat.length > MAX_CHAT) this.chat.shift();
    return message;
  }

  rememberPosition() {
    if (this.media?.kind !== 'movie') return;
    const p = this.currentPosition();
    if (p > 30) this.resume[this.media.id] = Math.max(0, p - 3);
  }

  snapshot() {
    return {
      media: this.media,
      playing: this.playing,
      rate: this.rate,
      position: this.currentPosition(),
      at: this.now(),
      epoch: this.epoch,
      waiting: [...this.waiting.keys()],
      queue: this.queue,
      clients: [...this.clients.values()],
    };
  }

  save() {
    this.rememberPosition();
    return {
      media: this.media,
      position: this.currentPosition(),
      queue: this.queue,
      chat: this.chat,
      resume: this.resume,
      nextKey: this.nextKey,
    };
  }
}

function isTime(n) {
  return Number.isFinite(n) && n >= 0;
}
