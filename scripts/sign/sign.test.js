// npm run sign:test. Uses a throwaway folder; nothing is uploaded or sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

process.env.SIGN_DEV_DIR = await mkdtemp(join(tmpdir(), 'sign-test-'));
process.env.SIGN_SECRET = 'test-secret-test-secret-test-secret-1234';
delete process.env.VERCEL;
const { default: handler } = await import('../../api/sign.js');
const { placeBox } = await import('../../api/_sign/pdf.js');
const { sha256 } = await import('../../api/_sign/security.js');

let ip = 0;
let clock = 0;
const realNow = Date.now;
Date.now = () => realNow() + clock;
const later = (minutes) => { clock += minutes * 60_000; };
beforeEach(() => { ip += 1; later(24 * 60 + 5); }); // a new day, so code limits start fresh
after(() => rm(process.env.SIGN_DEV_DIR, { recursive: true, force: true }));

async function call(action, data = {}, { cookie, raw, headers = {}, method = 'POST' } = {}) {
  const res = await handler.fetch(new Request(`http://localhost:4400/api/sign${raw ? `?action=${action}&name=${encodeURIComponent(data.name)}` : ''}`, {
    method,
    headers: { host: 'localhost:4400', 'x-forwarded-for': `10.0.0.${ip}`, 'content-type': raw ? 'application/octet-stream' : 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    body: method === 'GET' ? undefined : raw || JSON.stringify({ ...data, action }),
  }));
  const pdf = res.headers.get('content-type') === 'application/pdf';
  return { status: res.status, headers: res.headers, body: pdf ? Buffer.from(await res.arrayBuffer()) : await res.json() };
}
const mailDir = () => join(process.env.SIGN_DEV_DIR, 'mail');
async function mails(to) {
  const names = (await readdir(mailDir()).catch(() => [])).filter((n) => n.endsWith('.json')).sort();
  const all = await Promise.all(names.map(async (n) => JSON.parse(await readFile(join(mailDir(), n), 'utf8'))));
  return all.filter((m) => !to || m.to === to);
}
const lastMail = async (to) => (await mails(to)).at(-1);

function png(w = 300, h = 90) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) rows.set([20, 26, 41, (x + y) % 7 ? 0 : 255], y * (w * 4 + 1) + 1 + x * 4);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
async function contract() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of [1, 2]) doc.addPage([612, 792]).drawText(`Test agreement page ${n}. The fee is $75.`, { x: 60, y: 700, font, size: 12 });
  return Buffer.from(await doc.save());
}
async function textOf(bytes) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const view = page.getViewport({ scale: 1 });
    out.push({ width: view.width, height: view.height, items: (await page.getTextContent()).items.map((i) => ({ text: i.str, at: view.convertToViewportPoint(i.transform[4], i.transform[5]) })) });
  }
  return out;
}

let admin;
async function login() {
  assert.equal((await call('admin-code')).status, 200);
  const res = await call('admin-login', { code: (await lastMail('dylansilver.tx@gmail.com')).code });
  assert.equal(res.status, 200);
  const set = res.headers.get('set-cookie');
  assert.match(set, /HttpOnly; Secure; SameSite=Strict/);
  return set.split(';')[0];
}
const FIELDS = [
  { signer: 'owner', type: 'signature', page: 1, x: 0.1, y: 0.5, w: 0.3, h: 0.05 },
  { signer: 'owner', type: 'date', page: 1, x: 0.1, y: 0.6, w: 0.2, h: 0.025 },
  { signer: 'other', type: 'signature', page: 1, x: 0.6, y: 0.5, w: 0.3, h: 0.05 },
  { signer: 'other', type: 'date', page: 1, x: 0.6, y: 0.6, w: 0.2, h: 0.025 },
];
const OWNER = 'owner@example.com';
const OTHER = 'other@example.com';
const people = { owner: { name: 'Olive Owner', email: OWNER }, other: { name: 'Sam Signer', email: OTHER } };
let pdf;
async function sentContract() {
  const up = await call('upload', { name: 'Test agreement.pdf' }, { cookie: admin, raw: pdf });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const { id } = up.body.contract;
  assert.equal((await call('save', { id, title: 'Test agreement', signers: people, fields: FIELDS }, { cookie: admin })).status, 200);
  const sent = await call('send', { id }, { cookie: admin });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const link = async (to) => new URL((await lastMail(to)).url).hash.slice(1);
  return { id, owner: await link(OWNER), other: await link(OTHER) };
}
async function enter(link, to) {
  assert.equal((await call('code', { link })).status, 200);
  const res = await call('verify', { link, code: (await lastMail(to)).code });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { link, session: res.body.session };
}
const signIt = (who, extra = {}) => call('sign', { ...who, method: 'typed', typedName: 'Sam Signer', signature: png(), consent: true, ...extra });

