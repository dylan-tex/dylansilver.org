import { $, api, apiFile, saveFile, busy, showPdf, putBox, ApiError, niceDate, showWelcome } from './sign-shared.js';

const link = decodeURIComponent(location.hash.slice(1));
const storeKey = `sign:${link.split('.').slice(0, 2).join('.')}`;
let session = '';
try { session = sessionStorage.getItem(storeKey) || ''; } catch { /* private mode */ }
let doc;

function show(view, welcome = view === 'view-code') {
  for (const id of ['view-message', 'view-code', 'view-doc']) $(id).hidden = id !== view;
  const signing = view === 'view-doc' && doc?.status === 'sent' && !doc.me.signedAt;
  $('dock').hidden = !signing;
  $('download').hidden = view !== 'view-doc';
  showWelcome(welcome);   // the video is only there before the contract opens
}

function message(title, text, button, welcome = false) {
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  $('message-button').hidden = !button;
  if (button) {
    $('message-button').textContent = button.label;
    $('message-button').onclick = button.run;
  }
  show('view-message', welcome);
}

const CLOSED = ['bad_link', 'canceled', 'declined', 'expired', 'not_found'];
const TITLES = { canceled: 'Contract canceled', declined: 'Contract declined', expired: 'Link expired' };

function problem(error) {
  if (!(error instanceof ApiError)) console.error(error);
  if (CLOSED.includes(error.code)) message(TITLES[error.code] || 'This link does not work', error.message);
  else message('We could not open your contract', error instanceof ApiError ? error.message : 'Something went wrong. Please try again.', { label: 'Try again', run: start });
}

/* ---------- the code ---------- */

async function askForCode() {
  const { email, from } = await api('open', { link });
  $('code-title').textContent = from ? `${from} sent you a contract` : 'Your contract is ready';
  $('code-text').textContent = `To open it, we'll email a one-time code to ${email}.`;
  $('code-send').hidden = false;
  $('code-form').hidden = true;
  show('view-code');
}

async function sendCode() {
  const { email } = await api('code', { link });
  $('code-text').textContent = `We sent a code to ${email}. It works for 10 minutes. If you don't see it, check your spam folder.`;
  $('code-send').hidden = true;
  $('code-form').hidden = false;
  $('code').value = '';
  $('code').focus();
}
$('code-send').onclick = () => busy($('code-send'), $('code-error'), sendCode);
$('code-again').onclick = () => busy($('code-again'), $('code-error'), sendCode);
$('code').oninput = () => { $('code').value = $('code').value.replace(/\D/g, ''); };
$('code-form').onsubmit = (event) => {
  event.preventDefault();
  busy(event.submitter || $('code-form').querySelector('[type=submit]'), $('code-error'), async () => {
    if ($('code').value.length !== 6) throw new ApiError('Enter the 6 numbers from the email.');
    session = (await api('verify', { link, code: $('code').value })).session;
    try { sessionStorage.setItem(storeKey, session); } catch { /* private mode */ }
    await openDocument();
  });
};

/* ---------- the contract ---------- */

async function openDocument() {
  doc = await api('load', { link, session });
  message('Opening your contract…', '');
  const { bytes } = await apiFile('my-file', { link, session, kind: 'view' });
  $('doc-title').textContent = doc.title;
  $('doc-head').hidden = false;
  $('doc-sub').textContent = `${doc.pages} ${doc.pages === 1 ? 'page' : 'pages'}, signing as ${doc.me.name}`;
  document.title = `${doc.title} | Dotted Line`;
  $('consent-text').textContent = doc.consent;
  $('typed').value = doc.me.name;
  $('start').textContent = 'Sign contract';
  $('dock-note').textContent = doc.them.signedAt ? `${doc.them.name} signed on ${niceDate(doc.them.signedAt)}. Your turn.` : 'Read the contract, then sign.';
  $('decline').hidden = doc.role === 'owner';
  const done = Boolean(doc.me.signedAt);
  $('banner').hidden = !done;
  if (doc.status === 'complete') {
    $('banner').textContent = doc.mailed === false
      ? 'Signed by everyone. We could not email your copy, so please use Download a copy above.'
      : `Signed by everyone. A copy was emailed to ${doc.me.email}.`;
  } else if (done) {
    $('banner').textContent = `You signed on ${niceDate(doc.me.signedAt)}. When ${doc.them.name} signs, we'll email you the finished copy.`;
  }
  show('view-doc');
  const pages = await showPdf(bytes, $('pages'));
  for (const field of doc.fields) {
    const mine = field.signer === doc.role;
    if ((mine ? doc.me : doc.them).signedAt) continue; // already printed on the page
    const box = document.createElement(mine && field.type === 'signature' ? 'button' : 'div');
    box.className = mine ? 'box' : 'box other-person';
    box.textContent = field.type === 'date' ? (mine ? 'Date you sign' : 'Date') : mine ? 'Sign here' : `${doc.them.name} signs here`;
    if (box.tagName === 'BUTTON') {
      box.type = 'button';
      box.onclick = openSheet;
    }
    putBox(box, field);
    pages[field.page].el.append(box);
  }
}

$('download').onclick = () => busy($('download'), null, async () => {
  saveFile(await apiFile('my-file', { link, session, kind: 'original' }));
}).catch(problem);

/* ---------- the signature ---------- */

const INK = '#141a29';
const SCRIPT = '"Snell Roundhand", "Segoe Script", "Brush Script MT", "Dancing Script", cursive';
const how = () => document.querySelector('input[name=how]:checked').value;

