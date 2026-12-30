import { $, api, apiFile, apiUpload, saveFile, busy, showPdf, putBox, ApiError, niceDate, showWelcome } from './sign-shared.js';

let contracts = [];
let draft = null;
let pages = [];
let placing = null;
let saveTimer = 0;
let saving = Promise.resolve();
let news = { seenAt: 0, items: [] };
const isNew = (n) => n.at > news.seenAt;
const openVisits = new Set(); // which visit lists are unfolded, so a refresh keeps them open

function show(view) {
  for (const id of ['view-login', 'view-list', 'view-edit']) $(id).hidden = id !== view;
  $('logout').hidden = $('bell').hidden = view === 'view-login';
  if (view === 'view-login') closeBell();
  showWelcome(view === 'view-login');
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const signedOut = (error) => {
  if (error.code !== 'signed_out') return false;
  $('ask').close();
  show('view-login');
  $('login-error').textContent = error.message;
  return true;
};
// Like busy(), but goes back to the sign-in screen when the session has ended.
const act = (button, errorBox, work) => busy(button, errorBox, () => work().catch((error) => { if (!signedOut(error)) throw error; }));

/* ---------- signing in ---------- */

async function sendCode() {
  const { to } = await api('admin-code');
  $('login-text').textContent = `We sent a code to ${to}. It works for 10 minutes.`;
  $('login-send').hidden = true;
  $('login-form').hidden = false;
  $('login-code').value = '';
  $('login-code').focus();
}
$('login-send').onclick = () => busy($('login-send'), $('login-error'), sendCode);
$('login-again').onclick = () => busy($('login-again'), $('login-error'), sendCode);
$('login-code').oninput = () => { $('login-code').value = $('login-code').value.replace(/\D/g, ''); };
$('login-form').onsubmit = (event) => {
  event.preventDefault();
  busy($('login-form').querySelector('[type=submit]'), $('login-error'), async () => {
    if ($('login-code').value.length !== 6) throw new ApiError('Enter the 6 numbers from the email.');
    await api('admin-login', { code: $('login-code').value });
    await loadList();
  });
};
$('logout').onclick = async () => {
  await flush().catch(() => {});
  await api('logout').catch(() => {});
  location.reload();
};

/* ---------- questions ---------- */

function ask({ title, body, yes, danger, run }) {
  $('ask-title').textContent = title;
  $('ask-body').replaceChildren(...body);
  $('ask-error').textContent = '';
  $('ask-yes').textContent = yes;
  $('ask-yes').className = `btn ${danger ? 'btn-danger' : 'btn-main'}`;
  $('ask-form').onsubmit = (event) => {
    event.preventDefault();
    act($('ask-yes'), $('ask-error'), async () => {
      await run();
      $('ask').close();
    });
  };
  $('ask').showModal();
}
const para = (text) => el('p', { textContent: text });

/* ---------- list ---------- */

const STATUS = { draft: 'Draft, not sent', sent: 'Waiting', complete: 'Signed by everyone', canceled: 'Canceled', declined: 'Declined', expired: 'Link expired' };

function notice(text) {
  $('list-notice').textContent = text || '';
  $('list-notice').hidden = !text;
}

async function loadList(text) {
  const [data, latest] = await Promise.all([api('list'), api('news')]);
  contracts = data.contracts;
  setNews(latest);
  $('who').textContent = `Signed in as ${data.email}`;
  notice(text);
  drawList();
  show('view-list');
}

function progress(c) {
  const { owner, other } = c.signers;
  if (c.status === 'draft') return `Added ${niceDate(c.createdAt)}${other.name ? `, for ${other.name}` : ''}`;
  if (c.status === 'complete') return `${owner.name} and ${other.name}, finished ${niceDate(c.completedAt)}`;
  if (c.status === 'canceled') return `${other.name}, canceled ${niceDate(c.canceledAt)}`;
  if (c.status === 'declined') return `${other.name} declined.${c.declineReason ? ` Reason: ${c.declineReason}` : ''}`;
  const seen = c.views.length > 1 ? `viewed ${c.views.length} times, not signed` : 'opened, not signed';
  const part = (s, name) => `${name}: ${s.signedAt ? `signed ${niceDate(s.signedAt)}` : s.openedAt ? (s === other ? seen : 'opened, not signed') : 'not opened yet'}`;
  return `${part(other, other.name)}. ${part(owner, 'You')}. Link works until ${niceDate(c.expiresAt)}.`;
}

const dayAndTime = (t) => new Date(t).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
function visits(c) {
  if (!c.views.length) return [];
  const times = [...c.views].reverse();
  const first = c.signers.other.name.split(' ')[0];
  const fresh = news.items.filter((n) => n.id === c.id && n.type === 'viewed' && isNew(n)).length;
  return [el('details', { className: 'meta visits', open: openVisits.has(c.id), ontoggle: (e) => openVisits[e.target.open ? 'add' : 'delete'](c.id) },
    el('summary', { textContent: `${first} viewed it ${times.length === 1 ? 'once' : `${times.length} times`}, last ${dayAndTime(times[0])}` }, ...(fresh ? [el('span', { className: 'new-tag', textContent: `${fresh} new` })] : [])),
    el('ul', {}, ...times.map((t) => el('li', { textContent: dayAndTime(t) }))))];
}

function drawList() {
  $('empty').hidden = contracts.length > 0;
  $('contracts').hidden = !contracts.length;
  $('contracts').replaceChildren(...contracts.map((c) => {
    const actions = el('div', { className: 'actions' });
    const button = (label, run, danger) => {
      const b = el('button', { type: 'button', className: `link${danger ? ' danger' : ''}`, textContent: label });
      b.setAttribute('aria-label', `${label}: ${c.title}`);
      b.onclick = () => act(b, $('list-error'), () => run(b));
      actions.append(b);
    };
    const again = (role) => async () => {
      const { mailed } = await api('resend', { id: c.id, role });
      await loadList(mailed ? `Email sent to ${c.signers[role].email}.` : '');
      if (!mailed) $('list-error').textContent = `The email to ${c.signers[role].email} did not go out. Try again in a minute.`;
    };
    const warnings = [];
    const failed = ['other', 'owner'].filter((role) => c.signers[role].mailFailed);
    if (['sent', 'expired', 'complete'].includes(c.status)) {
      for (const role of failed) warnings.push(el('p', { className: 'meta warn', textContent: `The email to ${c.signers[role].email} did not go out. Send it again.` }));
    }
    if (c.status === 'draft') button('Continue', () => openDraft(c));
    if (c.myLink) actions.append(el('a', { className: 'link', href: c.myLink, target: '_blank', rel: 'noopener', textContent: 'Sign my part' }));
    if (c.status === 'complete') button('Download signed copy', async () => saveFile(await apiFile('file', { id: c.id, kind: 'signed' })));
    if (['sent', 'expired'].includes(c.status)) {
      if (!c.signers.other.signedAt) button(`Email ${c.signers.other.name.split(' ')[0]} the link again`, again('other'));
      if (!c.signers.owner.signedAt) button('Email me my link again', again('owner'));
    }
    if (c.status === 'complete') for (const role of failed) button(`Email ${c.signers[role].name.split(' ')[0]} the signed copy`, again(role));
    if (c.status !== 'draft') button('Download original', async () => saveFile(await apiFile('file', { id: c.id, kind: 'original' })));
    if (c.status === 'sent' || c.status === 'expired') {
      button('Cancel', async () => ask({
        title: 'Cancel this contract?',
        body: [para(`"${c.title}" can no longer be signed, and ${c.signers.other.name} gets a short email saying it was canceled. You can't undo this.`)],
        yes: 'Cancel contract',
        danger: true,
        run: async () => { await api('cancel', { id: c.id }); await loadList('Contract canceled.'); },
      }), true);
    }
    return el('li', {},
      el('h2', { textContent: c.title }),
      el('span', { className: `status ${c.status}`, textContent: c.status === 'sent' && c.signers.other.signedAt ? 'Waiting for you' : STATUS[c.status] }),
      el('p', { className: 'meta', textContent: progress(c) }),
      ...visits(c), ...warnings, actions);
  }));
}

/* ---------- notifications ---------- */

function setNews(latest) {
  news = latest;
  const fresh = news.items.filter(isNew).length;
  const showCount = fresh > 0 && $('bell-list').hidden;
  $('bell-count').hidden = !showCount;
  $('bell-count').textContent = fresh > 9 ? '9+' : fresh;
  $('bell-button').setAttribute('aria-label', showCount ? `Notifications, ${fresh} new` : 'Notifications');
  $('bell-empty').hidden = news.items.length > 0;
  $('bell-items').replaceChildren(...news.items.map((n) => el('li', { className: isNew(n) ? 'new' : '' },
    el('strong', { textContent: `${n.who} ${n.type} your contract` }),
    el('small', { textContent: n.title }),
    el('small', { textContent: `${n.type === 'viewed' ? (n.visit === 1 ? 'First visit, ' : `Visit ${n.visit}, `) : ''}${dayAndTime(n.at)}` }))));
}

function openBell() {
  $('bell-list').hidden = false;
  $('bell-button').setAttribute('aria-expanded', 'true');
  setNews(news); // the red number goes, the blue dots stay until the list is closed
  const newest = news.items[0];
  if (newest && isNew(newest)) api('news-seen', { at: newest.at }).catch(() => {});
}
function closeBell() {
  if ($('bell-list').hidden) return;
  $('bell-list').hidden = true;
  $('bell-button').setAttribute('aria-expanded', 'false');
  if (news.items[0]) news.seenAt = Math.max(news.seenAt, news.items[0].at);
  setNews(news);
  drawList();
}
$('bell-button').onclick = () => ($('bell-list').hidden ? openBell() : closeBell());
document.addEventListener('pointerdown', (e) => { if (!$('bell').contains(e.target)) closeBell(); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('bell-list').hidden) return;
  closeBell();
  $('bell-button').focus();
});

