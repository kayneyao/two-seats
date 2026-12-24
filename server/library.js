// Watches the movies folder and makes sure every file has a version that
// Safari and Chrome can both play.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const VIDEO = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.avi', '.webm', '.ts', '.m2ts', '.wmv', '.flv', '.mpg', '.mpeg']);
const SUBS = new Set(['.srt', '.vtt']);
const TEXT_SUBS = new Set(['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
const SPARE_BYTES = 2e9;

export const isAllowedUpload = (name) => {
  const ext = path.extname(name).toLowerCase();
  return VIDEO.has(ext) || SUBS.has(ext);
};

export function prettyTitle(file) {
  const base = path.basename(file, path.extname(file));
  const spaced = base.replace(/[._]+/g, ' ');
  const cut = spaced.replace(/[\s([]+(2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|brrip|bdrip|web-?dl|webrip|hdtv|dvdrip|x26[45]|h ?26[45]|hevc)\b.*$/i, '');
  return (cut.trim() || base).slice(0, 200);
}

export function srtToVtt(text) {
  const body = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .replace(/\{\\[^}]*\}/g, '');
  return `WEBVTT\n\n${body.trim()}\n`;
}

export function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    const chinese = new TextDecoder('gb18030').decode(buf);
    const han = (chinese.match(/\p{Script=Han}/gu) ?? []).length;
    return han > chinese.length * 0.1 ? chinese : new TextDecoder('windows-1252').decode(buf);
  }
}

// What has to happen to a file before a browser can play it.
export function planConversion(probe, ext) {
  const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) return null;
  const audio = probe.streams.find((s) => s.codec_type === 'audio');
  const bitrate = Number(probe.format?.bit_rate) || Infinity;
  const copyVideo =
    video.codec_name === 'h264' &&
    ['yuv420p', 'yuvj420p'].includes(video.pix_fmt) &&
    video.width <= 1920 &&
    bitrate <= 8_000_000;
  const copyAudio = !audio || (audio.codec_name === 'aac' && audio.channels <= 2);
  return {
    video,
    audio,
    copyVideo,
    copyAudio,
    direct: copyVideo && copyAudio && ['.mp4', '.m4v'].includes(ext),
    hdr: ['smpte2084', 'arib-std-b67'].includes(video.color_transfer),
    subs: probe.streams.filter((s) => s.codec_type === 'subtitle' && TEXT_SUBS.has(s.codec_name)),
  };
}

export class Library {
  constructor({ moviesDir, dataDir, onChange }) {
    this.moviesDir = moviesDir;
    this.mediaDir = path.join(dataDir, 'media');
    this.uploadsDir = path.join(dataDir, 'uploads');
    this.onChange = onChange;
    this.items = new Map();
    this.sizes = new Map();
    this.jobs = [];
    this.current = null;
  }

  async start() {
    await fs.mkdir(this.mediaDir, { recursive: true });
    await fs.mkdir(this.uploadsDir, { recursive: true });
    await this.scan();
    setInterval(() => this.scan().catch((e) => console.error('scan failed:', e.message)), 5000).unref();
  }

