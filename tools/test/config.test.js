import test from "node:test";
import assert from "node:assert/strict";
import { isAbsolute, resolve } from "node:path";

import { loadConfig } from "../../config.js";

test("storage paths are absolute, relative values resolve against the cwd", () => {
  const cfg = loadConfig({ DB_PATH: "./data/cosas.db", PHOTO_DIR: "./photos" });
  assert.equal(cfg.dbPath, resolve("data/cosas.db"));
  assert.equal(cfg.photoDir, resolve("photos"));
  assert.ok(isAbsolute(cfg.dbPath) && isAbsolute(cfg.photoDir));
});

test("photo dir defaults next to the database", () => {
  const cfg = loadConfig({ DB_PATH: "/data/cosas.db" });
  assert.equal(cfg.dbPath, "/data/cosas.db");
  assert.equal(cfg.photoDir, "/data/photos");
});

test("a relative PHOTO_DIR is never left ambiguous", () => {
  // The incident this guards: PHOTO_DIR=./photos inside the container meant
  // /app/photos, outside the /photos mount, so the files vanished on recreate
  // while the rows survived. Boot logs the resolved path, so it must be absolute.
  const cfg = loadConfig({ PHOTO_DIR: "./photos" });
  assert.notEqual(cfg.photoDir, "./photos");
  assert.equal(cfg.photoDir, resolve("photos"));
});

test("S3 is off unless S3_BUCKET is set", () => {
  assert.equal(loadConfig({}).s3, null);
  assert.equal(loadConfig({ S3_ENDPOINT: "https://s3.example.org" }).s3, null);
});

test("S3 defaults target AWS, private path-style off", () => {
  const cfg = loadConfig({ S3_BUCKET: "fotos", S3_ACCESS_KEY_ID: "key", S3_SECRET_ACCESS_KEY: "secret" });
  assert.deepEqual(cfg.s3, {
    endpoint: "https://s3.us-east-1.amazonaws.com",
    region: "us-east-1",
    bucket: "fotos",
    accessKeyId: "key",
    secretAccessKey: "secret",
    sessionToken: "",
    prefix: "photos/",
    forcePathStyle: false,
    publicUrl: "",
  });
});

test("a self-hosted endpoint defaults to path-style and normalizes the prefix", () => {
  const cfg = loadConfig({
    S3_BUCKET: " fotos ",
    S3_ENDPOINT: "https://s3.example.org/",
    S3_REGION: "garage",
    S3_ACCESS_KEY_ID: "key",
    S3_SECRET_ACCESS_KEY: "secret",
    S3_SESSION_TOKEN: "token",
    S3_PREFIX: "/inventory/photos",
  });
  assert.equal(cfg.s3.endpoint, "https://s3.example.org");
  assert.equal(cfg.s3.bucket, "fotos");
  assert.equal(cfg.s3.region, "garage");
  assert.equal(cfg.s3.sessionToken, "token");
  assert.equal(cfg.s3.prefix, "inventory/photos/");
  assert.equal(cfg.s3.forcePathStyle, true);
});

test("S3_PUBLIC_URL is optional, normalized, and must be http(s)", () => {
  const base = { S3_BUCKET: "fotos", S3_ACCESS_KEY_ID: "key", S3_SECRET_ACCESS_KEY: "secret" };
  assert.equal(loadConfig({ ...base, S3_PUBLIC_URL: "https://cdn.example.org/" }).s3.publicUrl, "https://cdn.example.org");
  assert.equal(loadConfig(base).s3.publicUrl, "");
  assert.throws(() => loadConfig({ ...base, S3_PUBLIC_URL: "cdn.example.org" }), /S3_PUBLIC_URL.*absolute http/);
  assert.throws(() => loadConfig({ ...base, S3_PUBLIC_URL: "ftp://cdn.example.org" }), /S3_PUBLIC_URL.*absolute http/);
  assert.throws(() => loadConfig({ S3_PUBLIC_URL: "https://cdn.example.org" }), /S3_PUBLIC_URL is set but S3_BUCKET/);
});

test("S3_FORCE_PATH_STYLE overrides the endpoint default", () => {
  const base = { S3_BUCKET: "fotos", S3_ACCESS_KEY_ID: "key", S3_SECRET_ACCESS_KEY: "secret" };
  assert.equal(loadConfig({ ...base, S3_FORCE_PATH_STYLE: "1" }).s3.forcePathStyle, true);
  assert.equal(
    loadConfig({ ...base, S3_ENDPOINT: "https://s3.example.org", S3_FORCE_PATH_STYLE: "0" }).s3.forcePathStyle,
    false,
  );
});

test("S3 config rejects missing credentials and bad endpoints", () => {
  assert.throws(() => loadConfig({ S3_BUCKET: "fotos" }), /S3_ACCESS_KEY_ID/);
  assert.throws(
    () => loadConfig({ S3_BUCKET: "fotos", S3_ACCESS_KEY_ID: "key", S3_SECRET_ACCESS_KEY: "secret", S3_ENDPOINT: "s3.example.org" }),
    /absolute http/,
  );
  assert.throws(
    () =>
      loadConfig({
        S3_BUCKET: "fotos",
        S3_ACCESS_KEY_ID: "key",
        S3_SECRET_ACCESS_KEY: "secret",
        S3_ENDPOINT: "ftp://s3.example.org",
      }),
    /absolute http/,
  );
});
