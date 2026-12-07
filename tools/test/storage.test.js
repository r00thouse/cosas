import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { amzDate, canonicalQuery, createS3Client, uriEncode } from "../../s3.js";
import { createDiskStorage, createS3Storage } from "../../storage.js";
import { photoName } from "../../photos.js";
import { openDb } from "../../db/index.js";
import { migrateStorage } from "../migrate-storage.js";

const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

const xmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Tiny in-memory S3: enough of PUT/GET/HEAD/DELETE/ListObjectsV2 for these tests. */
async function fakeS3({ failDelete = false } = {}) {
  const objects = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://fake");
    const raw = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    const [bucket, ...rest] = raw.split("/");
    const key = rest.join("/");
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const reply = (status, headers = {}, payload = "") => {
      res.writeHead(status, headers);
      res.end(payload);
    };
    if (bucket !== "fotos") return reply(404);
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") || "";
      const contents = [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((k) => `<Contents><Key>${xmlEscape(k)}</Key><Size>${objects.get(k).length}</Size></Contents>`)
        .join("");
      return reply(
        200,
        { "content-type": "application/xml" },
        `<?xml version="1.0"?><ListBucketResult>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`,
      );
    }
    if (!key) return reply(404);
    if (req.method === "PUT") {
      objects.set(key, body);
      return reply(200, { etag: `"${md5(body)}"` });
    }
    if (req.method === "GET") {
      const obj = objects.get(key);
      if (!obj) return reply(404);
      return reply(200, { "content-type": "application/octet-stream", etag: `"${md5(obj)}"` }, obj);
    }
    if (req.method === "HEAD") {
      const obj = objects.get(key);
      if (!obj) return reply(404);
      return reply(200, { "content-length": String(obj.length), etag: `"${md5(obj)}"` });
    }
    if (req.method === "DELETE") {
      if (failDelete) return reply(500, {}, "<Error><Code>InternalError</Code></Error>");
      objects.delete(key);
      return reply(204);
    }
    return reply(405);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    objects,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const s3cfg = (url) => ({
  endpoint: url,
  region: "us-east-1",
  bucket: "fotos",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "SECRETEXAMPLE",
  sessionToken: "",
  prefix: "photos/",
  forcePathStyle: true,
  publicUrl: "",
});

test("SigV4 helpers follow the spec's escaping and date formats", () => {
  assert.equal(amzDate(new Date("2013-05-24T00:00:00.000Z")), "20130524T000000Z");
  assert.equal(uriEncode("a b/c"), "a%20b%2Fc");
  assert.equal(uriEncode("ü!"), "%C3%BC%21");
  assert.equal(canonicalQuery({ b: "2", a: "1", skip: undefined }), "a=1&b=2");
});

test("SigV4 matches AWS's published GET-object example", async () => {
  const client = createS3Client({
    endpoint: "https://s3.amazonaws.com",
    bucket: "examplebucket",
    region: "us-east-1",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    forcePathStyle: false,
    now: () => new Date("2013-05-24T00:00:00Z"),
  });
  const realFetch = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), headers: init.headers };
    return new Response(Buffer.alloc(0), { status: 200 });
  };
  try {
    await client.getObject("test.txt", { headers: { range: "bytes=0-9" } });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(seen.url, "https://examplebucket.s3.amazonaws.com/test.txt");
  assert.equal(
    seen.headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
      "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
      "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});

test("S3 client signs and round-trips objects path-style", async () => {
  const fake = await fakeS3();
  try {
    const client = createS3Client({ ...s3cfg(fake.url), now: () => new Date("2026-12-07T11:17:00Z") });
    const put = await client.putObject("photos/1-abcdef012345.jpg", JPEG, "image/jpeg");
    assert.equal(put.etag, md5(JPEG));
    assert.equal(fake.objects.get("photos/1-abcdef012345.jpg").toString("hex"), JPEG.toString("hex"));

    const signed = fake.requests.find((r) => r.method === "PUT");
    assert.match(signed.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261207\/us-east-1\/s3\/aws4_request, /);
    assert.match(signed.headers.authorization, /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date/);
    assert.equal(signed.headers["x-amz-content-sha256"], sha256(JPEG));
    assert.equal(signed.headers["x-amz-date"], "20261207T111700Z");

    const got = await client.getObject("photos/1-abcdef012345.jpg");
    assert.equal(got.bytes.toString("hex"), JPEG.toString("hex"));
    assert.equal((await client.headObject("photos/1-abcdef012345.jpg")).size, JPEG.length);
    assert.deepEqual(await client.listObjects("photos/"), ["photos/1-abcdef012345.jpg"]);
    assert.equal(await client.getObject("photos/missing.jpg"), null);
    assert.equal(await client.deleteObject("photos/1-abcdef012345.jpg"), true);
    assert.equal(await client.getObject("photos/1-abcdef012345.jpg"), null);
  } finally {
    await fake.close();
  }
});

test("S3 storage saves, reads, lists, reports missing and collects garbage", async () => {
  const fake = await fakeS3();
  try {
    const storage = createS3Storage(s3cfg(fake.url));
    const name = await storage.save(7, JPEG, "jpg");
    assert.match(name, /^7-[0-9a-f]{12}\.jpg$/);

    const got = await storage.read(name);
    assert.equal(got.mime, "image/jpeg");
    assert.equal(got.bytes.toString("hex"), JPEG.toString("hex"));
    assert.equal(await storage.exists(name), true);
    assert.deepEqual([...(await storage.list())], [name]);

    const absent = photoName(8, "png");
    assert.deepEqual(await storage.missing([name, absent]), [absent]);

    const orphan = photoName(9, "webp");
    await storage.putNamed(orphan, JPEG);
    assert.equal(await storage.collectGarbage(new Set([name])), 1);
    assert.equal(await storage.exists(orphan), false);

    await storage.remove(name);
    assert.equal(await storage.exists(name), false);
    await storage.remove("not-a-photo.jpg"); // invalid names are a no-op
    assert.equal(await storage.read("not-a-photo.jpg"), null);
  } finally {
    await fake.close();
  }
});

test("S3 public URLs point at the configured base and keep the prefix", () => {
  const name = "12-abcdef012345.jpg";
  const privateStorage = createS3Storage(s3cfg("https://s3.example.org"));
  assert.equal(privateStorage.url(name), null);

  const publicStorage = createS3Storage({
    ...s3cfg("https://s3.example.org"),
    publicUrl: "https://cdn.example.org",
  });
  assert.equal(publicStorage.url(name), "https://cdn.example.org/photos/12-abcdef012345.jpg");
  assert.equal(publicStorage.url("not-a-photo.jpg"), null);
  assert.equal(createDiskStorage("/tmp").url(name), null);
});

test("disk storage keeps the original file layout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cosas-disk-"));
  try {
    const storage = createDiskStorage(dir);
    const name = await storage.save(3, JPEG, "jpg");
    assert.match(name, /^3-[0-9a-f]{12}\.jpg$/);
    assert.equal((await readFile(join(dir, name))).toString("hex"), JPEG.toString("hex"));
    const got = await storage.read(name);
    assert.equal(got.mime, "image/jpeg");
    assert.equal(await storage.exists(name), true);
    assert.deepEqual([...(await storage.list())], [name]);
    const absent = photoName(4, "png");
    assert.deepEqual(await storage.missing([name, absent]), [absent]);
    await storage.remove(name);
    assert.equal(await storage.exists(name), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function seedDb(name) {
  const db = openDb(":memory:");
  const now = new Date().toISOString();
  db.prepare("INSERT INTO items (code, code_seq, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "0123456789ABCDEF",
    1,
    now,
    now,
  );
  const { id } = db.prepare("SELECT id FROM items").get();
  db.prepare("INSERT INTO item_photos (item_id, name, created_at, position) VALUES (?, ?, ?, ?)").run(id, name, now, 1);
  return db;
}

test("migration copies disk -> S3, verifies, and can delete the source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cosas-from-"));
  const backDir = await mkdtemp(join(tmpdir(), "cosas-back-"));
  const fake = await fakeS3();
  const name = photoName(1, "jpg");
  const db = seedDb(name);
  try {
    await createDiskStorage(dir).putNamed(name, JPEG);
    const cfg = { photoDir: dir, s3: s3cfg(fake.url) };

    const dry = await migrateStorage(cfg, { to: "s3", dryRun: true }, { db, log: () => {} });
    assert.equal(dry.copied, 1);
    assert.equal(fake.objects.size, 0);

    const up = await migrateStorage(cfg, { to: "s3", verify: true }, { db, log: () => {} });
    assert.equal(up.copied, 1);
    assert.equal(up.failed, 0);
    assert.equal(fake.objects.get(`photos/${name}`).toString("hex"), JPEG.toString("hex"));

    const again = await migrateStorage(cfg, { to: "s3", verify: true }, { db, log: () => {} });
    assert.equal(again.skipped, 1);
    assert.equal(again.copied, 0);

    const down = await migrateStorage(
      { photoDir: backDir, s3: s3cfg(fake.url) },
      { to: "disk", from: "s3", verify: true, deleteSource: true },
      { db, log: () => {} },
    );
    assert.equal(down.copied, 1);
    assert.equal(down.deleted, 1);
    assert.equal(fake.objects.has(`photos/${name}`), false);
    assert.equal((await readFile(join(backDir, name))).toString("hex"), JPEG.toString("hex"));
  } finally {
    db.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
    await rm(backDir, { recursive: true, force: true });
  }
});

test("migration keeps the source when its delete fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cosas-nodelete-"));
  const fake = await fakeS3({ failDelete: true });
  const name = photoName(2, "png");
  const db = seedDb(name);
  try {
    await createS3Storage(s3cfg(fake.url)).putNamed(name, JPEG);
    const res = await migrateStorage(
      { photoDir: dir, s3: s3cfg(fake.url) },
      { to: "disk", from: "s3", deleteSource: true },
      { db, log: () => {} },
    );
    assert.equal(res.copied, 1);
    assert.equal(res.deleted, 0);
    assert.equal(res.failed, 1);
    assert.equal((await readFile(join(dir, name))).toString("hex"), JPEG.toString("hex"));
  } finally {
    db.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("migration refuses to copy onto itself", async () => {
  const db = openDb(":memory:");
  try {
    await assert.rejects(
      migrateStorage({ photoDir: "/tmp", s3: null }, { to: "disk", from: "disk" }, { db, log: () => {} }),
      /both disk/,
    );
    await assert.rejects(migrateStorage({ photoDir: "/tmp", s3: null }, { to: "tape" }, { db, log: () => {} }), /--to/);
  } finally {
    db.close();
  }
});
