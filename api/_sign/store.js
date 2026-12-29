// Private file storage. On Vercel this is a private Blob store. On a Mac, when
// SIGN_DEV_DIR is set, it is a plain folder so tests never touch real storage.
import { mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { put, get, list, del, BlobPreconditionFailedError } from '@vercel/blob';
import { sha256, SignError } from './security.js';

export const isLocal = () => Boolean(process.env.SIGN_DEV_DIR) && !process.env.VERCEL;

class Conflict extends Error {}

// Vercel compresses files over about 1 KB when they are read and marks their
// ETag as weak (W/"..."). Saving only accepts the plain form, so drop the mark.
export const plainEtag = (etag) => String(etag || '').replace(/^W\//, '');

const blob = {
  async read(path) {
    const found = await get(path, { access: 'private', useCache: false });
    if (!found || found.statusCode !== 200) return null;
    const bytes = Buffer.from(await new Response(found.stream).arrayBuffer());
    return { bytes, etag: plainEtag(found.blob.etag) };
  },
  async write(path, bytes, { contentType, etag, overwrite = false }) {
    try {
      await put(path, bytes, {
        access: 'private',
        contentType,
        addRandomSuffix: false,
        ...(etag ? { ifMatch: etag } : { allowOverwrite: overwrite }),
      });
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) throw new Conflict();
      throw error;
    }
  },
  async list(prefix) {
    const paths = [];
    let cursor;
    do {
      const page = await list({ prefix, cursor });
      paths.push(...page.blobs.map((b) => b.pathname));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return paths;
  },
  async remove(paths) {
    if (paths.length) await del(paths);
  },
};

const root = () => join(process.env.SIGN_DEV_DIR, 'files');
let queue = Promise.resolve();
const folder = {
  async read(path) {
    try {
      const bytes = await readFile(join(root(), path));
      return { bytes, etag: sha256(bytes) };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  },
  write(path, bytes, { etag, overwrite = false }) {
    const job = queue.then(async () => {
      const now = await folder.read(path);
      if (etag && now?.etag !== etag) throw new Conflict();
      if (!etag && !overwrite && now) throw new Error(`already exists: ${path}`);
      await mkdir(dirname(join(root(), path)), { recursive: true });
      await writeFile(join(root(), path), bytes);
    });
    queue = job.catch(() => {});
    return job;
  },
  async list(prefix) {
    const names = await readdir(root(), { recursive: true, withFileTypes: true }).catch(() => []);
    return names.filter((n) => n.isFile()).map((n) => relative(root(), join(n.parentPath, n.name))).filter((p) => p.startsWith(prefix));
  },
  async remove(paths) {
    await Promise.all(paths.map((p) => rm(join(root(), p), { force: true })));
  },
};

const driver = () => (isLocal() ? folder : blob);

export const readFileBytes = async (path) => (await driver().read(path))?.bytes || null;
export const writeFileBytes = (path, bytes, contentType, overwrite = false) =>
  driver().write(path, bytes, { contentType, overwrite });

export const recordPath = (id) => `contracts/${id}/record.json`;

export async function readJson(path) {
  const found = await driver().read(path);
  return found ? { data: JSON.parse(found.bytes.toString('utf8')), etag: found.etag } : null;
}

// Read, change, save only if nobody else saved in between; otherwise start over.
export async function changeJson(path, change, { create } = {}) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const found = await readJson(path);
    if (!found && !create) throw new SignError(404, 'That contract was not found.', 'not_found');
    const data = found ? found.data : structuredClone(create);
    const result = await change(data);
    const bytes = Buffer.from(JSON.stringify(data));
    try {
      await driver().write(path, bytes, { contentType: 'application/json', etag: found?.etag });
      return { data, result };
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
      await new Promise((r) => setTimeout(r, 40 + Math.random() * 120 * (attempt + 1)));
    }
  }
  throw new SignError(409, 'Someone else was saving at the same moment. Please try again.', 'busy');
}

export const createRecord = (record) =>
  driver().write(recordPath(record.id), Buffer.from(JSON.stringify(record)), { contentType: 'application/json' });

export async function listRecords() {
  const paths = (await driver().list('contracts/')).filter((p) => p.endsWith('/record.json'));
  const found = await Promise.all(paths.map((p) => readJson(p)));
  return found.filter(Boolean).map((f) => f.data).sort((a, b) => b.createdAt - a.createdAt);
}

export async function removeContract(id) {
  await driver().remove(await driver().list(`contracts/${id}/`));
}