before(async () => { pdf = await contract(); admin = await login(); });

for (const order of [['owner', 'other'], ['other', 'owner']]) {
  test(`signing works with the ${order[0]} first`, async () => {
    admin = await login();
    const c = await sentContract();
    const who = { owner: await enter(c.owner, OWNER), other: await enter(c.other, OTHER) };
    const first = await signIt(who[order[0]], { method: 'drawn' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, 'sent');
    const seen = await call('my-file', { ...who[order[1]], kind: 'view' });
    assert.notEqual(sha256(seen.body), sha256(pdf));
    assert.equal(sha256((await call('my-file', { ...who[order[1]], kind: 'original' })).body), sha256(pdf));
    const second = await signIt(who[order[1]]);
    assert.equal(second.body.status, 'complete');

    for (const to of [OWNER, OTHER]) assert.deepEqual((await lastMail(to)).attachments, ['Test agreement - signed.pdf']);
    const signed = (await call('file', { id: c.id, kind: 'signed' }, { cookie: admin })).body;
    assert.equal(sha256((await call('my-file', { ...who.other })).body), sha256(signed));
    const [before_, after_] = [await textOf(pdf), await textOf(signed)];
    assert.equal(after_.length, before_.length + 1);
    before_.forEach((p, i) => p.items.forEach((item, j) => assert.deepEqual(after_[i].items[j], item)));
    const dates = after_[1].items.filter((i) => /^[A-Z][a-z]{2} \d+, \d{4}$/.test(i.text));
    assert.equal(dates.length, 2);
    for (const [k, f] of [FIELDS[1], FIELDS[3]].entries()) {
      const [x, y] = dates[k].at;
      assert.ok(x >= f.x * 612 && x < (f.x + f.w) * 612 && y > f.y * 792 && y < (f.y + f.h) * 792, `date at ${x},${y}`);
    }
    const record = after_[2].items.map((i) => i.text).join(' ');
    for (const word of ['Olive Owner', 'Sam Signer', OWNER, OTHER, c.id, `10.0.0.${ip}`]) assert.ok(record.includes(word), word);
    assert.ok(record.replace(/\s/g, '').includes(sha256(pdf)));
    assert.equal((await signIt(who.other)).body.code, 'already_signed');
  });
}

test('two people signing at the same moment both count', async () => {
  admin = await login();
  const c = await sentContract();
  const [a, b] = [await enter(c.owner, OWNER), await enter(c.other, OTHER)];
  const results = await Promise.all([signIt(a), signIt(b)]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  const { contracts } = (await call('list', {}, { cookie: admin })).body;
  assert.equal(contracts.find((x) => x.id === c.id).status, 'complete');
});

test('pressing Sign twice at once signs once', async () => {
  admin = await login();
  const c = await sentContract();
  const who = await enter(c.other, OTHER);
  const statuses = (await Promise.all([signIt(who), signIt(who)])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409]);
});

test('codes: wrong, locked, expired, used, too soon, too many', async () => {
  admin = await login();
  const c = await sentContract();
  const wrong = (code) => (code === '111111' ? '222222' : '111111');
  await call('code', { link: c.other });
  assert.equal((await call('code', { link: c.other })).body.code, 'code_wait');
  let { code } = await lastMail(OTHER);
  for (let i = 0; i < 4; i += 1) assert.equal((await call('verify', { link: c.other, code: wrong(code) })).body.code, 'code_wrong');
  assert.equal((await call('verify', { link: c.other, code: wrong(code) })).body.code, 'code_locked');
  assert.equal((await call('verify', { link: c.other, code })).body.code, 'code_locked');
  later(2);
  await call('code', { link: c.other });
  ({ code } = await lastMail(OTHER));
  assert.equal((await call('verify', { link: c.owner, code })).body.code, 'code_expired', 'a code only fits its own link');
  later(11);
  assert.equal((await call('verify', { link: c.other, code })).body.code, 'code_expired');
  await enter(c.other, OTHER);
  ({ code } = await lastMail(OTHER));
  assert.equal((await call('verify', { link: c.other, code })).body.code, 'code_expired', 'a code works once');
  let last;
  for (let i = 0; i < 12; i += 1) { later(2); last = await call('code', { link: c.other }); }
  assert.equal(last.body.code, 'code_limit');
});

test('guessing at the same time does not give extra tries', async () => {
  admin = await login();
  const c = await sentContract();
  await call('code', { link: c.other });
  const { code } = await lastMail(OTHER);
  const bad = code === '111111' ? '222222' : '111111';
  const all = await Promise.all(Array.from({ length: 12 }, () => call('verify', { link: c.other, code: bad })));
  assert.ok(all.filter((r) => r.body.code === 'code_wrong').length <= 4);
  assert.equal(all.filter((r) => r.status === 200).length, 0);
});

test('links: changed, swapped, expired, and other people\'s sessions', async () => {
  admin = await login();
  const c = await sentContract();
  const d = await sentContract();
  const cut = c.other.split('.');
  const flip = (s) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  for (const link of ['', 'x', `${c.other}.x`, [cut[0], 'a', cut[2], cut[3]].join('.'), [d.id, 'b', cut[2], cut[3]].join('.'), [cut[0], 'b', cut[2], flip(cut[3])].join('.')]) {
    for (const action of ['open', 'code', 'verify', 'load', 'my-file', 'sign', 'decline']) assert.equal((await call(action, { link })).body.code, 'bad_link', `${action} ${link}`);
  }
  const who = await enter(c.other, OTHER);
  assert.equal((await call('load', { link: c.owner, session: who.session })).status, 401);
  assert.equal((await call('load', { link: d.other, session: who.session })).status, 401);
  for (const action of ['load', 'my-file', 'sign', 'decline']) assert.equal((await call(action, { link: c.other })).status, 401);
  later(121);
  assert.equal((await call('load', who)).status, 401, 'sessions end');
  later(15 * 24 * 60);
  assert.equal((await call('open', { link: c.other })).body.code, 'expired');
  admin = await login();
  assert.equal((await call('resend', { id: c.id, role: 'other' }, { cookie: admin })).status, 200);
  assert.equal((await call('open', { link: c.other })).status, 200);
});

test('canceled and declined contracts are closed', async () => {
  admin = await login();
  const c = await sentContract();
  const who = await enter(c.other, OTHER);
  assert.equal((await call('cancel', { id: c.id }, { cookie: admin })).status, 200);
  assert.match((await lastMail(OTHER)).subject, /^Canceled/);
  assert.equal((await signIt(who)).body.code, 'canceled');
  assert.equal((await call('my-file', who)).body.code, 'canceled');
  const d = await sentContract();
  const other = await enter(d.other, OTHER);
  const owner = await enter(d.owner, OWNER);
  assert.equal((await call('decline', owner)).status, 400);
  assert.equal((await call('decline', { ...other, reason: '<b>Too low</b>' })).status, 200);
  const mail = await lastMail(OWNER);
  assert.ok(mail.html.includes('&lt;b&gt;Too low'));
  assert.equal((await signIt(owner)).body.code, 'declined');
});

test('signing needs consent and a real signature picture', async () => {
  admin = await login();
  const c = await sentContract();
  const who = await enter(c.other, OTHER);
  assert.equal((await signIt(who, { consent: false })).body.code, 'consent');
  assert.equal((await signIt(who, { consent: 'yes' })).body.code, 'consent');
  for (const signature of ['', 'aGVsbG8=', png(1700, 20), Buffer.alloc(500_000).toString('base64')]) assert.equal((await signIt(who, { signature })).body.code, 'bad_signature');
  assert.equal((await signIt(who, { method: 'typed', typedName: '' })).body.code, 'bad_signature');
  assert.equal((await signIt(who, { typedName: 'እስራኤል' })).body.code, 'letters');
});

test('the admin side is closed without a code', async () => {
  for (const action of ['list', 'save', 'send', 'resend', 'cancel', 'delete-draft', 'file', 'logout']) {
    for (const cookie of [undefined, 'sign_admin=', 'sign_admin=abc.def', `${admin}x`]) assert.equal((await call(action, { id: 'a'.repeat(24) }, { cookie })).status, 401, action);
  }
  assert.equal((await call('upload', { name: 'a.pdf' }, { raw: pdf })).status, 401);
  const old = await login();
  later(13 * 60);
  assert.equal((await call('list', {}, { cookie: old })).status, 401, 'sign-in ends after 12 hours');
  assert.equal((await call('list', {}, { cookie: old, method: 'GET' })).status, 405);
  assert.equal((await call('open', {}, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call('constructor')).body.code, 'action');
});

test('only sensible PDFs are accepted', async () => {
  admin = await login();
  const up = (raw) => call('upload', { name: 'x.pdf' }, { cookie: admin, raw });
  assert.equal((await up(Buffer.from('hello, not a pdf'))).body.code, 'not_pdf');
  assert.equal((await up(Buffer.from('%PDF-1.7\nbroken'))).body.code, 'not_pdf');
  assert.equal((await up(Buffer.concat([pdf, Buffer.alloc(4.2 * 1024 * 1024)]))).body.code, 'too_big');
});

test('drafts: checked before sending, locked after', async () => {
  admin = await login();
  const { id } = (await call('upload', { name: 'x.pdf' }, { cookie: admin, raw: pdf })).body.contract;
  const save = (more) => call('save', { id, title: 'X', signers: people, fields: FIELDS, ...more }, { cookie: admin });
  const send = () => call('send', { id }, { cookie: admin });
  assert.equal((await send()).status, 400);
  await save({ fields: FIELDS.slice(0, 2) });
  assert.match((await send()).body.error, /signature spot for Sam/);
  await save({ signers: { ...people, other: { name: 'Sam', email: OWNER.toUpperCase() } } });
  assert.equal((await send()).body.code, 'same_email');
  await save({ signers: { ...people, other: { name: 'Sam', email: 'sam@example.com, evil@example.com' } } });
  assert.equal((await send()).status, 400);
  assert.equal((await save({ fields: [{ ...FIELDS[0], page: 9 }] })).body.code, 'bad_fields');
  assert.equal((await save({ fields: [{ ...FIELDS[0], x: 0.9 }] })).body.code, 'bad_fields');
  await save();
  const count = (await mails()).length;
  const both = await Promise.all([send(), send()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await mails()).length, count + 2, 'one email each');
  assert.equal((await save()).body.code, 'not_draft');
  assert.equal((await call('delete-draft', { id }, { cookie: admin })).body.code, 'not_draft');
  const draft = (await call('upload', { name: 'y.pdf' }, { cookie: admin, raw: pdf })).body.contract.id;
  assert.equal((await call('delete-draft', { id: draft }, { cookie: admin })).status, 200);
  assert.equal((await call('file', { id: draft }, { cookie: admin })).status, 404);
});

test('a walkthrough video: Loom links only, shown to both people after the code, locked after sending', async () => {
  admin = await login();
  const ID = '0123456789abcdef0123456789abcdef';
  const { id } = (await call('upload', { name: 'v.pdf' }, { cookie: admin, raw: pdf })).body.contract;
  const save = (more) => call('save', { id, title: 'With a video', signers: people, fields: FIELDS, ...more }, { cookie: admin });
  for (const bad of ['https://evil.example/share/' + ID, 'https://loom.com.evil.example/share/' + ID, 'javascript:alert(1)//loom.com/share/' + ID, 'https://www.loom.com/share/short', `https://www.loom.com/share/${ID}0`, `https://evil.example/?x=https://www.loom.com/share/${ID}`]) {
    const res = await save({ video: bad });
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.code, 'bad_video');
  }
  for (const good of [`https://www.loom.com/share/${ID}`, `loom.com/share/${ID}?sid=abc-1`, `https://www.loom.com/embed/${ID}`, `https://www.loom.com/share/My-title-${ID}`, `  https://loom.com/share/${ID.toUpperCase()}  `]) {
    const res = await save({ video: good });
    assert.equal(res.status, 200, good);
    assert.equal(res.body.contract.video, `https://www.loom.com/share/${ID}`);
  }
  assert.equal((await save({})).body.contract.video, `https://www.loom.com/share/${ID}`);   // left alone when not mentioned
  assert.equal((await save({ video: '' })).body.contract.video, '');
  await save({ video: `https://www.loom.com/share/${ID}` });
  assert.equal((await call('send', { id }, { cookie: admin })).status, 200);
  assert.equal((await save({ video: '' })).status, 409);
  for (const to of [OWNER, OTHER]) {
    const link = new URL((await lastMail(to)).url).hash.slice(1);
    assert.doesNotMatch(JSON.stringify((await call('open', { link })).body), new RegExp(ID));   // not before the code
    assert.equal((await call('load', { ...await enter(link, to) })).body.video, ID);
  }
});

test('contracts without a video say so', async () => {
  admin = await login();
  const c = await sentContract();
  assert.equal((await call('load', { ...await enter(c.other, OTHER) })).body.video, '');
});

test('every visit by the other person is kept with its time and emailed once', async () => {
  admin = await login();
  const c = await sentContract();
  const seen = async () => (await call('list', {}, { cookie: admin })).body.contracts.find((x) => x.id === c.id);
  const told = async () => (await mails(OWNER)).filter((m) => m.subject === 'Sam Signer viewed: Test agreement').length;
  const start = await told();
  assert.deepEqual((await seen()).views, []);
  const owner = await enter(c.owner, OWNER);
  assert.equal((await call('viewed', owner)).status, 200);
  assert.deepEqual((await seen()).views, []); // your own visits do not count
  assert.equal((await call('viewed', { link: c.other, session: owner.session })).body.code, 'signed_out');
  const other = await enter(c.other, OTHER);
  await Promise.all([call('viewed', other), call('viewed', other)]); // two tabs at once
  assert.equal((await seen()).views.length, 1);
  assert.equal(await told(), start + 1);
  assert.match((await lastMail(OWNER)).text, /first visit[\s\S]*not signed it yet/);
  later(20); await call('viewed', other);
  later(20); await call('viewed', other); // still reading, so still one visit
  assert.equal((await seen()).views.length, 1);
  later(31); await call('viewed', other);
  const after_ = await seen();
  assert.equal(after_.views.length, 2);
  assert.ok(after_.views[1] - after_.views[0] > 70 * 60_000);
  assert.equal(await told(), start + 2);
  assert.match((await lastMail(OWNER)).text, /visit number 2/);
  assert.equal((await call('load', other)).body.views, undefined); // the other person is not shown the list
});

test('the bell: views, signatures and declines, newest first, until they are seen', async () => {
  admin = await login();
  const a = await sentContract();
  const b = await sentContract();
  const bell = async () => (await call('news', {}, { cookie: admin })).body;
  await call('news-seen', { at: Date.now() }, { cookie: admin });
  assert.equal((await call('news')).body.code, 'signed_out');
  assert.equal((await call('news-seen', { at: 1 })).body.code, 'signed_out');
  const [sam, sam2] = [await enter(a.other, OTHER), await enter(b.other, OTHER)];
  const fresh = async () => { const n = await bell(); return n.items.filter((i) => i.at > n.seenAt).map((i) => `${i.type} ${i.id === a.id ? 'a' : 'b'}${i.visit || ''}`); };
  assert.deepEqual(await fresh(), []);
  later(1); await call('viewed', sam); await call('viewed', sam);
  later(40); await call('viewed', sam);
  later(1); await signIt(sam);
  later(1); assert.equal((await call('decline', { ...sam2, reason: 'No thanks' })).status, 200);
  assert.deepEqual(await fresh(), ['declined b', 'signed a', 'viewed a2', 'viewed a1']);
  later(1); await signIt(await enter(a.owner, OWNER)); // your own signature is not news
  const newest = (await bell()).items[0];
  assert.equal(newest.who, 'Sam Signer');
  await call('news-seen', { at: newest.at }, { cookie: admin });
  assert.deepEqual(await fresh(), []);
  await call('news-seen', { at: 5 }, { cookie: admin }); // never goes back
  await call('news-seen', { at: Date.now() + 9e9 }, { cookie: admin }); // or ahead
  assert.equal((await bell()).seenAt, newest.at);
});

test('an unsent visit email does not get in the way of reading or signing', async () => {
  admin = await login();
  const c = await sentContract();
  const other = await enter(c.other, OTHER);
  process.env.SIGN_DEV_MAIL_FAILS = OWNER;
  assert.equal((await call('viewed', other)).status, 200);
  delete process.env.SIGN_DEV_MAIL_FAILS;
  assert.equal((await signIt(other)).status, 200);
});

test('a failed email is reported and can be sent again', async () => {
  admin = await login();
  process.env.SIGN_DEV_MAIL_FAILS = OTHER;
  const { id } = (await call('upload', { name: 'x.pdf' }, { cookie: admin, raw: pdf })).body.contract;
  await call('save', { id, title: 'X', signers: people, fields: FIELDS }, { cookie: admin });
  const sent = await call('send', { id }, { cookie: admin });
  delete process.env.SIGN_DEV_MAIL_FAILS;
  assert.equal(sent.body.mailed, false);
  assert.equal(sent.body.contract.signers.other.mailFailed, true);
  const again = await call('resend', { id, role: 'other' }, { cookie: admin });
  assert.equal(again.body.mailed, true);
  assert.equal(again.body.contract.signers.other.mailFailed, false);
});

test('a swapped contract file is refused', async () => {
  admin = await login();
  const c = await sentContract();
  const who = await enter(c.other, OTHER);
  await writeFile(join(process.env.SIGN_DEV_DIR, 'files/contracts', c.id, 'original.pdf'), await contract().then((b) => Buffer.concat([b, Buffer.from(' ')])));
  assert.equal((await signIt(who)).body.code, 'changed_file');
});

test('spots land where they were placed on turned and cropped pages', async () => {
  const box = { x: 0.2, y: 0.3, w: 0.25, h: 0.05 };
  for (const angle of [0, 90, 180, 270]) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([700, 900]);
    page.setCropBox(40, 60, 600, 780);
    page.setRotation(degrees(angle));
    const spot = placeBox(page, box);
    page.drawText('MARK', { ...spot.at(0, 0), size: 10, font, rotate: spot.rotate });
    const [seen] = await textOf(Buffer.from(await doc.save()));
    const [x, y] = seen.items.find((i) => i.text === 'MARK').at;
    assert.ok(Math.abs(x - box.x * seen.width) < 0.5 && Math.abs(y - (box.y + box.h) * seen.height) < 0.5, `${angle}: ${x},${y}`);
  }
});

