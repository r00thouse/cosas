#!/usr/bin/env node
// Copy item photos between the disk backend (PHOTO_DIR) and S3 (S3_* env).
// Run it while the app is stopped, or with the target still empty, because the
// app keeps writing to whatever backend the environment selects.
//
//   npm run migrate-storage -- --to s3 --verify --delete-source
//   npm run migrate-storage -- --to disk
//
// Only names referenced by `item_photos` are copied; orphan files are left for
// the app's own garbage collector. Source objects are deleted only after every
// copy has been verified, so an interrupted run never loses a photo.
import { createHash } from "node:crypto";
import { normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../config.js";
import { openDb } from "../db/index.js";
import { createDiskStorage, createS3Storage } from "../storage.js";

const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

export function parseArgs(argv) {
  const opts = { to: null, from: null, dryRun: false, overwrite: false, verify: false, deleteSource: false, db: null, photoDir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--to") opts.to = argv[++i];
    else if (arg === "--from") opts.from = argv[++i];
    else if (arg === "--db") opts.db = argv[++i];
    else if (arg === "--photo-dir") opts.photoDir = argv[++i];
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--overwrite") opts.overwrite = true;
    else if (arg === "--verify") opts.verify = true;
    else if (arg === "--delete-source") opts.deleteSource = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  return opts;
}

/** Small bounded-concurrency map; photo copies are I/O bound, four is plenty. */
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * @param {object} cfg  loadConfig() result (env-derived)
 * @param {object} opts parseArgs() result
 * @param {object} [deps] { db, log } for tests
 */
export async function migrateStorage(cfg, opts, deps = {}) {
  const log = deps.log || ((line) => console.log(line));
  const to = opts.to;
  if (to !== "disk" && to !== "s3") throw new Error("--to must be `disk` or `s3`");
  const from = opts.from || (to === "s3" ? "disk" : "s3");
  if (from !== "disk" && from !== "s3") throw new Error("--from must be `disk` or `s3`");
  if (from === to) throw new Error(`source and target are both ${to}`);

  const disk = () => createDiskStorage(opts.photoDir || cfg.photoDir);
  const s3 = () => {
    if (!cfg.s3) throw new Error("S3 is not configured: set S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY");
    return createS3Storage(cfg.s3);
  };
  const source = from === "s3" ? s3() : disk();
  const target = to === "s3" ? s3() : disk();

  const ownDb = !deps.db;
  const db = deps.db || openDb(opts.db || cfg.dbPath);
  let names;
  try {
    names = db.prepare("SELECT name FROM item_photos ORDER BY item_id, position, id").all().map((r) => r.name);
  } finally {
    if (ownDb) db.close();
  }

  const stats = { total: names.length, copied: 0, skipped: 0, missing: 0, failed: 0, deleted: 0, bytes: 0 };
  const failures = [];
  const verified = [];

  log(`migrating ${names.length} photo(s): ${source.kind} -> ${target.kind}`);
  log(`  source: ${JSON.stringify(source.describe)}`);
  log(`  target: ${JSON.stringify(target.describe)}`);

  await pool(names, 4, async (name) => {
    try {
      const exists = await target.exists(name);
      if (exists && !opts.overwrite) {
        if (opts.verify || opts.deleteSource) {
          const [a, b] = await Promise.all([source.read(name), target.read(name)]);
          if (!a || !b || md5(a.bytes) !== md5(b.bytes)) {
            stats.failed += 1;
            failures.push(`${name}: target exists but differs (use --overwrite)`);
            return;
          }
          verified.push(name);
        }
        stats.skipped += 1;
        return;
      }
      if (opts.dryRun) {
        const present = await source.exists(name);
        if (!present) {
          stats.missing += 1;
          failures.push(`${name}: missing in source`);
        } else {
          stats.copied += 1;
        }
        return;
      }
      const obj = await source.read(name);
      if (!obj) {
        stats.missing += 1;
        failures.push(`${name}: missing in source`);
        return;
      }
      const sum = md5(obj.bytes);
      const put = await target.putNamed(name, obj.bytes);
      let ok = !put.etag || put.etag === sum;
      if (!ok || opts.verify || opts.deleteSource) {
        const back = await target.read(name);
        ok = Boolean(back) && md5(back.bytes) === sum;
      }
      if (!ok) {
        stats.failed += 1;
        failures.push(`${name}: target bytes do not match source`);
        return;
      }
      stats.copied += 1;
      stats.bytes += obj.bytes.length;
      verified.push(name);
    } catch (err) {
      stats.failed += 1;
      failures.push(`${name}: ${String((err && err.message) || err)}`);
    }
  });

  // Delete only when the whole copy verified; a single failure keeps the source intact.
  if (opts.deleteSource && !opts.dryRun && stats.failed === 0 && stats.missing === 0) {
    await pool(verified, 4, async (name) => {
      try {
        await source.remove(name);
        // `remove()` is best-effort in the app (a failed delete must not 500 a page),
        // so confirm the source object is really gone before counting it.
        if (await source.exists(name)) throw new Error("source object still exists");
        stats.deleted += 1;
      } catch (err) {
        stats.failed += 1;
        failures.push(`${name}: copied but source delete failed: ${String((err && err.message) || err)}`);
      }
    });
  }

  for (const line of failures.slice(0, 20)) log(`  ! ${line}`);
  if (failures.length > 20) log(`  ! … and ${failures.length - 20} more`);
  log(
    `${opts.dryRun ? "would copy" : "copied"} ${stats.copied}, skipped ${stats.skipped}, missing ${stats.missing}, ` +
      `failed ${stats.failed}${opts.deleteSource ? `, deleted ${stats.deleted}` : ""}` +
      `${stats.bytes ? `, ${(stats.bytes / (1024 * 1024)).toFixed(1)} MB` : ""}`,
  );
  return stats;
}

function usage() {
  return `Usage: npm run migrate-storage -- --to disk|s3 [options]

  --to disk|s3      target backend (required)
  --from disk|s3    source backend (default: the opposite of --to)
  --dry-run         report what would happen, write nothing
  --overwrite       replace objects that already exist in the target
  --verify          read every target object back and compare checksums
  --delete-source   delete source objects after every copy verified
  --db PATH         database to read photo names from (default: DB_PATH)
  --photo-dir PATH  disk backend directory (default: PHOTO_DIR)`;
}

if (process.argv[1] && normalize(process.argv[1]) === normalize(fileURLToPath(import.meta.url))) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(usage());
      process.exit(0);
    }
    if (!opts.to) {
      console.log(usage());
      process.exit(2);
    }
    const cfg = loadConfig();
    if (opts.db) cfg.dbPath = opts.db;
    if (opts.photoDir) cfg.photoDir = opts.photoDir;
    const stats = await migrateStorage(cfg, opts);
    process.exit(stats.failed || stats.missing ? 1 : 0);
  } catch (err) {
    console.error(`migrate-storage: ${String((err && err.message) || err)}`);
    process.exit(1);
  }
}
