// Local stand-in for Vercel, for trying the signing pages on this computer.
// Contracts and "emails" go into .sign-dev/. Nothing is uploaded or sent.
//   npm run sign:dev          then open http://localhost:4400/sign/admin
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { extname, join, normalize, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const port = Number(process.env.PORT || 4400);
process.env.SIGN_DEV_DIR ||= join(root, '.sign-dev');
process.env.SIGN_SECRET ||= randomBytes(32).toString('hex');
delete process.env.VERCEL;

const { default: handler } = await import('../../api/sign.js');
const config = JSON.parse(await readFile(join(root, 'vercel.json'), 'utf8'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webp': 'image/webp' };

export const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  try {
    if (url.pathname === '/api/sign') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = new Headers(Object.entries(req.headers).filter(([k]) => k !== 'x-forwarded-for'));
      headers.set('x-forwarded-for', '127.0.0.1');
      const response = await handler.fetch(new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    for (const rule of config.headers) {
      if (new RegExp(`^${rule.source}$`).test(url.pathname)) rule.headers.forEach((h) => res.setHeader(h.key, h.value));
    }
    let path = config.rewrites.find((r) => r.source === url.pathname)?.destination || decodeURIComponent(url.pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = join(root, normalize(path));
    if (!file.startsWith(root) || /\/(\.|node_modules|api|scripts)/.test(file.slice(root.length))) throw new Error('hidden');
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Signing pages: http://localhost:${port}/sign/admin`));