/* ---------- signing in with an email ---------- */

async function guestIn(email) {
  assert.equal((await call('guest-code', { email })).status, 200);
  const res = await call('guest-login', { email, code: (await lastMail(email.toLowerCase())).code });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.headers.get('set-cookie'), /^sign_guest=.*HttpOnly; Secure; SameSite=Strict/);
  return res.headers.get('set-cookie').split(';')[0];
}
async function sendTo(name, email, title) {
  const { id } = (await call('upload', { name: 'x.pdf' }, { cookie: admin, raw: pdf })).body.contract;
  await call('save', { id, title, signers: { ...people, other: { name, email } }, fields: FIELDS }, { cookie: admin });
  return { id, send: () => call('send', { id }, { cookie: admin }) };
}

test('only an email that was sent a contract gets a code; others hear there is no account', async () => {
  admin = await login();
  const draft = await sendTo('Dana Draft', 'dana@example.com', 'Not sent yet');
  await (await sendTo('Known Person', 'Known@Example.com', 'Sent one')).send();
  const count = (await mails()).length;
  const files = async () => (await readdir(join(process.env.SIGN_DEV_DIR, 'files/guests'))).length;
  const before_ = await files();
  for (const email of ['stranger@example.com', 'dana@example.com', 'known+1@example.com', 'nown@example.com']) {
    for (const action of ['guest-code', 'guest-login']) {
      const res = await call(action, { email, code: '123456' });
      assert.deepEqual([res.status, res.body.code], [404, 'no_account'], email);
      assert.match(res.body.error, /no account with that email/);
    }
  }
  assert.equal((await mails()).length, count, 'nobody was emailed');
  assert.equal(await files(), before_, 'strangers leave nothing behind');
  assert.equal((await call('guest-code', { email: 'known@example.com' })).status, 200);
  assert.equal((await call('guest-code', { email: 'known@example.com' })).body.code, 'code_wait');
  assert.equal((await mails()).length, count + 1);
  assert.equal((await call('guest-code', { email: 'a@b.com, c@d.com' })).status, 400);
  assert.equal((await draft.send()).status, 200);
  await guestIn('Dana@Example.com');
  for (let i = 0; i < 12; i += 1) await call('guest-code', { email: `guess${i}@example.com` });
  assert.equal((await call('guest-code', { email: 'guess@example.com' })).body.code, 'slow_down');
});