// Looks for news once a minute, but only while the page is in view and in use.
const MINUTE = 60_000;
let checkedAt = Date.now();
let usedAt = Date.now();
async function checkNews() {
  if ($('bell').hidden || !$('bell-list').hidden || document.hidden) return;
  if (Date.now() - checkedAt < MINUTE - 1000 || Date.now() - usedAt > 30 * MINUTE) return;
  checkedAt = Date.now();
  try {
    const latest = await api('news');
    if (!$('bell-list').hidden || (latest.items[0]?.at === news.items[0]?.at && latest.seenAt === news.seenAt)) return;
    setNews(latest);
    if ($('view-list').hidden) return;
    const list = (await api('list')).contracts;
    if ($('view-list').hidden) return;
    contracts = list;
    drawList();
  } catch (error) {
    signedOut(error); // anything else can wait for the next minute
  }
}
setInterval(checkNews, MINUTE);
document.addEventListener('visibilitychange', () => { usedAt = Date.now(); checkNews(); });
for (const type of ['pointermove', 'keydown', 'scroll']) {
  addEventListener(type, () => { const away = Date.now() - usedAt > 30 * MINUTE; usedAt = Date.now(); if (away) checkNews(); }, { passive: true });
}

/* ---------- adding a PDF ---------- */

let uploading = false;
async function upload(file) {
  if (!file || uploading) return;
  uploading = true;
  $('list-error').textContent = '';
  $('drop-text').textContent = 'Adding your PDF…';
  try {
    if (file.size > 4 * 1024 * 1024) throw new ApiError('That PDF is over 4 MB. Make it smaller and try again.');
    await openDraft((await apiUpload(file)).contract);
  } catch (error) {
    if (!signedOut(error)) $('list-error').textContent = error instanceof ApiError ? error.message : 'That PDF could not be opened.';
  } finally {
    uploading = false;
    $('drop-text').textContent = 'Choose a PDF or drop it here. Up to 4 MB.';
    $('file').value = '';
  }
}
$('file').onchange = () => upload($('file').files[0]);
$('drop').ondragover = (e) => { e.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = (e) => { e.preventDefault(); $('drop').classList.remove('over'); upload(e.dataTransfer.files[0]); };

/* ---------- editing a draft ---------- */

const INPUTS = { 'owner-name': ['owner', 'name'], 'owner-email': ['owner', 'email'], 'other-name': ['other', 'name'], 'other-email': ['other', 'email'] };
const SIZE = { signature: [200, 34], date: [100, 18] }; // points

async function openDraft(contract) {
  draft = structuredClone(contract);
  const { bytes } = await apiFile('file', { id: draft.id, kind: 'original' });
  $('title').value = draft.title;
  $('video').value = draft.video || '';
  for (const [id, [role, key]] of Object.entries(INPUTS)) $(id).value = draft.signers[role][key];
  $('edit-error').textContent = '';
  $('saved').textContent = '';
  setPlacing(null);
  show('view-edit');
  window.scrollTo(0, 0);
  pages = await showPdf(bytes, $('pages'));
  pages.forEach((p, i) => { p.el.onclick = (e) => { if (placing) place(e, i); }; });
  drawFields();
}

function changed() {
  $('saved').textContent = 'Saving…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => flush().catch((e) => { if (!signedOut(e)) { $('edit-error').textContent = e.message; $('saved').textContent = 'Not saved'; } }), 700);
}
// Saves one after another, so an older save can never land on top of a newer one.
function flush() {
  clearTimeout(saveTimer);
  if (!draft) return Promise.resolve();
  const { id, title, video, signers, fields } = draft;
  const body = structuredClone({ id, title, video, signers, fields });
  saving = saving.catch(() => {}).then(async () => {
    await api('save', body);
    $('saved').textContent = 'Saved';
    $('edit-error').textContent = '';
  });
  return saving;
}

$('title').oninput = () => { draft.title = $('title').value; changed(); };
$('video').oninput = () => { draft.video = $('video').value; changed(); };
for (const [id, [role, key]] of Object.entries(INPUTS)) {
  $(id).oninput = () => { draft.signers[role][key] = $(id).value; changed(); if (key === 'name') drawFields(); };
}

function setPlacing(next) {
  placing = next;
  document.body.classList.toggle('placing', Boolean(next));
  for (const b of document.querySelectorAll('.spot')) {
    b.setAttribute('aria-pressed', String(Boolean(next) && b.dataset.signer === next.signer && b.dataset.type === next.type));
  }
  $('hint').textContent = next
    ? `Now click the page where the ${next.type} goes. Click right on the line.`
    : 'Pick a spot above, then click the page where it goes. Drag to move it.';
}
for (const b of document.querySelectorAll('.spot')) {
  b.onclick = () => {
    const same = b.getAttribute('aria-pressed') === 'true';
    setPlacing(same ? null : { signer: b.dataset.signer, type: b.dataset.type });
    // On a phone the pages sit below the buttons.
    if (!same && matchMedia('(max-width: 820px)').matches) $('pages').scrollIntoView({ behavior: 'smooth' });
  };
}

const clamp = (v, max) => Math.max(0, Math.min(v, max));
function place(event, index) {
  if (event.target.closest('.field')) return;
  const p = pages[index];
  const r = p.el.getBoundingClientRect();
  const w = Math.min(0.9, SIZE[placing.type][0] / p.width);
  const h = Math.min(0.5, SIZE[placing.type][1] / p.height);
  draft.fields.push({
    ...placing, page: index, w, h,
    x: clamp((event.clientX - r.left) / r.width - w / 2, 1 - w),
    y: clamp((event.clientY - r.top) / r.height - h, 1 - h),
  });
  setPlacing(null);
  drawFields();
  changed();
}

function drawFields() {
  for (const old of document.querySelectorAll('.field')) old.remove();
  draft.fields.forEach((f) => {
    const name = draft.signers[f.signer].name || (f.signer === 'owner' ? 'You' : 'The other person');
    const label = `${name}: ${f.type}`;
    const remove = el('button', { type: 'button', className: 'remove', textContent: '×' });
    remove.setAttribute('aria-label', `Remove ${label}`);
    const size = el('span', { className: 'size' });
    const node = el('div', { className: `field ${f.signer}`, tabIndex: 0 }, el('span', { textContent: label }), remove, size);
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', `${label}. Use the arrow keys to move it.`);
    putBox(node, f);
    const page = pages[f.page]?.el;
    if (!page) return;
    remove.onclick = (e) => { e.stopPropagation(); draft.fields = draft.fields.filter((x) => x !== f); node.remove(); changed(); };
    node.onkeydown = (e) => {
      if (e.target !== node) return;
      const step = e.shiftKey ? 0.02 : 0.002;
      const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove.click(); return; }
      if (!move) return;
      e.preventDefault();
      f.x = clamp(f.x + move[0], 1 - f.w);
      f.y = clamp(f.y + move[1], 1 - f.h);
      putBox(node, f);
      changed();
    };
    node.onpointerdown = (e) => {
      if (e.target === remove || e.button) return;
      e.preventDefault();
      node.focus({ preventScroll: true });
      node.setPointerCapture(e.pointerId);
      const r = page.getBoundingClientRect();
      const from = { ...f, cx: e.clientX, cy: e.clientY };
      const resizing = e.target === size;
      node.onpointermove = (m) => {
        const dx = (m.clientX - from.cx) / r.width;
        const dy = (m.clientY - from.cy) / r.height;
        if (resizing) {
          f.w = Math.max(0.04, Math.min(from.w + dx, 1 - f.x));
          f.h = Math.max(0.012, Math.min(from.h + dy, 1 - f.y));
        } else {
          f.x = clamp(from.x + dx, 1 - f.w);
          f.y = clamp(from.y + dy, 1 - f.h);
        }
        putBox(node, f);
      };
      node.onpointerup = node.onpointercancel = () => {
        node.onpointermove = node.onpointerup = node.onpointercancel = null;
        if (f.x !== from.x || f.y !== from.y || f.w !== from.w || f.h !== from.h) changed();
      };
    };
    page.append(node);
  });
}

