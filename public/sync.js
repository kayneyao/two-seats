// Keeps this device's player matched to the room.
const TICK = 250;
const STALL_MS = 1200;

export class Sync {
  constructor({ players, send, clock, me, onBlocked, onError }) {
    Object.assign(this, { players, send, clock, me, onBlocked, onError });
    this.room = null;
    this.player = null;
    this.key = null;
    this.quality = 'high';
    this.blocked = false;
    this.resetProgress();
    setInterval(() => this.tick(), TICK);
  }

  resetProgress() {
    this.lastTime = null;
    this.movedAt = Date.now();
    this.moving = 0;
    this.reported = 0;
    this.pausedTicks = 0;
  }

  handlers(kind) {
    const live = (fn) => (...args) => this.room?.media?.kind === kind && this.player && fn(...args);
    return {
      userPlay: live(() => {
        this.askedToPlayAt = Date.now();
        this.send({ type: 'play', position: this.player.time });
      }),
      userPause: live(() => this.send({ type: 'pause', position: this.player.time })),
      userSeek: live((t) => this.send({ type: 'seek', position: t })),
      ended: live(() => this.send({ type: 'ended', key: this.key })),
      blocked: live((b) => {
        this.blocked = b;
        this.onBlocked(b, kind);
      }),
      error: live((text) => this.onError(text)),
    };
  }

  update(room) {
    const previous = this.room;
    this.room = room;
    if ((room.media?.key ?? null) !== this.key) return this.switchTo(room.media);
    if (previous && previous.epoch !== room.epoch) {
      this.askedToPlayAt = 0;
      this.settled = false;
    }
    if (previous && (previous.epoch !== room.epoch || previous.waiting.join() !== room.waiting.join())) this.resetProgress();
    this.tick();
  }

  switchTo(media, start = this.target()) {
    const player = media ? this.players[media.kind] : null;
    if (this.player && this.player !== player) this.player.unload();
    this.player = player;
    this.key = media?.key ?? null;
    this.blocked = false;
    this.hasMoved = false;
    this.settled = false;
    this.seen = null;
    this.onBlocked(false);
    this.resetProgress();
    this.seekedAt = 0;
    if (media) player.load(media, start, this.quality);
  }

  setQuality(q) {
    this.quality = q;
    if (this.room?.media?.kind === 'movie') this.switchTo(this.room.media);
  }

  get running() {
    return Boolean(this.room?.playing) && !this.room.waiting.length;
  }

  // Where the room is right now.
  target() {
    if (!this.room) return 0;
    const { position, at } = this.room;
    return this.running ? position + (Math.max(0, this.clock.now() - at) / 1000) * (this.room.rate ?? 1) : position;
  }

  seek(t) {
    this.seekedAt = Date.now();
    this.seekedTo = t;
    this.player.seek(t);
  }

  // Did the person drag YouTube's own progress bar? Its player doesn't say so,
  // so look for a jump in time that nobody here asked for.
  draggedTo(time, now, drift, run) {
    const seen = this.seen;
    this.seen = { time, now };
    const ours = now - (this.seekedAt ?? 0) < 3000 || Math.abs(time - (this.seekedTo ?? -9)) < 1;
    if (!seen || !this.hasMoved || this.room.media.kind !== 'youtube') return false;
    if (!run) {
      if (Math.abs(drift) < 0.5) this.settled = true;
      return this.settled && !ours && !this.room.waiting.length && Math.abs(drift) > 1;
    }
    const expected = this.player.paused ? 0 : ((now - seen.now) / 1000) * (this.room.rate ?? 1);
    return !ours && Math.abs(time - seen.time - expected) > 2 && Math.abs(drift) > 2;
  }

  tick() {
    const { room, player } = this;
    if (!room?.media || !player) return;
    const now = Date.now();
    const held = room.waiting.includes(this.me);
    // While the room waits for us, keep playing: that's how we find out we're back.
    const run = room.playing && (held || !room.waiting.length);
    const sinceSeek = now - (this.seekedAt ?? 0);

    if (!player.ready) {
      if (run && !held && now - this.movedAt > STALL_MS) this.report(false);
      return;
    }
    const time = player.time;
    const drift = time - this.target();

    player.setRate(room.rate ?? 1);
    if (this.draggedTo(time, now, drift, run)) {
      this.settled = false;
      this.seekedAt = now; // leave the player alone until the room follows
      this.seekedTo = time;
      this.send({ type: 'seek', position: time });
      return;
    }

    if (!run) {
      // They just pressed play in the player: give the room a moment to agree.
      if (!player.paused && now - (this.askedToPlayAt ?? 0) < 1500) return;
      if (!player.paused) player.pause();
      player.want = 'pause'; // the person may have paused it themselves
      const slack = room.waiting.length ? 1 : 0.3;
      if (Math.abs(drift) > slack && sinceSeek > 1500) this.seek(this.target());
      this.resetProgress();
      return;
    }

    if (player.paused) {
      // Line up exactly before starting, while a jump can't be noticed.
      if (this.running && this.pausedTicks === 0 && room.media.kind === 'movie' && Math.abs(drift) > 0.15) this.seek(this.target() + 0.05);
      this.pausedTicks++;
      const asked = player.want === 'play' ? 8 : 0; // ask again every two seconds at most
      if (!this.blocked && (this.pausedTicks === 1 && !asked || asked && this.pausedTicks % asked === 0)) player.play();
    } else {
      this.pausedTicks = 0;
      player.want = 'play';
    }

    const step = this.lastTime === null ? 0 : time - this.lastTime;
    this.lastTime = time;
    if (step > 0.01 && step < 3) {
      this.moving++;
      if (this.moving >= 2) this.hasMoved = true;
      this.movedAt = now;
    } else {
      this.moving = 0;
    }

    if (held) {
      if (Math.abs(drift) > 3 && sinceSeek > 4000) this.seek(this.target());
      else if (this.moving >= 2) this.report(true);
      return;
    }
    const nearEnd = player.duration > 0 && time > player.duration - 1;
    if (now - this.movedAt > STALL_MS && !nearEnd) return this.report(false);
    if (!this.moving) return;
    const picked = player.pickedRate;
    if (picked && picked !== room.rate) this.send({ type: 'rate', rate: picked });
    if (Math.abs(drift) > player.seekBeyond) {
      if (sinceSeek > 3000) this.seek(this.target() + 0.2);
    } else {
      player.correct(drift);
    }
  }

  report(ready) {
    if (Date.now() - this.reported < 1000) return;
    this.reported = Date.now();
    this.send({ type: 'status', ready, position: this.player.ready ? this.player.time : null, epoch: this.room.epoch });
  }
}