test('a guest code only fits its own email, once, for 10 minutes, with 5 tries', async () => {
  admin = await login();
  const c = await sentContract();
  const [a, b] = ['anna@example.com', 'ben@example.com'];
  for (const [name, email] of [['Anna', a], ['Ben', b]]) await (await sendTo(name, email, name)).send();
  const ask = async (email) => { later(2); await call('guest-code', { email }); return (await lastMail(email)).code; };
  const tryIt = async (email, code) => (await call('guest-login', { email, code })).status;
  let code = await ask(a);
  await ask(b);
  assert.equal(await tryIt(b, code), 400, "Anna's code does not open Ben's list");
  assert.equal(await tryIt(a, code), 200);
  assert.equal(await tryIt(a, code), 400, 'used');
  code = await ask(a);
  later(11);
  assert.equal(await tryIt(a, code), 400, 'too old');
  code = await ask(a);
  const bad = code === '111111' ? '222222' : '111111';
  await Promise.all(Array.from({ length: 5 }, () => tryIt(a, bad)));
  for (let i = 0; i < 5; i += 1) await tryIt(a, bad);
  assert.equal(await tryIt(a, code), 400, 'locked');
  const sent = (await mails(a)).length;
  for (let i = 0; i < 14; i += 1) { later(2); await call('guest-code', { email: a }); }
  assert.equal((await mails(a)).length, sent + 7, 'ten a day');
  const g = await ask(OTHER);
  await call('code', { link: c.other });
  assert.equal((await call('verify', { link: c.other, code: g })).status, 400, 'a sign-in code is not a contract code');
});