  list() {
    return [...this.items.values()]
      .map(({ id, title, status, progress, error, duration, low, subtitles, size }) => ({
        id, title, status, progress, error, duration, size,
        low: Boolean(low),
        subtitles: subtitles.map(({ label }) => label),
      }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  async scan() {
    const found = new Set();
    const files = (await fs.readdir(this.moviesDir, { recursive: true, withFileTypes: true }))
      .filter((d) => d.isFile() && !d.name.startsWith('.'))
      .map((d) => path.join(d.parentPath, d.name));
    let changed = false;

    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      if (!VIDEO.has(ext)) continue;
      const stat = await fs.stat(file).catch(() => null);
      if (!stat) continue;
      const rel = path.relative(this.moviesDir, file);
      const id = createHash('sha256').update(`${rel}|${stat.size}`).digest('hex').slice(0, 16);
      found.add(id);
      if (this.items.has(id)) {
        const item = this.items.get(id);
        const side = sidecars(file, files);
        if (side.map((s) => s.file).join() !== item.subtitles.filter((s) => s.side).map((s) => s.file).join()) {
          item.subtitles = [...item.subtitles.filter((s) => !s.side), ...side];
          changed = true;
        }
        continue;
      }
      // Skip files that are still being copied in.
      if (this.sizes.get(rel) !== stat.size) {
        this.sizes.set(rel, stat.size);
        if (Date.now() - stat.mtimeMs < 10_000) continue;
      }
      const item = {
        id, file, size: stat.size, title: prettyTitle(file), status: 'queued', progress: 0,
        dir: path.join(this.mediaDir, id), subtitles: sidecars(file, files), high: null, low: null,
      };
      this.items.set(id, item);
      changed = true;
      if (!(await this.restore(item))) this.jobs.push(item);
    }

    for (const [id, item] of this.items) {
      if (found.has(id)) continue;
      this.drop(item);
      changed = true;
    }
    if (changed) this.onChange();
    this.work();
  }

  // Reuse earlier conversions after a restart.
  async restore(item) {
    try {
      const meta = JSON.parse(await fs.readFile(path.join(item.dir, 'meta.json'), 'utf8'));
      item.high = meta.direct ? item.file : path.join(item.dir, 'high.mp4');
      await fs.access(item.high);
      item.duration = meta.duration;
      item.subtitles = [...meta.subtitles.map((s) => ({ ...s, file: path.join(item.dir, s.name) })), ...item.subtitles];
      item.status = 'ready';
      const low = path.join(item.dir, 'low.mp4');
      item.low = await fs.access(low).then(() => low, () => null);
      return Boolean(item.low);
    } catch {
      return false;
    }
  }

  async work() {
    if (this.current || !this.jobs.length) return;
    // A movie nobody can watch yet beats a smaller copy of one they can.
    const i = Math.max(0, this.jobs.findIndex((j) => j.status !== 'ready'));
    const item = this.jobs.splice(i, 1)[0];
    this.current = item;
    try {
      if (item.status !== 'ready') {
        await this.prepare(item);
        if (!item.gone) this.jobs.push(item); // come back for the small copy
      } else {
        await this.makeLow(item);
      }
    } catch (e) {
      if (!item.gone) {
        console.error(`could not process "${item.title}":`, e.message);
        if (item.status !== 'ready') {
          item.status = 'error';
          item.error = e.friendly ?? "This file couldn't be converted.";
        }
      }
    }
    if (item.gone) await fs.rm(item.dir, { recursive: true, force: true });
    this.current = null;
    this.onChange();
    this.work();
  }

  async prepare(item) {
    item.status = 'converting';
    this.onChange();
    await fs.mkdir(item.dir, { recursive: true });
    const probe = await ffprobe(item.file);
    const plan = planConversion(probe, path.extname(item.file).toLowerCase());
    if (!plan) throw friendly('No video found in this file.');
    item.duration = Number(probe.format.duration) || 0;

    const subs = [];
    for (const [n, s] of plan.subs.entries()) {
      const name = `sub-${n}.vtt`;
      const label = s.tags?.title || s.tags?.language || `Subtitles ${n + 1}`;
      try {
        await this.ffmpeg(item, ['-i', item.file, '-map', `0:${s.index}`, '-f', 'webvtt', path.join(item.dir, name)]);
        subs.push({ name, label });
      } catch (e) {
        if (item.gone) throw e;
      }
    }

    if (plan.direct) {
      item.high = item.file;
    } else {
      await this.requireSpace(item.size);
      const out = path.join(item.dir, 'high.mp4');
      const v = plan.copyVideo
        ? ['-c:v', 'copy']
        : [...x264('6M', 21), '-vf', filters(plan.hdr, 1920, 1080)];
      const a = plan.copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '192k'];
      await this.encode(item, plan, [...v, ...a], out);
      item.high = out;
    }
    const meta = { direct: plan.direct, hdr: plan.hdr, duration: item.duration, subtitles: subs };
    await fs.writeFile(path.join(item.dir, 'meta.json'), JSON.stringify(meta));
    item.subtitles = [...subs.map((s) => ({ ...s, file: path.join(item.dir, s.name) })), ...item.subtitles];
    item.status = 'ready';
    this.onChange();
  }

  async makeLow(item) {
    await this.requireSpace((item.duration * 2_000_000) / 8);
    const probe = await ffprobe(item.high);
    const plan = planConversion(probe, '.mp4');
    const out = path.join(item.dir, 'low.mp4');
    await this.encode(item, plan, [
      ...x264('1500k', 25), '-vf', filters(plan.hdr, 1280, 720), '-c:a', 'aac', '-ac', '2', '-b:a', '96k',
    ], out);
    item.low = out;
  }

  async encode(item, plan, codec, out) {
    const tmp = `${out}.part`;
    const maps = ['-map', `0:${plan.video.index}`, ...(plan.audio ? ['-map', `0:${plan.audio.index}`] : [])];
    await this.ffmpeg(item, [
      '-i', item.status === 'ready' ? item.high : item.file, ...maps, '-sn', '-dn', '-map_metadata', '-1',
      '-map_chapters', '-1', ...codec, '-movflags', '+faststart', '-f', 'mp4', tmp,
    ]);
    await fs.rename(tmp, out);
  }

  ffmpeg(item, args) {
    return new Promise((resolve, reject) => {
      const p = spawn('nice', ['-n', '10', 'ffmpeg', '-hide_banner', '-nostdin', '-y', '-v', 'error', '-progress', 'pipe:1', ...args]);
      item.process = p;
      let err = '';
      let last = 0;
      p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
      p.stdout.on('data', (d) => {
        const us = Number(/out_time_us=(\d+)/.exec(d)?.[1]);
        if (!us || !item.duration || Date.now() - last < 1000) return;
        last = Date.now();
        item.progress = Math.min(0.99, us / 1e6 / item.duration);
        if (item.status === 'converting') this.onChange();
      });
      p.on('error', reject);
      p.on('close', (code) => {
        item.process = null;
        if (item.gone) reject(new Error('removed'));
        else if (code) reject(new Error(err.trim() || `ffmpeg exited with ${code}`));
        else resolve();
      });
    });
  }

  async requireSpace(bytes) {
    const { bavail, bsize } = await fs.statfs(this.mediaDir);
    if (bavail * bsize < bytes + SPARE_BYTES) throw friendly('Not enough free disk space to convert this.');
  }

  drop(item) {
    item.gone = true;
    item.process?.kill('SIGKILL');
    this.items.delete(item.id);
    this.jobs = this.jobs.filter((j) => j !== item);
    if (this.current !== item) fs.rm(item.dir, { recursive: true, force: true }).catch(() => {});
  }

  async remove(id) {
    const item = this.items.get(id);
    if (!item) return false;
    await fs.rm(item.file, { force: true });
    for (const s of item.subtitles) if (s.side) await fs.rm(s.file, { force: true });
    this.drop(item);
    this.onChange();
    return true;
  }

  async subtitle(id, n) {
    const sub = this.items.get(id)?.subtitles[n];
    if (!sub) return null;
    const text = decodeText(await fs.readFile(sub.file));
    return sub.file.toLowerCase().endsWith('.srt') ? srtToVtt(text) : text.replace(/^\uFEFF/, '');
  }
}

function sidecars(file, all) {
  const stem = file.slice(0, -path.extname(file).length);
  return all
    .filter((f) => SUBS.has(path.extname(f).toLowerCase()))
    .filter((f) => {
      const s = f.slice(0, -path.extname(f).length);
      return s === stem || s.startsWith(`${stem}.`);
    })
    .sort()
    .map((f) => ({
      side: true,
      file: f,
      label: f.slice(stem.length + 1, -path.extname(f).length) || 'Subtitles',
    }));
}

function x264(maxrate, crf) {
  return [
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-maxrate', maxrate, '-bufsize', maxrate.replace(/\d+/, (n) => n * 2),
    '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-force_key_frames', 'expr:gte(t,n_forced*2)',
  ];
}

function filters(hdr, w, h) {
  const scale = `scale=w='min(${w},iw)':h='min(${h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const tone = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';
  return [scale, hdr && tone, 'format=yuv420p'].filter(Boolean).join(',');
}

function ffprobe(file) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code) return reject(friendly("This doesn't look like a playable video."));
      resolve(JSON.parse(out));
    });
  });
}

function friendly(message) {
  return Object.assign(new Error(message), { friendly: message });
}
