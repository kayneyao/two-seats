import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_AGE_S = 60 * 60 * 24 * 60;
const WINDOW_MS = 5 * 60_000;
const MAX_FAILURES = 20;

export class Auth {
  constructor(dataDir) {
    const secret = readOrCreate(path.join(dataDir, 'secret'), () => randomBytes(32).toString('hex'));
    this.password = readOrCreate(path.join(dataDir, 'password.txt'), randomPassword);
    // Changing the password signs everybody out.
    this.key = `${secret}:${this.password}`;
    this.failures = [];
  }

  // 'ok', 'wrong' or 'slow-down'. The limit is shared, because behind a tunnel
  // the visitor's address can't be trusted.
  check(password) {
    const now = Date.now();
    this.failures = this.failures.filter((t) => now - t < WINDOW_MS);
    if (this.failures.length >= MAX_FAILURES) return 'slow-down';
    if (same(this.sign(`pw:${String(password).trim()}`), this.sign(`pw:${this.password}`))) return 'ok';
    this.failures.push(now);
    return 'wrong';
  }

  cookie(secure) {
    const expires = String(Date.now() + MAX_AGE_S * 1000);
    return `seat=${expires}.${this.sign(expires)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure ? '; Secure' : ''}`;
  }

  signedIn(req) {
    const [, expires, sig] = /(?:^|;\s*)seat=(\d+)\.([0-9a-f]+)/.exec(req.headers.cookie ?? '') ?? [];
    return Boolean(sig) && Number(expires) > Date.now() && same(sig, this.sign(expires));
  }

  sign(text) {
    return createHmac('sha256', this.key).update(text).digest('hex');
  }
}

function same(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function randomPassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
  const group = () => Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join('');
  return `${group()}-${group()}-${group()}`;
}

function readOrCreate(file, make) {
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    if (value) return value;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const value = make();
  fs.writeFileSync(file, `${value}\n`, { mode: 0o600 });
  return value;
}
