// Dotted Line: contract signing for dylansilver.org/sign and /sign/admin.
//
// Settings on Vercel:
//   SIGN_SECRET            32+ random characters. Changing it breaks every open link.
//   BLOB_READ_WRITE_TOKEN  (or Vercel's own sign-in) added with a PRIVATE Blob store
//   EMAIL_USER, EMAIL_PASSWORD  already used by the contact form
//   SIGN_ADMIN_EMAIL       optional, who may open the admin page
//
// Everything is a POST with {action, ...}. "upload" sends the PDF itself.
import {
  SignError, newId, isId, sha256, linkFor, parseLink, checkLinkEmail, issueCode, tryCode, throwForCode,
  makeSession, readSession, sessionSubject, guestKey, isEmail, maskEmail,
} from './_sign/security.js';
import {
  isLocal, readFileBytes, writeFileBytes, recordPath, readJson, changeJson, createRecord, listRecords, removeContract,
} from './_sign/store.js';
import { MAX_PDF_BYTES, inspectPdf, canPrint, checkSignaturePng, currentPdf, finishedPdf, shortDate } from './_sign/pdf.js';
import * as mail from './_sign/mail.js';

const LINK_DAYS = 14;
const ADMIN_PATH = 'admin/login.json';
const ADMIN_HOURS = 12;
const SIGNER_HOURS = 2;
const CONSENT = 'I agree to sign this contract electronically. My signature here counts the same as signing on paper.';
const adminEmail = () => process.env.SIGN_ADMIN_EMAIL || 'dylansilver.tx@gmail.com';

const file = (id, name) => `contracts/${id}/${name}`;
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const clientIp = (request) => (request.headers.get('x-forwarded-for') || '').split(',')[0].trim().slice(0, 64);
const expired = (record) => record.status === 'sent' && Date.now() > record.expiresAt;
const stateOf = (record) => (expired(record) ? 'expired' : record.status);

