// Reads, stamps and finishes the PDFs.
import { PDFDocument, StandardFonts, rgb, degrees, EncryptedPDFError } from 'pdf-lib';
import { SignError } from './security.js';

export const MAX_PDF_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 100;
const MAX_PNG_BYTES = 400 * 1024;
const ZONE = 'America/Chicago';

export const shortDate = (t) =>
  new Intl.DateTimeFormat('en-US', { timeZone: ZONE, month: 'short', day: 'numeric', year: 'numeric' }).format(t);
export const longTime = (t) =>
  `${new Intl.DateTimeFormat('en-US', { timeZone: ZONE, dateStyle: 'medium', timeStyle: 'long' }).format(t)} (${new Date(t).toISOString().slice(0, 19)}Z)`
    .replace(/[\u202f\u00a0]/g, ' ');

const angleOf = (page) => ((page.getRotation().angle % 360) + 360) % 360;

export async function inspectPdf(bytes) {
  if (bytes.length > MAX_PDF_BYTES) throw new SignError(413, 'That PDF is over 4 MB. Make it smaller and try again.', 'too_big');
  if (!bytes.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
    throw new SignError(400, 'That file is not a PDF.', 'not_pdf');
  }
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
    if (!doc.getPageCount()) throw new Error('no pages');
  } catch (error) {
    if (error instanceof EncryptedPDFError) {
      throw new SignError(400, 'That PDF is locked with a password. Save an unlocked copy and try again.', 'locked_pdf');
    }
    throw new SignError(400, 'That PDF could not be read. Export it again as a PDF and try again.', 'not_pdf');
  }
  if (doc.getPageCount() > MAX_PAGES) throw new SignError(400, `That PDF has more than ${MAX_PAGES} pages.`, 'too_long');
  return { pages: doc.getPageCount() };
}

let encodable;
// The built-in PDF fonts only cover Western letters, so check before sending.
export async function canPrint(text) {
  encodable ||= PDFDocument.create().then((d) => d.embedFont(StandardFonts.Helvetica));
  try {
    (await encodable).encodeText(text);
    return true;
  } catch {
    return false;
  }
}

export function checkSignaturePng(base64) {
  const bytes = Buffer.from(String(base64 || ''), 'base64');
  const bad = () => new SignError(400, 'The signature did not come through. Please add it again.', 'bad_signature');
  if (bytes.length < 60 || bytes.length > MAX_PNG_BYTES) throw bad();
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.subarray(12, 16).toString() !== 'IHDR') throw bad();
  const w = bytes.readUInt32BE(16);
  const h = bytes.readUInt32BE(20);
  if (!w || !h || w > 1600 || h > 800) throw bad();
  return bytes;
}

// Boxes are stored as shares of the page as people see it (top-left corner,
// after any page rotation). This turns one into the PDF's own coordinates.
export function placeBox(page, box) {
  const c = page.getCropBox();
  const angle = angleOf(page);
  const turned = angle === 90 || angle === 270;
  const seenW = turned ? c.height : c.width;
  const seenH = turned ? c.width : c.height;
  const w = box.w * seenW;
  const h = box.h * seenH;
  const point = (u, v) => {
    if (angle === 90) return { x: c.x + v, y: c.y + u };
    if (angle === 180) return { x: c.x + c.width - u, y: c.y + v };
    if (angle === 270) return { x: c.x + c.width - v, y: c.y + c.height - u };
    return { x: c.x + u, y: c.y + c.height - v };
  };
  const left = box.x * seenW;
  const bottom = (box.y + box.h) * seenH;
  // at(dx, dy): dx to the right and dy up from the box's bottom-left corner, as seen.
  return { w, h, rotate: degrees(angle), at: (dx, dy) => point(left + dx, bottom - dy) };
}

const INK = rgb(0.08, 0.1, 0.16);

async function stamp(doc, record, images) {
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  for (const role of ['owner', 'other']) {
    const signer = record.signers[role];
    if (!signer.signedAt || !images[role]) continue;
    const png = await doc.embedPng(images[role]);
    for (const box of record.fields.filter((f) => f.signer === role)) {
      const page = pages[box.page];
      const { w, h, rotate, at } = placeBox(page, box);
      if (box.type === 'signature') {
        const scale = Math.min(w / png.width, h / png.height);
        page.drawImage(png, { ...at(0, 0), width: png.width * scale, height: png.height * scale, rotate });
      } else {
        const text = shortDate(signer.signedAt);
        const size = Math.max(6, Math.min(h * 0.72, 12, w / (font.widthOfTextAtSize(text, 1) || 1)));
        page.drawText(text, { ...at(1, h * 0.24), size, font, color: INK, rotate });
      }
    }
  }
}