test('each person sees and opens only their own contracts', async () => {
  admin = await login();
  const mine = await sendTo('Mia', 'mia@example.com', 'For Mia'); await mine.send();
  const his = await sendTo('Noah', 'noah@example.com', 'For Noah'); await his.send();
  await sendTo('Mia', 'mia@example.com', 'Unsent draft');
  const cookie = await guestIn('mia@example.com');
  const { body } = await call('guest-list', {}, { cookie });
  assert.equal(body.email, 'mia@example.com');
  assert.deepEqual(body.contracts.map((c) => c.title), ['For Mia']);
  assert.ok(!JSON.stringify(body).includes('noah') && !JSON.stringify(body).includes(OWNER));
  for (const action of ['guest-open', 'guest-file']) {
    for (const id of [his.id, 'a'.repeat(24), '../x', undefined]) assert.equal((await call(action, { id }, { cookie })).status, 404, `${action} ${id}`);
  }
  for (const bad of [undefined, 'sign_guest=', `${cookie}x`, admin.replace('sign_admin', 'sign_guest'), admin]) {
    for (const action of ['guest-list', 'guest-open', 'guest-file']) assert.equal((await call(action, { id: mine.id }, { cookie: bad })).status, 401);
  }
  for (const c of [cookie, cookie.replace('sign_guest', 'sign_admin')]) assert.equal((await call('list', {}, { cookie: c })).status, 401, 'a guest is never the admin');
  const opened = (await call('guest-open', { id: mine.id }, { cookie })).body;
  assert.equal((await call('load', { link: opened.link.replace(mine.id, his.id), session: opened.session })).status, 404);
  assert.match((await call('guest-logout', {}, { cookie })).headers.get('set-cookie'), /Max-Age=0/);
  later(121);
  assert.equal((await call('guest-list', {}, { cookie })).status, 401, 'signed out after 2 hours');
});