function siteUrl(request) {
  if (isLocal()) return new URL(request.url).origin;
  if (process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return 'https://www.dylansilver.org';
}

function reply(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function pdfReply(bytes, name) {
  return new Response(new Blob([bytes]).stream(), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

const pdfName = (record, suffix = '') =>
  `${record.title.normalize('NFKD').replace(/[^A-Za-z0-9 ._-]+/g, '').trim().slice(0, 80) || 'Contract'}${suffix}.pdf`;

// A small brake per server instance. The code limits are the real protection.
const hits = new Map();
function brake(ip, limit = 90) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const entry = hits.get(ip);
  if (!entry || now > entry.until) hits.set(ip, { count: 1, until: now + 60_000 });
  else if ((entry.count += 1) > limit) throw new SignError(429, 'Too many requests. Wait a minute and try again.', 'slow_down');
}

/* ---------- finishing ---------- */

async function signatureImages(record) {
  const images = {};
  for (const role of ['owner', 'other']) {
    const s = record.signers[role];
    if (s.signedAt) images[role] = await readFileBytes(s.signatureFile);
  }
  return images;
}

async function original(record) {
  const bytes = await readFileBytes(file(record.id, 'original.pdf'));
  if (!bytes || sha256(bytes) !== record.sha256) {
    throw new SignError(500, 'The stored contract does not match its fingerprint, so it was not opened.', 'changed_file');
  }
  return bytes;
}

async function signedCopy(record) {
  const path = file(record.id, 'signed.pdf');
  const ready = await readFileBytes(path);
  if (ready) return ready;
  const bytes = await finishedPdf(await original(record), record, await signatureImages(record));
  await writeFileBytes(path, bytes, 'application/pdf', true);
  return bytes;
}

async function deliver(id, roles) {
  const { data: record } = await readJson(recordPath(id));
  const bytes = await signedCopy(record);
  const sent = await Promise.all(roles.map((role) => mail.mailFinished(record, role, pdfName(record, ' - signed'), bytes)));
  await noteMail(id, roles, sent);
}

// Remembers which emails failed so the admin page can offer to send them again.
async function noteMail(id, roles, sent) {
  await changeJson(recordPath(id), (r) => {
    roles.forEach((role, i) => { r.signers[role].mailFailed = !sent[i]; });
  });
  return sent.every(Boolean);
}

/* ---------- the bell on the contracts page ---------- */

// One small file, so checking for news every minute is a single cheap read.
const NEWS_PATH = 'admin/news.json';

// Never throws: a missing notification must not get in the way of reading or signing.
async function addNews(record, type, extra = {}) {
  try {
    await changeJson(NEWS_PATH, (n) => {
      const item = { type, id: record.id, title: record.title, who: record.signers.other.name, at: Date.now(), ...extra };
      n.items = [item, ...n.items].slice(0, 50);
    }, { create: { seenAt: 0, items: [] } });
  } catch (error) {
    console.error('sign: news not saved:', error.message);
  }
}

async function readNews() {
  const found = await readJson(NEWS_PATH);
  if (found) return found.data;
  // First time only: start with the visits that are already on record.
  const items = (await listRecords()).flatMap((r) => (r.views || []).map((v, i) => (
    { type: 'viewed', id: r.id, title: r.title, who: r.signers.other.name, at: v.at, visit: i + 1 }
  ))).sort((a, b) => b.at - a.at).slice(0, 50);
  return (await changeJson(NEWS_PATH, () => {}, { create: { seenAt: 0, items } })).data;
}

/* ---------- admin ---------- */

const readCookie = (request, name) =>
  (request.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
const cookie = (name, value, seconds) =>
  `${name}=${value}; Path=/api/sign; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}`;
const ADMIN_COOKIE = 'sign_admin';
const GUEST_COOKIE = 'sign_guest';
const isAdmin = (request) => readSession(readCookie(request, ADMIN_COOKIE), `admin:${adminEmail()}`);

function adminView(record, request) {
  const signer = (role) => {
    const { name, email, signedAt, openedAt, mailFailed } = record.signers[role];
    return { name, email, signedAt, openedAt, mailFailed: Boolean(mailFailed) };
  };
  const { id, title, fileName, pages, fields, video, createdAt, sentAt, expiresAt, completedAt, canceledAt, declineReason } = record;
  return {
    id, title, fileName, pages, fields, createdAt, sentAt, expiresAt, completedAt, canceledAt, declineReason,
    video: video ? `https://www.loom.com/share/${video}` : '',
    status: stateOf(record),
    signers: { owner: signer('owner'), other: signer('other') },
    views: (record.views || []).map((v) => v.at),
    myLink: stateOf(record) === 'sent' && !record.signers.owner.signedAt
      ? linkFor(siteUrl(request), id, 'owner', record.signers.owner.email) : undefined,
  };
}

function checkFields(fields, pages) {
  if (!Array.isArray(fields) || fields.length > 60) throw new SignError(400, 'The signature spots did not come through.', 'bad_fields');
  return fields.map((f) => {
    const box = { signer: f.signer, type: f.type, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h };
    const ok = ['owner', 'other'].includes(box.signer) && ['signature', 'date'].includes(box.type)
      && Number.isInteger(box.page) && box.page >= 0 && box.page < pages
      && [box.x, box.y, box.w, box.h].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
      && box.w > 0.01 && box.h > 0.005 && box.x + box.w <= 1.001 && box.y + box.h <= 1.001;
    if (!ok) throw new SignError(400, 'One of the signature spots is off the page.', 'bad_fields');
    return box;
  });
}

// A walkthrough video is optional. Only the Loom ID is kept, so nothing else can end up on the signing page.
function loomId(value) {
  const text = clean(value, 300);
  if (!text) return '';
  const id = /^(?:https?:\/\/)?(?:www\.)?loom\.com\/(?:share|embed)\/(?:[\w-]*-)?([0-9a-f]{32})(?:[/?#].*)?$/i.exec(text)?.[1];
  if (!id) throw new SignError(400, 'That is not a Loom link. It should look like loom.com/share/ and then letters and numbers.', 'bad_video');
  return id.toLowerCase();
}

const mustBeDraft = (record) => {
  if (record.status !== 'draft') throw new SignError(409, 'This contract was already sent, so it cannot be changed.', 'not_draft');
};

const adminActions = {
  async list({ request }) {
    const records = await listRecords();
    // Contracts sent before the guest sign-in existed, or whose note failed to save.
    for (const r of records) if (r.sentAt && !r.onGuestList) await addToGuestLists(r).catch((error) => console.error('sign: guest list:', error.message));
    return reply({ email: adminEmail(), contracts: records.map((r) => adminView(r, request)) });
  },

  async news() {
    return reply(await readNews());
  },

  async 'news-seen'({ body }) {
    const { data } = await changeJson(NEWS_PATH, (n) => {
      const at = Number(body.at);
      if (at > n.seenAt && at <= Date.now()) n.seenAt = at;
    }, { create: { seenAt: 0, items: [] } });
    return reply(data);
  },

  async upload({ request, url }) {
    const size = Number(request.headers.get('content-length') || 0);
    if (size > MAX_PDF_BYTES) throw new SignError(413, 'That PDF is over 4 MB. Make it smaller and try again.', 'too_big');
    const bytes = Buffer.from(await request.arrayBuffer());
    const { pages } = await inspectPdf(bytes);
    const fileName = clean(url.searchParams.get('name'), 120) || 'Contract.pdf';
    const id = newId();
    const printable = (await canPrint(fileName)) ? fileName : 'Contract.pdf';
    const record = {
      v: 1, id, status: 'draft', title: printable.replace(/\.pdf$/i, ''), fileName: printable, pages,
      sha256: sha256(bytes), createdAt: Date.now(), fields: [], events: [],
      signers: { owner: { name: 'Dylan Silver', email: 'dylan@dylansilver.org' }, other: { name: '', email: '' } },
    };
    await writeFileBytes(file(id, 'original.pdf'), bytes, 'application/pdf');
    await createRecord(record);
    return reply({ contract: adminView(record, request) });
  },

  async save({ request, body }) {
    const title = clean(body.title, 120);
    const people = {};
    for (const role of ['owner', 'other']) {
      people[role] = { name: clean(body.signers?.[role]?.name, 80), email: clean(body.signers?.[role]?.email, 200) };
      if (!(await canPrint(people[role].name))) {
        throw new SignError(400, `Please write "${people[role].name}" with English letters, so it can be printed on the signing record.`, 'letters');
      }
    }
    if (!(await canPrint(title))) throw new SignError(400, 'Please write the contract name with English letters.', 'letters');
    const video = body.video === undefined ? undefined : loomId(body.video);
    const { data } = await changeJson(recordPath(body.id), (r) => {
      mustBeDraft(r);
      if (video !== undefined) r.video = video;
      r.title = title || r.title;
      r.signers.owner = people.owner;
      r.signers.other = people.other;
      r.fields = checkFields(body.fields, r.pages);
    });
    return reply({ contract: adminView(data, request) });
  },

  async send({ request, body }) {
    const now = Date.now();
    const { data } = await changeJson(recordPath(body.id), (r) => {
      mustBeDraft(r);
      const { owner, other } = r.signers;
      for (const s of [owner, other]) {
        if (!s.name) throw new SignError(400, 'Add both names first.', 'missing');
        if (!isEmail(s.email)) throw new SignError(400, `Check the email address for ${s.name}.`, 'missing');
      }
      if (owner.email.toLowerCase() === other.email.toLowerCase()) {
        throw new SignError(400, 'Each person needs their own email address.', 'same_email');
      }
      for (const role of ['owner', 'other']) {
        if (!r.fields.some((f) => f.signer === role && f.type === 'signature')) {
          throw new SignError(400, `Place a signature spot for ${r.signers[role].name}.`, 'missing');
        }
      }
      r.status = 'sent';
      r.sentAt = now;
      r.expiresAt = now + LINK_DAYS * 86_400_000;
      r.events.push({ type: 'sent', at: now });
    });
    await addToGuestLists(data).catch((error) => console.error('sign: guest list:', error.message));   // tried again when the contracts page opens
    return reply(await invite(data, ['other', 'owner'], request));
  },

  async resend({ request, body }) {
    const role = body.role === 'owner' ? 'owner' : 'other';
    const now = Date.now();
    const { data } = await changeJson(recordPath(body.id), (r) => {
      if (r.signers[role].resentAt && now - r.signers[role].resentAt < 60_000) {
        throw new SignError(429, 'That email was just sent. Wait a minute before sending it again.', 'code_wait');
      }
      if (!['sent', 'complete'].includes(r.status)) throw new SignError(409, 'This contract is not waiting for signatures.', 'not_open');
      if (r.status === 'sent' && r.signers[role].signedAt) throw new SignError(409, `${r.signers[role].name} already signed.`, 'already_signed');
      r.signers[role].resentAt = now;
      if (r.status === 'sent') r.expiresAt = now + LINK_DAYS * 86_400_000;
    });
    if (data.status === 'complete') {
      await deliver(data.id, [role]);
      const { data: after } = await readJson(recordPath(data.id));
      return reply({ contract: adminView(after, request), mailed: !after.signers[role].mailFailed });
    }
    return reply(await invite(data, [role], request));
  },

  async cancel({ request, body }) {
    const { data } = await changeJson(recordPath(body.id), (r) => {
      if (r.status !== 'sent') throw new SignError(409, 'Only a contract that is waiting for signatures can be canceled.', 'not_open');
      r.status = 'canceled';
      r.canceledAt = Date.now();
    });
    const mailed = await mail.mailCanceled(data);
    return reply({ contract: adminView(data, request), mailed });
  },

  async 'delete-draft'({ body }) {
    // Mark it first, so a draft that is being sent at this moment is never removed.
    await changeJson(recordPath(body.id), (r) => { mustBeDraft(r); r.status = 'deleted'; });
    await removeContract(body.id);
    return reply({ ok: true });
  },

  async file({ body }) {
    const found = await readJson(recordPath(body.id));
    if (!found) throw new SignError(404, 'That contract was not found.', 'not_found');
    const record = found.data;
    if (body.kind === 'signed') {
      if (record.status !== 'complete') throw new SignError(409, 'Not everyone has signed yet.', 'not_complete');
      return pdfReply(await signedCopy(record), pdfName(record, ' - signed'));
    }
    return pdfReply(await original(record), pdfName(record));
  },

  async logout() {
    return reply({ ok: true }, 200, { 'Set-Cookie': cookie(ADMIN_COOKIE, '', 0) });
  },
};

async function invite(record, roles, request) {
  const base = siteUrl(request);
  const sent = await Promise.all(roles.map((role) =>
    mail.mailInvite(record, role, linkFor(base, record.id, role, record.signers[role].email), shortDate(record.expiresAt))));
  // The contract is out by now, so a problem saving this note must not look like a failed send.
  await noteMail(record.id, roles, sent).catch((error) => console.error('sign: note not saved:', error.message));
  const { data } = await readJson(recordPath(record.id));
  return { contract: adminView(data, request), mailed: sent.every(Boolean) };
}

/* ---------- signing in to the admin page ---------- */

const openActions = {
  async 'admin-code'() {
    const { result } = await changeJson(ADMIN_PATH, (d) => {
      const { code, state } = issueCode('admin', d.code);
      d.code = state;
      return code;
    }, { create: {} });
    if (!(await mail.mailCode(adminEmail(), result, 'open your contracts'))) {
      throw new SignError(502, 'The code email could not be sent. Try again in a minute.', 'mail');
    }
    return reply({ to: maskEmail(adminEmail()) });
  },

  async 'admin-login'({ body }) {
    const { result } = await changeJson(ADMIN_PATH, (d) => {
      const outcome = tryCode('admin', d.code, body.code);
      if (outcome.state === d.code) throwForCode(outcome); // nothing changed, nothing to save
      d.code = outcome.state;
      return outcome;
    }, { create: {} });
    throwForCode(result);
    return reply({ ok: true }, 200, { 'Set-Cookie': cookie(ADMIN_COOKIE, makeSession(`admin:${adminEmail()}`, ADMIN_HOURS), ADMIN_HOURS * 3600) });
  },
};

/* ---------- the person signing ---------- */

async function openLink(body) {
  const link = parseLink(body.link);
  const found = await readJson(recordPath(link.id));
  if (!found || ['draft', 'deleted'].includes(found.data.status)) {
    throw new SignError(404, 'This link is not valid. Open the newest link from your email.', 'bad_link');
  }
  const record = found.data;
  const me = record.signers[link.role];
  checkLinkEmail(link, me.email);
  return { record, role: link.role, me, them: record.signers[link.role === 'owner' ? 'other' : 'owner'] };
}

function mustBeOpen(record) {
  const state = stateOf(record);
  const owner = record.signers.owner.name;
  if (state === 'canceled') throw new SignError(410, `${owner} canceled this contract. There is nothing you need to do.`, 'canceled');
  if (state === 'declined') throw new SignError(410, 'This contract was declined, so it is closed.', 'declined');
  if (state === 'expired') throw new SignError(410, `This link has expired. Ask ${owner} to send a new one.`, 'expired');
  if (state === 'complete' && Date.now() > record.expiresAt) {
    throw new SignError(410, 'This contract is signed and this link has expired. Your copy was emailed to you.', 'expired');
  }
}

const signerSubject = (record, role) => `signer:${record.id}:${role}:${record.signers[role].email.toLowerCase()}`;

function signerView({ record, role, me, them }) {
  return {
    title: record.title, pages: record.pages, status: stateOf(record), role, consent: CONSENT,
    me: { name: me.name, email: me.email, signedAt: me.signedAt },
    them: { name: them.name, signedAt: them.signedAt },
    fields: record.fields,
    video: record.video || '',
    mailed: !me.mailFailed,
  };
}

const signerActions = {
  async open({ body }) {
    const { record, role, me } = await openLink(body);
    mustBeOpen(record);
    return reply({ email: maskEmail(me.email), from: role === 'other' ? record.signers.owner.name : null });
  },

  async code({ body }) {
    const { record, role, me } = await openLink(body);
    mustBeOpen(record);
    const { result } = await changeJson(recordPath(record.id), (r) => {
      mustBeOpen(r);
      const { code, state } = issueCode(`${r.id}:${role}`, r.signers[role].code);
      r.signers[role].code = state;
      return code;
    });
    if (!(await mail.mailCode(me.email, result, 'open your contract'))) {
      throw new SignError(502, 'The code email could not be sent. Try again in a minute.', 'mail');
    }
    return reply({ email: maskEmail(me.email) });
  },

  async verify({ body }) {
    const { record, role } = await openLink(body);
    mustBeOpen(record);
    const { data, result } = await changeJson(recordPath(record.id), (r) => {
      const outcome = tryCode(`${r.id}:${role}`, r.signers[role].code, body.code);
      if (outcome.state === r.signers[role].code) throwForCode(outcome); // nothing changed, nothing to save
      r.signers[role].code = outcome.state;
      if (outcome.result === 'ok' && !r.signers[role].openedAt) {
        r.signers[role].openedAt = Date.now();
        r.events.push({ type: 'opened', who: role, at: Date.now() });
      }
      return outcome;
    });
    throwForCode(result);
    return reply({ session: makeSession(signerSubject(data, role), SIGNER_HOURS) });
  },
};

/* ---------- signing in with an email, to see every contract at once ---------- */

// One small file per person says which contracts are theirs. It is written when a
// contract is sent, so an unknown email costs one read and never a search.
const guestPath = (email) => `guests/${guestKey(email)}.json`;

async function addToGuestLists(record) {
  for (const role of ['owner', 'other']) {
    await changeJson(guestPath(record.signers[role].email), (g) => {
      if (!g.contracts.some((c) => c.id === record.id)) g.contracts.push({ id: record.id, role });
    }, { create: { contracts: [] } });
  }
  await changeJson(recordPath(record.id), (r) => { r.onGuestList = true; });
}

const other = (role) => (role === 'owner' ? 'other' : 'owner');

// The list is only a hint. The contract itself decides who may see it.
async function guestContract({ id, role }, email) {
  const record = (await readJson(recordPath(id)))?.data;
  if (!record?.sentAt || record.status === 'deleted' || record.signers[role].email.toLowerCase() !== email) return null;
  return { record, role, me: record.signers[role], them: record.signers[other(role)] };
}

function guestView({ record, role, me, them }) {
  return {
    id: record.id, title: record.title, status: stateOf(record), role, them: them.name, signedAt: me.signedAt,
    sentAt: record.sentAt, expiresAt: record.expiresAt, completedAt: record.completedAt, canceledAt: record.canceledAt,
  };
}

async function guestEmail(body) {
  const email = clean(body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new SignError(400, 'Check the email address.', 'bad_email');
  if (!(await readJson(guestPath(email)))) {
    throw new SignError(404, "There's no account with that email. Use the email address your contract was sent to.", 'no_account');
  }
  return email;
}

const guestActions = {
  async 'guest-code'({ request, body }) {
    brake(`guest ${clientIp(request)}`, 10); // slows down anyone trying a list of emails
    const email = await guestEmail(body);
    const { result } = await changeJson(guestPath(email), (g) => {
      const { code, state } = issueCode(`guest:${email}`, g.code);
      g.code = state;
      return code;
    });
    if (!(await mail.mailCode(email, result, 'see your contracts'))) {
      throw new SignError(502, 'The code email could not be sent. Try again in a minute.', 'mail');
    }
    return reply({ email });
  },

  async 'guest-login'({ body }) {
    const email = await guestEmail(body);
    const { result } = await changeJson(guestPath(email), (g) => {
      const outcome = tryCode(`guest:${email}`, g.code, body.code);
      if (outcome.state === g.code) throwForCode(outcome); // nothing changed, nothing to save
      g.code = outcome.state;
      return outcome;
    });
    throwForCode(result);
    return reply({ ok: true }, 200, { 'Set-Cookie': cookie(GUEST_COOKIE, makeSession(`guest:${email}`, SIGNER_HOURS), SIGNER_HOURS * 3600) });
  },

  async 'guest-logout'() {
    return reply({ ok: true }, 200, { 'Set-Cookie': cookie(GUEST_COOKIE, '', 0) });
  },
};

const guestInActions = {
  async 'guest-list'({ email, mine }) {
    const found = (await Promise.all(mine.map((c) => guestContract(c, email)))).filter(Boolean);
    const todo = (c) => c.status === 'sent' && !c.signedAt;
    return reply({ email, contracts: found.map(guestView).sort((a, b) => todo(b) - todo(a) || b.sentAt - a.sentAt) });
  },

  // The person just proved this is their email, so they do not need a second code.
  async 'guest-open'({ request, who }) {
    mustBeOpen(who.record);
    if (!who.me.openedAt) {
      await changeJson(recordPath(who.record.id), (r) => {
        if (r.signers[who.role].openedAt) return;
        r.signers[who.role].openedAt = Date.now();
        r.events.push({ type: 'opened', who: who.role, at: Date.now() });
      });
    }
    return reply({
      link: new URL(linkFor(siteUrl(request), who.record.id, who.role, who.me.email)).hash.slice(1),
      session: makeSession(signerSubject(who.record, who.role), SIGNER_HOURS),
    });
  },

  async 'guest-file'({ who }) {
    if (who.record.status !== 'complete') throw new SignError(409, 'Not everyone has signed yet.', 'not_complete');
    return pdfReply(await signedCopy(who.record), pdfName(who.record, ' - signed'));
  },
};

// Reloading, or coming back within half an hour, is still the same visit.
const VISIT_GAP = 30 * 60_000;

const signedInActions = {
  async load({ who }) {
    return reply(signerView(who));
  },

  // The page sends this once the contract is on screen. Only the other person's visits
  // are kept, and the owner gets one email per visit.
  async viewed({ request, who }) {
    if (who.role !== 'other') return reply({ ok: true });
    const now = Date.now();
    const { data, result: isNew } = await changeJson(recordPath(who.record.id), (r) => {
      r.views ||= [];
      const last = r.views.at(-1);
      if (last && now - last.until < VISIT_GAP) {
        last.until = now;
        return false;
      }
      r.views = [...r.views, { at: now, until: now }].slice(-200);
      r.viewCount = (r.viewCount || 0) + 1;
      return true;
    });
    if (isNew) await Promise.all([addNews(data, 'viewed', { visit: data.viewCount }), mail.mailViewed(data, `${siteUrl(request)}/sign/admin`)]);
    return reply({ ok: true });
  },

  // view: with the signatures so far. original: exactly as uploaded. signed: finished.
  async 'my-file'({ body, who }) {
    const { record } = who;
    if (record.status === 'complete') return pdfReply(await signedCopy(record), pdfName(record, ' - signed'));
    const bytes = await original(record);
    if (body.kind === 'original') return pdfReply(bytes, pdfName(record));
    return pdfReply(await currentPdf(bytes, record, await signatureImages(record)), pdfName(record));
  },

  async sign({ request, body, who }) {
    const { record, role } = who;
    if (body.consent !== true) throw new SignError(400, 'Tick the box to agree to sign electronically.', 'consent');
    const method = body.method === 'typed' ? 'typed' : body.method === 'drawn' ? 'drawn' : null;
    const typedName = clean(body.typedName, 80);
    if (!method || (method === 'typed' && !typedName)) throw new SignError(400, 'Add your signature first.', 'bad_signature');
    if (method === 'typed' && !(await canPrint(typedName))) {
      throw new SignError(400, 'Please type your name with English letters, or draw your signature instead.', 'letters');
    }
    const png = checkSignaturePng(body.signature);
    if (record.signers[role].signedAt) throw new SignError(409, 'You already signed this contract.', 'already_signed');
    await original(record);
    const signatureFile = file(record.id, `signature-${role}-${newId()}.png`);
    await writeFileBytes(signatureFile, png, 'image/png');
    const ip = clientIp(request);
    const { data } = await changeJson(recordPath(record.id), (r) => {
      mustBeOpen(r);
      const me = r.signers[role];
      if (me.signedAt) throw new SignError(409, 'You already signed this contract.', 'already_signed');
      const now = Date.now();
      Object.assign(me, { signedAt: now, method, typedName: method === 'typed' ? typedName : '', signatureFile, ip, consentText: CONSENT });
      delete me.code;
      r.events.push({ type: 'signed', who: role, at: now });
      if (r.signers.owner.signedAt && r.signers.other.signedAt) {
        r.status = 'complete';
        r.completedAt = now;
        r.events.push({ type: 'completed', at: now });
      }
    });
    if (role === 'other') await addNews(data, 'signed');
    // The signature is saved now. A problem with the emails must not look like a failed signature.
    try {
      if (data.status === 'complete') await deliver(data.id, ['owner', 'other']);
      else if (role === 'other') {
        await mail.mailYourTurn(data, linkFor(siteUrl(request), data.id, 'owner', data.signers.owner.email));
      }
    } catch (error) {
      console.error('sign: after signing:', error.message);
      if (data.status === 'complete') await noteMail(data.id, ['owner', 'other'], [false, false]).catch(() => {});
    }
    const { data: after } = await readJson(recordPath(data.id));
    return reply(signerView({ record: after, role, me: after.signers[role], them: after.signers[role === 'owner' ? 'other' : 'owner'] }));
  },

  async decline({ body, who }) {
    if (who.role !== 'other') throw new SignError(400, 'Cancel it from your contracts page instead.', 'owner');
    const { data } = await changeJson(recordPath(who.record.id), (r) => {
      mustBeOpen(r);
      if (r.signers.other.signedAt) throw new SignError(409, 'You already signed this contract.', 'already_signed');
      r.status = 'declined';
      r.declineReason = clean(body.reason, 500);
    });
    await Promise.all([addNews(data, 'declined'), mail.mailDeclined(data)]);
    return reply({ ok: true });
  },
};

/* ---------- entry ---------- */

const own = (actions, name) => (Object.hasOwn(actions, name) ? actions[name] : null);

export default {
  async fetch(request) {
    try {
      if (request.method !== 'POST') throw new SignError(405, 'Not allowed.', 'method');
      const url = new URL(request.url);
      const origin = request.headers.get('origin');
      const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || url.host;
      if (origin && new URL(origin).host !== host) throw new SignError(403, 'Not allowed.', 'origin');
      brake(clientIp(request));

      const uploading = url.searchParams.get('action') === 'upload';
      let body = {};
      if (!uploading) {
        if (!(request.headers.get('content-type') || '').startsWith('application/json')) throw new SignError(415, 'Not allowed.', 'type');
        const text = await request.text();
        if (text.length > 1_000_000) throw new SignError(413, 'That was too big.', 'too_big');
        try { body = JSON.parse(text); } catch { body = null; }
        if (!body || typeof body !== 'object') throw new SignError(400, 'That did not come through. Please try again.', 'bad_request');
      }
      const action = uploading ? 'upload' : String(body.action);

      const open = own(openActions, action) || own(signerActions, action) || own(guestActions, action);
      if (open) return await open({ request, body });

      const admin = own(adminActions, action);
      if (admin) {
        if (!isAdmin(request)) throw new SignError(401, 'Please sign in again.', 'signed_out');
        if (body.id !== undefined && !isId(body.id)) throw new SignError(404, 'That contract was not found.', 'not_found');
        return await admin({ request, url, body });
      }

      const guest = own(guestInActions, action);
      if (guest) {
        const [kind, email] = (sessionSubject(readCookie(request, GUEST_COOKIE)) || '').split(':');
        if (kind !== 'guest') throw new SignError(401, 'Please sign in again.', 'signed_out');
        const mine = (await readJson(guestPath(email)))?.data.contracts || [];
        if (action === 'guest-list') return await guest({ email, mine });
        const entry = mine.find((c) => c.id === body.id);
        const who = entry && await guestContract(entry, email);
        if (!who) throw new SignError(404, 'That contract was not found.', 'not_found');
        return await guest({ request, who });
      }

      const signedIn = own(signedInActions, action);
      if (signedIn) {
        const who = await openLink(body);
        if (!readSession(body.session, signerSubject(who.record, who.role))) {
          throw new SignError(401, 'Please enter a new code to continue.', 'signed_out');
        }
        mustBeOpen(who.record);
        return await signedIn({ request, body, who });
      }
      throw new SignError(400, 'Not allowed.', 'action');
    } catch (error) {
      if (error instanceof SignError) return reply({ error: error.message, code: error.code }, error.status);
      console.error('sign:', error);
      return reply({ error: 'Something went wrong on our side. Please try again.', code: 'server' }, 500);
    }
  },
};