// The contract with whatever has been signed so far.
export async function currentPdf(original, record, images) {
  const doc = await PDFDocument.load(original, { updateMetadata: false });
  await stamp(doc, record, images);
  return Buffer.from(await doc.save());
}

const ROLE = { sent: 'Sent for signature', opened: 'Email confirmed', signed: 'Signed', completed: 'Completed' };

export async function finishedPdf(original, record, images) {
  const doc = await PDFDocument.load(original, { updateMetadata: false });
  await stamp(doc, record, images);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const grey = rgb(0.38, 0.41, 0.46);
  const line = rgb(0.84, 0.86, 0.89);
  const left = 54;
  const width = 612 - left * 2;

  let page = doc.addPage([612, 792]);
  let y = 792 - 60;
  const need = (space) => {
    if (y - space < 48) {
      page = doc.addPage([612, 792]);
      y = 792 - 60;
    }
  };
  const wrap = (text, f, size, max) => {
    const rows = [''];
    for (const word of String(text).split(/\s+/)) {
      let rest = word;
      while (rest) {
        const row = rows[rows.length - 1];
        const next = row ? `${row} ${rest}` : rest;
        if (f.widthOfTextAtSize(next, size) <= max) { rows[rows.length - 1] = next; rest = ''; }
        else if (row) rows.push('');
        else {
          let cut = rest.length;
          while (cut > 1 && f.widthOfTextAtSize(rest.slice(0, cut), size) > max) cut -= 1;
          rows[rows.length - 1] = rest.slice(0, cut);
          rest = rest.slice(cut);
          if (rest) rows.push('');
        }
      }
    }
    return rows;
  };
  const write = (text, { f = font, size = 10, color = INK, x = left, max = width - (x - left), gap = 4 } = {}) => {
    for (const row of wrap(text, f, size, max)) {
      need(size + gap);
      page.drawText(row, { x, y: y - size, size, font: f, color });
      y -= size + gap;
    }
  };
  const rule = () => { need(20); y -= 8; page.drawLine({ start: { x: left, y }, end: { x: left + width, y }, thickness: 0.8, color: line }); y -= 14; };
  const pair = (label, value, f = font) => {
    need(16);
    page.drawText(label, { x: left, y: y - 9.5, size: 9.5, font, color: grey });
    write(value, { f, size: 9.5, x: left + 116 });
  };

  write('Signing record', { f: bold, size: 20, gap: 8 });
  // The Dotted Line party lights, same as images/dotted-line.svg.
  const lights = [[255, 201, 60], [255, 122, 89], [255, 95, 162], [167, 139, 250], [76, 195, 255], [61, 220, 151]];
  for (let i = 0; i < 13; i += 1) {
    page.drawCircle({
      x: left + 3 + i * 10, y: y - 2 - 5 * Math.abs(Math.sin((Math.PI * i) / 4)), size: i % 4 ? 2.4 : 3.1,
      color: rgb(...lights[i % 6].map((c) => c / 255)),
    });
  }
  y -= 16;
  write('Signed with Dotted Line (a Dylan Silver service). This page was added when everyone had signed.', { color: grey });
  rule();
  pair('Contract', record.title);
  pair('Contract ID', record.id, mono);
  pair('Completed', longTime(record.completedAt));
  pair('Original file', record.fileName);
  pair('Fingerprint', record.sha256, mono);
  write('SHA-256 of the original PDF. If even one letter of the original is changed, its fingerprint no longer matches.', { size: 8.5, color: grey, x: left + 116 });

  for (const role of ['owner', 'other']) {
    const s = record.signers[role];
    need(190);
    rule();
    write(s.name, { f: bold, size: 13, gap: 6 });
    const png = await doc.embedPng(images[role]);
    const scale = Math.min(190 / png.width, 48 / png.height);
    page.drawImage(png, { x: left, y: y - 52, width: png.width * scale, height: png.height * scale });
    y -= 64;
    pair('Email', `${s.email} (confirmed with a one-time code)`);
    pair('Signed', longTime(s.signedAt));
    pair('Signature', s.method === 'typed' ? `Typed as "${s.typedName}"` : 'Drawn by hand on screen');
    pair('Internet address', s.ip || 'Not available');
    pair('Agreement', s.consentText);
  }

  need(90);
  rule();
  write('History', { f: bold, size: 13, gap: 6 });
  for (const e of record.events.filter((e) => ROLE[e.type])) {
    pair(ROLE[e.type], `${e.who ? `${record.signers[e.who].name}, ` : ''}${longTime(e.at)}`);
  }
  doc.setModificationDate(new Date(record.completedAt));
  return Buffer.from(await doc.save());
}