test('a guest can sign from the list and get the signed copy later', async () => {
  admin = await login();
  const c = await sendTo('Gia Guest', 'gia@example.com', 'Guest deal'); await c.send();
  const cookie = await guestIn('gia@example.com');
  assert.equal((await call('guest-file', { id: c.id }, { cookie })).body.code, 'not_complete');
  const who = (await call('guest-open', { id: c.id }, { cookie })).body;
  assert.equal((await call('load', who)).body.me.email, 'gia@example.com');
  assert.equal((await signIt(who, { typedName: 'Gia Guest' })).status, 200);
  const owner = await guestIn(OWNER);
  assert.equal((await call('guest-list', {}, { cookie: owner })).body.contracts[0].status, 'sent');
  assert.equal((await signIt((await call('guest-open', { id: c.id }, { cookie: owner })).body)).body.status, 'complete');
  later(20 * 24 * 60);
  const back = await guestIn('gia@example.com');
  assert.equal((await call('guest-list', {}, { cookie: back })).body.contracts[0].status, 'complete');
  admin = await login();
  const copy = (await call('guest-file', { id: c.id }, { cookie: back })).body;
  assert.equal(sha256(copy), sha256((await call('file', { id: c.id, kind: 'signed' }, { cookie: admin })).body));
  assert.equal((await call('guest-open', { id: c.id }, { cookie: back })).body.code, 'expired');
  const d = await sendTo('Gia Guest', 'gia@example.com', 'Dropped'); await d.send();
  await call('cancel', { id: d.id }, { cookie: admin });
  assert.equal((await call('guest-open', { id: d.id }, { cookie: back })).body.code, 'canceled');
});

