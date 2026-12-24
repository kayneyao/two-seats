// Two players with one interface. `want` records what we last asked for, so a
// pause we didn't ask for must have come from the person watching.

export class MoviePlayer {
  constructor(video, on) {
    this.video = video;
    this.on = on;
    this.want = 'pause';
    this.lastSeek = 0;
    video.addEventListener('pause', () => {
      if (this.want === 'play' && video.paused && !video.ended && this.ready) on.userPause();
    });
    video.addEventListener('play', () => {
      if (this.want === 'pause' && !video.paused) on.userPlay();
    });
    video.addEventListener('seeking', () => {
      // Only the iPhone's own full-screen player lets people seek directly.
      if (video.webkitDisplayingFullscreen && Math.abs(video.currentTime - this.lastSeek) > 1) on.userSeek(video.currentTime);
    });
    video.addEventListener('ended', () => on.ended());
    video.addEventListener('error', () => video.error && on.error("This movie couldn't be loaded."));
  }

  get ready() { return this.video.readyState >= 1; }
  get time() { return this.video.currentTime; }
  get duration() { return this.video.duration || 0; }
  get paused() { return this.video.paused; }

  load(media, start, quality) {
    this.want = 'pause';
    this.video.hidden = false;
    this.lastSeek = start;
    this.video.src = `/media/${media.id}/${quality}`;
    this.video.addEventListener('loadedmetadata', () => start > 0 && this.seek(start), { once: true });
    this.video.load();
  }

  play() {
    this.want = 'play';
    this.video.play().then(() => this.on.blocked(false), (e) => {
      if (e.name === 'NotAllowedError') this.on.blocked(true);
    });
  }

  pause() {
    this.want = 'pause';
    this.video.pause();
  }

  seek(t) {
    this.lastSeek = t;
    this.video.currentTime = t;
  }

  // Small speed changes are inaudible and avoid visible jumps.
  correct(drift) {
    const rate = Math.abs(drift) < 0.05 ? 1 : 1 - Math.max(-0.08, Math.min(0.08, drift * 0.4));
    if (Math.abs(this.video.playbackRate - rate) > 0.01) this.video.playbackRate = rate;
  }

  get seekBeyond() { return 1; }
  setRate() {} // movies always play at normal speed
  setVolume(v) { this.video.volume = v; }

  unload() {
    this.want = 'pause';
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.video.hidden = true;
  }
}

const YT = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
let api;
function youTubeApi() {
  api ??= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => {
      api = null;
      reject(new Error('blocked'));
    };
    document.head.append(s);
  });
  return api;
}

export class YouTubePlayer {
  constructor(box, on) {
    this.box = box;
    this.on = on;
    this.want = 'pause';
    this.asked = 0;
    this.volume = 1;
    this.rate = 1; // the room's speed
    this.sentRate = 1; // what we last told YouTube, corrections included
    this.sentRateAt = 0;
    this.fixing = 0;
  }

  get ready() { return Boolean(this.player) && this.loaded; }
  get state() { return this.player?.getPlayerState?.() ?? -1; }
  get time() { return this.player?.getCurrentTime?.() ?? 0; }
  get duration() { return this.player?.getDuration?.() ?? 0; }
  get paused() { return this.state !== YT.PLAYING && this.state !== YT.BUFFERING; }

  async load(media, start) {
    this.want = 'pause';
    this.loaded = false;
    this.box.hidden = false;
    const token = (this.token = {});
    const options = { videoId: media.id, startSeconds: start };
    if (this.player) {
      this.player.cueVideoById(options);
      this.loaded = true;
      return;
    }
    try {
      const { Player } = await youTubeApi();
      if (token !== this.token) return;
      const mount = document.createElement('div');
      this.box.replaceChildren(mount);
      const player = new Player(mount, {
        width: '100%', height: '100%', videoId: media.id,
        // YouTube's own controls are the only way to choose resolution.
        playerVars: { controls: 1, disablekb: 1, playsinline: 1, rel: 0, fs: 0, start: Math.floor(start), origin: location.origin },
        events: {
          onReady: () => {
            if (this.token !== token) return player.destroy();
            this.player = player;
            this.loaded = true;
            this.setVolume(this.volume);
          },
          onStateChange: ({ data }) => this.changed(data),
          onAutoplayBlocked: () => this.on.blocked(true),
          onError: ({ data }) => this.on.error([101, 150, 153].includes(data)
            ? "The owner doesn't allow this video to play outside YouTube."
            : "YouTube couldn't play this video."),
        },
      });
    } catch {
      this.on.error("YouTube couldn't be reached. Check your connection or ad blocker.");
    }
  }

  changed(state) {
    if (state === YT.ENDED) return this.on.ended();
    if (state === YT.PLAYING) this.on.blocked(false);
    // Our own commands take a moment to come back as events.
    if (Date.now() - this.asked < 1200) return;
    if (state === YT.PAUSED && this.want === 'play') this.on.userPause();
    // A click to resume shows up as buffering first.
    if ((state === YT.PLAYING || state === YT.BUFFERING) && this.want === 'pause') {
      this.want = 'play';
      this.on.userPlay();
    }
  }

  play() {
    this.want = 'play';
    this.asked = Date.now();
    this.player.playVideo();
  }

  pause() {
    // While buffering, YouTube takes a while to show that it's paused.
    if (this.want === 'pause' && Date.now() - this.asked < 2000) return;
    this.want = 'pause';
    this.asked = Date.now();
    this.player.pauseVideo();
  }

  seek(t) {
    this.asked = Date.now();
    this.player.seekTo(t, true);
  }

  sendRate(rate) {
    this.sentRate = rate;
    this.sentRateAt = Date.now();
    this.player.setPlaybackRate(rate);
  }

  setRate(rate) {
    if (rate === this.rate) return;
    this.rate = rate;
    this.fixing = 0;
    this.sendRate(rate);
  }

  // The speed picked in YouTube's menu, or null if it's still what we set.
  get pickedRate() {
    const actual = this.player?.getPlaybackRate?.() ?? this.sentRate;
    if (actual === this.sentRate || Date.now() - this.sentRateAt < 1200) return null;
    this.sentRate = actual;
    this.fixing = 0;
    return actual;
  }

  // YouTube only offers coarse speeds, so use them in short bursts.
  correct(drift) {
    if (this.fixing ? Math.abs(drift) < 0.08 || Math.sign(drift) !== this.fixing : Math.abs(drift) < 0.25) {
      this.fixing = 0;
      if (this.sentRate !== this.rate) this.sendRate(this.rate);
    } else if (!this.fixing) {
      this.fixing = Math.sign(drift);
      this.sendRate(Math.min(2, Math.max(0.25, this.rate - 0.25 * this.fixing)));
    }
  }

  // At the slowest and fastest speeds there's no room left to correct, so jump.
  get seekBeyond() { return this.rate >= 2 || this.rate <= 0.25 ? 0.7 : 2.5; }

  setVolume(v) {
    this.volume = v;
    this.player?.setVolume?.(v * 100);
  }

  unload() {
    this.token = null;
    this.want = 'pause';
    this.loaded = false;
    this.fixing = 0;
    this.player?.stopVideo?.();
    this.box.hidden = true;
  }
}
