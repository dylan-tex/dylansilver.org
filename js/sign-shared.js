// Shared by the signer page and the contracts page.
export const $ = (id) => document.getElementById(id);

export class ApiError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

async function send(url, options) {
  let response;
  try {
    response = await fetch(url, { method: 'POST', credentials: 'same-origin', ...options });
  } catch {
    throw new ApiError('No connection. Check your internet and try again.', 'offline');
  }
  if (response.ok) return response;
  const body = await response.json().catch(() => ({}));
  throw new ApiError(body.error || 'Something went wrong. Please try again.', body.code);
}

const asJson = (data) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
export const api = async (action, data = {}) => (await send('/api/sign', asJson({ ...data, action }))).json();
export async function apiFile(action, data = {}) {
  const response = await send('/api/sign', asJson({ ...data, action }));
  const name = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1] || 'Contract.pdf';
  return { bytes: await response.arrayBuffer(), name };
}
export const apiUpload = async (file) =>
  (await send(`/api/sign?action=upload&name=${encodeURIComponent(file.name)}`, { headers: { 'Content-Type': 'application/octet-stream' }, body: file })).json();

export function saveFile({ bytes, name }) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Runs one thing at a time per button and puts any problem next to it.
export async function busy(button, errorBox, work) {
  if (button.disabled) return;
  const label = button.textContent;
  button.disabled = true;
  if (errorBox) errorBox.textContent = '';
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ApiError)) console.error(error);
    if (errorBox) errorBox.textContent = error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';
    else throw error;
  } finally {
    button.disabled = false;
    if (!button.textContent) button.textContent = label;
  }
}

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}

/* ---------- showing the PDF ---------- */

const BASE = '/js/vendor/pdfjs/';
let library;
const pdfjs = () => (library ||= import(`${BASE}pdf.min.mjs`).then((lib) => {
  lib.GlobalWorkerOptions.workerSrc = `${BASE}pdf.worker.min.mjs`;
  return lib;
}));

let watcher;
let open;
// Draws every page into `holder`. Each .page is positioned, so boxes can be
// placed on it in percent. Pages are only painted when they come near the screen.
export async function showPdf(bytes, holder) {
  const lib = await pdfjs();
  const task = lib.getDocument({
    data: new Uint8Array(bytes.slice(0)),
    standardFontDataUrl: `${BASE}standard_fonts/`,
    cMapUrl: `${BASE}cmaps/`,
    cMapPacked: true,
    wasmUrl: `${BASE}wasm/`,
    iccUrl: `${BASE}iccs/`,
  });
  const pdf = await task.promise;
  watcher?.disconnect();
  open?.destroy();
  open = task;
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n += 1) {
    const page = await pdf.getPage(n);
    const { width, height } = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'page';
    el.style.aspectRatio = `${width} / ${height}`;
    el.dataset.page = n - 1;
    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `Page ${n} of ${pdf.numPages}`);
    const number = Object.assign(document.createElement('span'), { className: 'page-number', textContent: `${n} / ${pdf.numPages}` });
    el.append(canvas, number);
    pages.push({ el, canvas, page, width, height });
  }
  holder.replaceChildren(...pages.map((p) => p.el));
  const paint = async (p) => {
    const want = Math.min(3, (p.el.clientWidth / p.width) * Math.min(window.devicePixelRatio || 1, 2.5));
    if (p.painted && Math.abs(p.painted - want) < 0.15) return;
    p.painted = want;
    const viewport = p.page.getViewport({ scale: want });
    const fresh = document.createElement('canvas');
    fresh.width = Math.round(viewport.width);
    fresh.height = Math.round(viewport.height);
    try {
      await p.page.render({ canvas: fresh, viewport }).promise;
      p.canvas.width = fresh.width;
      p.canvas.height = fresh.height;
      p.canvas.getContext('2d').drawImage(fresh, 0, 0);
      p.el.dataset.painted = 'yes';
    } catch (error) {
      p.painted = 0;
      console.error(error);
    }
  };
  watcher = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) paint(pages[Number(e.target.dataset.page)]);
  }, { rootMargin: '800px 0px' });
  pages.forEach((p) => watcher.observe(p.el));
  return pages;
}

export function putBox(el, box) {
  el.style.left = `${box.x * 100}%`;
  el.style.top = `${box.y * 100}%`;
  el.style.width = `${box.w * 100}%`;
  el.style.height = `${box.h * 100}%`;
}

export const niceDate = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/* ---------- Loom videos ---------- */

// Puts the player in `holder` and starts it. Nothing is loaded from Loom before this.
export function playLoom(holder, id, title) {
  const frame = document.createElement('iframe');
  frame.src = `https://www.loom.com/embed/${id}?autoplay=1&muted=0&hide_owner=true&hide_share=true&hide_title=true&hideEmbedTopBar=true`;
  frame.title = title;
  frame.allow = 'autoplay; fullscreen; picture-in-picture';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-presentation');   // it can't move people off this page
  holder.append(frame);
  frame.focus();
}

// The welcome on both sign-in pages. To use another one, change this ID (and images/dotted-line-thumbnail.jpg, the still picture).
const WELCOME = 'ac87abaff87244d8a9f1db9a271391f1';

/** Shows or removes the welcome. Nothing is loaded from Loom until someone presses play. */
export function showWelcome(shown) {
  $('hello').hidden = !shown;
  if (shown) return;
  $('hello').querySelector('iframe')?.remove();   // also stops the sound
  $('hello-play').hidden = false;
}

$('hello-play').onclick = () => {
  playLoom($('hello'), WELCOME, 'Welcome to Dotted Line, a video by Dylan Silver');
  $('hello-play').hidden = true;
};
