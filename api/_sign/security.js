// Tokens, codes and sessions for the signing pages.
// Everything is derived from one secret, SIGN_SECRET (32+ random characters).
import { createHmac, createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export class SignError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function secret() {
  const value = process.env.SIGN_SECRET || '';
  if (value.length < 32) throw new SignError(503, 'The signing page is not set up yet.', 'not_configured');
  return value;
}

const mac = (purpose, text) =>
  createHmac('sha256', secret()).update(`${purpose}\n${text}`).digest('base64url');

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export const newId = () => randomBytes(12).toString('hex');
export const isId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// The private link. It can be checked without touching storage, so made-up
// links cost nothing. The email is part of it: a link only fits one person.
export const linkToken = (id, role, email) => mac('link', `${id}\n${role}\n${email.toLowerCase()}`);
export const linkKey = (id, role) => mac('link-key', `${id}\n${role}`).slice(0, 16);
export const linkFor = (base, id, role, email) =>
  `${base}/sign#${id}.${role === 'owner' ? 'a' : 'b'}.${linkKey(id, role)}.${linkToken(id, role, email)}`;

export function parseLink(link) {
  const [id, r, key, token, extra] = String(link || '').split('.');
  const role = r === 'a' ? 'owner' : r === 'b' ? 'other' : null;
  if (extra !== undefined || !isId(id) || !role || !token || !same(key, linkKey(id, role))) {
    throw new SignError(404, 'This link is not valid. Open the newest link from your email.', 'bad_link');
  }
  return { id, role, token };
}
export function checkLinkEmail({ id, role, token }, email) {
  if (!same(token, linkToken(id, role, email))) {
    throw new SignError(404, 'This link is not valid. Open the newest link from your email.', 'bad_link');
  }
}

// One-time codes: 6 digits, 10 minutes, 5 tries, one a minute, 10 a day.
export const CODE_MINUTES = 10;
export const CODE_TRIES = 5;
const CODE_WAIT_MS = 60 * 1000;
const CODES_PER_DAY = 10;
const DAY = 24 * 60 * 60 * 1000;

export function issueCode(scope, previous, now = Date.now()) {
  const sent = (previous?.sent || []).filter((t) => now - t < DAY);
  const last = sent[sent.length - 1];
  if (last && now - last < CODE_WAIT_MS) {
    throw new SignError(429, 'A code was just sent. Wait a minute before asking for another.', 'code_wait');
  }
  if (sent.length >= CODES_PER_DAY) {
    throw new SignError(429, 'Too many codes were requested today. Try again tomorrow.', 'code_limit');
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const salt = randomBytes(8).toString('hex');
  return {
    code,
    state: { salt, hash: mac('code', `${scope}\n${salt}\n${code}`), expires: now + CODE_MINUTES * 60_000, tries: 0, sent: [...sent, now] },
  };
}

// Returns the new state plus what happened. The caller saves the state either way.
export function tryCode(scope, state, code, now = Date.now()) {
  if (!state?.hash || now > state.expires) return { result: 'expired', state };
  if (state.tries >= CODE_TRIES) return { result: 'locked', state };
  if (same(state.hash, mac('code', `${scope}\n${state.salt}\n${String(code || '').trim()}`))) {
    return { result: 'ok', state: { sent: state.sent } };
  }
  const tries = state.tries + 1;
  return { result: tries >= CODE_TRIES ? 'locked' : 'wrong', left: CODE_TRIES - tries, state: { ...state, tries } };
}

export function throwForCode({ result, left }) {
  if (result === 'expired') throw new SignError(400, 'That code has expired. Ask for a new one.', 'code_expired');
  if (result === 'locked') throw new SignError(400, 'Too many wrong tries. Ask for a new code.', 'code_locked');
  if (result === 'wrong') {
    throw new SignError(400, `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`, 'code_wrong');
  }
}

// Signed, self-expiring sessions. Nothing is stored for them.
export function makeSession(subject, hours) {
  const body = Buffer.from(JSON.stringify({ s: subject, e: Date.now() + hours * 3_600_000 })).toString('base64url');
  return `${body}.${mac('session', body)}`;
}
// Who a session belongs to, or null if it was changed or has ended.
export function sessionSubject(value) {
  const [body, sig] = String(value || '').split('.');
  if (!body || !sig || !same(sig, mac('session', body))) return null;
  try {
    const { s, e } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return Date.now() < e ? s : null;
  } catch {
    return null;
  }
}
export const readSession = (value, subject) => sessionSubject(value) === subject;

// The file name for one person's list of contracts, without their email in it.
export const guestKey = (email) => mac('guest', email.toLowerCase()).slice(0, 32);

export const isEmail = (v) => typeof v === 'string' && v.length <= 200 && /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(v);
export const maskEmail = (email) => {
  const [name, domain] = email.split('@');
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(2, Math.min(8, name.length - 2)))}@${domain}`;
};