$('back').onclick = () => act($('back'), $('edit-error'), async () => {
  await flush();
  draft = null;
  await loadList();
});

$('delete').onclick = () => ask({
  title: 'Delete this draft?',
  body: [para(`"${draft.title}" and its signature spots are deleted for good. It has not been sent to anyone.`)],
  yes: 'Delete draft',
  danger: true,
  run: async () => {
    clearTimeout(saveTimer);
    await saving.catch(() => {});
    await api('delete-draft', { id: draft.id });
    draft = null;
    await loadList('Draft deleted.');
  },
});

$('review').onclick = () => act($('review'), $('edit-error'), async () => {
  const { owner, other } = draft.signers;
  if (!owner.name.trim() || !other.name.trim()) throw new ApiError('Add both names first.');
  for (const s of [owner, other]) if (!/^\S+@\S+\.\S+$/.test(s.email.trim())) throw new ApiError(`Check the email address for ${s.name}.`);
  for (const role of ['owner', 'other']) {
    if (!draft.fields.some((f) => f.signer === role && f.type === 'signature')) throw new ApiError(`Place a signature spot for ${draft.signers[role].name}.`);
  }
  await flush();
  const count = (role) => {
    const mine = draft.fields.filter((f) => f.signer === role);
    const dates = mine.filter((f) => f.type === 'date').length;
    const signatures = mine.length - dates;
    return `${signatures} ${signatures === 1 ? 'signature' : 'signatures'}, ${dates} ${dates === 1 ? 'date' : 'dates'}`;
  };
  const facts = el('dl', { className: 'facts' });
  const fact = (k, v) => facts.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
  fact('Contract', draft.title);
  if (draft.video?.trim()) fact('Video', draft.video.trim());
  fact(other.name, `${other.email} (${count('other')})`);
  fact(owner.name, `${owner.email} (${count('owner')})`);
  ask({
    title: 'Send this contract?',
    body: [facts, para('Both of you get an email with a private link that works for 14 days. After sending, the contract can be canceled but not changed.')],
    yes: 'Send now',
    run: async () => {
      const { mailed } = await api('send', { id: draft.id });
      draft = null;
      await loadList(mailed ? 'Sent. Both of you have an email with a link.' : '');
      if (!mailed) $('list-error').textContent = 'The contract is ready to sign, but an email did not go out. See below.';
    },
  });
});

/* ---------- start ---------- */

loadList().catch((error) => {
  show('view-login');
  if (error.code !== 'signed_out') $('login-error').textContent = error.message;
});