test('contracts sent before the sign-in page existed are added by opening the contracts page', async () => {
  admin = await login();
  const c = await sendTo('Old Olga', 'olga@example.com', 'Old one'); await c.send();
  const { guestKey } = await import('../../api/_sign/security.js');
  const at = (p) => join(process.env.SIGN_DEV_DIR, 'files', p);
  const record = JSON.parse(await readFile(at(`contracts/${c.id}/record.json`), 'utf8'));
  delete record.onGuestList;
  await writeFile(at(`contracts/${c.id}/record.json`), JSON.stringify(record));
  await rm(at(`guests/${guestKey('olga@example.com')}.json`));
  const count = (await mails('olga@example.com')).length;
  await call('guest-code', { email: 'olga@example.com' });
  assert.equal((await mails('olga@example.com')).length, count);
  await call('list', {}, { cookie: admin });
  await call('list', {}, { cookie: admin });
  const cookie = await guestIn('olga@example.com');
  assert.deepEqual((await call('guest-list', {}, { cookie })).body.contracts.map((x) => x.id), [c.id]);
});

test('labels of compressed files still match when saving', async () => {
  const { plainEtag } = await import('../../api/_sign/store.js');
  assert.equal(plainEtag('W/"abc"'), '"abc"');
  assert.equal(plainEtag('"abc"'), '"abc"');
});

test('without its secret the page stays shut', async () => {
  const keep = process.env.SIGN_SECRET;
  process.env.SIGN_SECRET = 'short';
  assert.equal((await call('admin-code')).status, 503);
  assert.equal((await call('open', { link: 'x' })).status, 404);
  assert.equal((await call('list', {}, { cookie: admin })).status, 503);
  process.env.SIGN_SECRET = keep;
});
