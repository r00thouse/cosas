// Photo storage backends (SPEC.md §8.8). The `item_photos` table stores a name,
// never bytes; this module turns that name into bytes on disk or in an S3 bucket.
// Both backends expose the same small surface so server.js and api.js never know
// which one is configured.
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

import { photoName, photoInfo, photoFile, savePhoto, removePhoto, missingPhotos, filesOnDisk, collectGarbage } from "./photos.js";
import { createS3Client, encodeKey } from "./s3.js";

const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

/** Pick the backend from config: `cfg.s3` set means S3, otherwise PHOTO_DIR. */
export function createStorage(cfg, log = () => {}) {
  return cfg.s3 ? createS3Storage(cfg.s3, log) : createDiskStorage(cfg.photoDir);
}

/** Local files next to the database; the original backend, kept as the default. */
export function createDiskStorage(dir) {
  async function read(name) {
    const f = photoFile(dir, name);
    if (!f) return null;
    try {
      return { bytes: await readFile(f.path), mime: f.mime };
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      throw err;
    }
  }

  return {
    kind: "disk",
    describe: { backend: "disk", dir },
    url() {
      return null;
    },
    async save(itemId, bytes, ext) {
      return savePhoto(dir, itemId, bytes, ext);
    },
    async remove(name) {
      await removePhoto(dir, name);
    },
    read,
    getNamed: read,
    async exists(name) {
      const f = photoFile(dir, name);
      if (!f) return false;
      try {
        await access(f.path);
        return true;
      } catch {
        return false;
      }
    },
    async missing(names) {
      return missingPhotos(dir, names);
    },
    async list() {
      return filesOnDisk(dir);
    },
    async collectGarbage(keep) {
      return collectGarbage(dir, keep);
    },
    async putNamed(name, bytes) {
      const f = photoFile(dir, name);
      if (!f) throw new Error(`not a photo name: ${name}`);
      await mkdir(dir, { recursive: true });
      await writeFile(f.path, bytes, { mode: 0o600 });
      return { etag: md5(bytes) };
    },
  };
}

/**
 * S3-backed photos. The bucket is private by default and the app is the reader:
 * `GET /photo/:code/:photo` streams the bytes, so permissions and cache headers do
 * not change when the backend does. Setting `S3_PUBLIC_URL` (Garage's web endpoint,
 * a bucket website, a CDN) makes `url(name)` return a direct public URL instead.
 * Object key = `S3_PREFIX` + photo name.
 */
export function createS3Storage(s3cfg, log = () => {}) {
  const client = createS3Client(s3cfg);
  const keyOf = (name) => `${s3cfg.prefix}${name}`;
  // Every list page asks whether the photos it renders still exist. Listing the
  // whole prefix per request is the one S3 operation that gets slower as the bucket
  // grows, so keep the name set briefly and drop it on every write.
  const LIST_TTL_MS = 15_000;
  let cachedNames = null;
  let cachedAt = 0;

  async function listNames(fresh = false) {
    if (!fresh && cachedNames && Date.now() - cachedAt < LIST_TTL_MS) return cachedNames;
    const names = new Set();
    for (const key of await client.listObjects(s3cfg.prefix)) {
      if (!key.startsWith(s3cfg.prefix)) continue;
      const name = key.slice(s3cfg.prefix.length);
      if (photoInfo(name)) names.add(name);
    }
    cachedNames = names;
    cachedAt = Date.now();
    return names;
  }

  async function read(name) {
    const info = photoInfo(name);
    if (!info) return null;
    const obj = await client.getObject(keyOf(name));
    return obj ? { bytes: obj.bytes, mime: info.mime } : null;
  }

  return {
    kind: "s3",
    describe: {
      backend: "s3",
      endpoint: s3cfg.endpoint,
      bucket: s3cfg.bucket,
      prefix: s3cfg.prefix,
      path_style: s3cfg.forcePathStyle,
      public_url: s3cfg.publicUrl || null,
    },
    url(name) {
      if (!s3cfg.publicUrl || !photoInfo(name)) return null;
      return `${s3cfg.publicUrl}/${encodeKey(keyOf(name))}`;
    },
    async save(itemId, bytes, ext) {
      const name = photoName(itemId, ext);
      await client.putObject(keyOf(name), bytes, photoInfo(name).mime);
      cachedNames = null;
      return name;
    },
    async remove(name) {
      if (!photoInfo(name)) return;
      try {
        await client.deleteObject(keyOf(name));
        cachedNames = null;
      } catch (err) {
        // The row is already gone; a failed delete must not turn a 302 into a 500.
        log("warn", "photo.s3_delete_failed", { name, error: String(err && err.message) });
      }
    },
    read,
    getNamed: read,
    async exists(name) {
      return photoInfo(name) ? Boolean(await client.headObject(keyOf(name))) : false;
    },
    async missing(names) {
      if (!names.length) return [];
      const present = await listNames();
      return names.filter((name) => photoInfo(name) && !present.has(name));
    },
    async list() {
      return listNames();
    },
    async collectGarbage(keep) {
      const live = new Set(keep);
      const present = await listNames(true);
      let removed = 0;
      for (const name of present) {
        if (live.has(name)) continue;
        try {
          await client.deleteObject(keyOf(name));
          removed += 1;
        } catch (err) {
          log("warn", "photo.s3_delete_failed", { name, error: String(err && err.message) });
        }
      }
      if (removed) cachedNames = null;
      return removed;
    },
    async putNamed(name, bytes) {
      const info = photoInfo(name);
      if (!info) throw new Error(`not a photo name: ${name}`);
      const put = await client.putObject(keyOf(name), bytes, info.mime);
      cachedNames = null;
      return put;
    },
  };
}