function drawTyped() {
  const canvas = $('typed-preview');
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const text = $('typed').value.trim();
  if (!text) return;
  let size = 130;
  do {
    ctx.font = `${size}px ${SCRIPT}`;
    size -= 4;
  } while (ctx.measureText(text).width > canvas.width - 120 && size > 20);
  ctx.fillStyle = INK;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 60, canvas.height / 2);
}
$('typed').oninput = drawTyped;

const pad = $('pad');
let strokes = [];
let stroke = null;
const PAD_W = 1000;
const PAD_H = 360;
pad.width = PAD_W;
pad.height = PAD_H;
function drawPad() {
  const ctx = pad.getContext('2d');
  ctx.clearRect(0, 0, PAD_W, PAD_H);
  ctx.strokeStyle = INK;
  ctx.fillStyle = INK;
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of strokes) {
    ctx.beginPath();
    if (s.length === 1) {
      ctx.arc(s[0].x, s[0].y, 4, 0, 7);
      ctx.fill();
      continue;
    }
    ctx.moveTo(s[0].x, s[0].y);
    for (let i = 1; i < s.length - 1; i += 1) {
      ctx.quadraticCurveTo(s[i].x, s[i].y, (s[i].x + s[i + 1].x) / 2, (s[i].y + s[i + 1].y) / 2);
    }
    ctx.lineTo(s.at(-1).x, s.at(-1).y);
    ctx.stroke();
  }
}
const padPoint = (e) => {
  const r = pad.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * PAD_W, y: ((e.clientY - r.top) / r.height) * PAD_H };
};
pad.onpointerdown = (e) => {
  e.preventDefault();
  pad.setPointerCapture(e.pointerId);
  stroke = [padPoint(e)];
  strokes.push(stroke);
  drawPad();
};
pad.onpointermove = (e) => {
  if (!stroke) return;
  for (const p of e.getCoalescedEvents?.() || [e]) stroke.push(padPoint(p));
  drawPad();
};
pad.onpointerup = pad.onpointercancel = () => { stroke = null; };
$('clear').onclick = () => { strokes = []; drawPad(); };

// Cuts away the empty space so the signature fills its spot.
function trimmed(canvas) {
  const { width, height } = canvas;
  const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
  let [x1, y1, x2, y2] = [width, height, -1, -1];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > 20) {
        if (x < x1) x1 = x;
        if (x > x2) x2 = x;
        if (y < y1) y1 = y;
        if (y > y2) y2 = y;
      }
    }
  }
  if (x2 < 0) return null;
  const out = document.createElement('canvas');
  out.width = x2 - x1 + 9;
  out.height = y2 - y1 + 9;
  out.getContext('2d').drawImage(canvas, 4 - x1, 4 - y1);
  return out.toDataURL('image/png').split(',')[1];
}

function openSheet() {
  $('sign-error').textContent = '';
  $('sheet').showModal();
  drawTyped();
}
$('start').onclick = openSheet;
$('sign-form').oninput = () => { $('sign-error').textContent = ''; };
for (const radio of document.querySelectorAll('input[name=how]')) {
  radio.onchange = () => {
    $('typed-box').hidden = how() !== 'typed';
    $('drawn-box').hidden = how() !== 'drawn';
  };
}

$('sign-form').onsubmit = (event) => {
  event.preventDefault();
  busy($('sign'), $('sign-error'), async () => {
    const method = how();
    const typedName = $('typed').value.trim();
    if (method === 'typed' && !typedName) throw new ApiError('Type your full name.');
    const length = strokes.reduce((sum, s) => sum + s.length, 0);
    if (method === 'drawn' && length < 8) throw new ApiError('Draw your signature in the box.');
    const signature = trimmed(method === 'typed' ? $('typed-preview') : pad);
    if (!signature) throw new ApiError('Add your signature first.');
    if (!$('consent').checked) throw new ApiError('Tick the box to agree to sign electronically.');
    try {
      await api('sign', { link, session, method, typedName, signature, consent: true });
    } catch (error) {
      if (error.code !== 'already_signed') {
        if (error.code === 'signed_out') { $('sheet').close(); await askForCode(); $('code-error').textContent = error.message; return; }
        if (CLOSED.includes(error.code)) { $('sheet').close(); problem(error); return; }
        throw error;
      }
    }
    $('sheet').close();
    await openDocument().catch(problem);
    window.scrollTo({ top: 0 });
  });
};

$('decline').onclick = () => {
  $('decline-text').textContent = `This closes the contract and tells ${doc.them.name}. You can't undo it.`;
  $('decline-sheet').showModal();
};
$('decline-form').onsubmit = (event) => {
  event.preventDefault();
  busy(event.submitter || $('decline-form').querySelector('[type=submit]'), $('decline-error'), async () => {
    await api('decline', { link, session, reason: $('reason').value });
    $('decline-sheet').close();
    message('Contract declined', `We told ${doc.them.name}. There is nothing else you need to do.`);
  });
};

/* ---------- start ---------- */

async function start() {
  if (!link) {
    message('Welcome to Dotted Line', 'Open the link from your email to read and sign your contract. It is private to you, so this page only works with that link.', null, true);
    return;
  }
  try {
    if (session) {
      try {
        await openDocument();
        return;
      } catch (error) {
        if (error.code !== 'signed_out') throw error;
        session = '';
      }
    }
    await askForCode();
  } catch (error) {
    problem(error);
  }
}
window.addEventListener('hashchange', () => location.reload());
start();
