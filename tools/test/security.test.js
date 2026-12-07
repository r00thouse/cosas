// The public photo URL is a different origin, so the CSP must allow exactly that
// origin (§5.2, §8.8). Without it the browser blocks every direct photo.
import { test } from "node:test";
import assert from "node:assert/strict";

import { contentSecurityPolicy } from "../../server.js";

test("CSP keeps images self-only when photos are app-proxied", () => {
  const csp = contentSecurityPolicy({ s3: null });
  assert.match(csp, /img-src 'self' data: blob:;/);
  assert.doesNotMatch(csp, /img-src[^;]*https?:/);
});

test("CSP allows the configured public photo origin, not the whole URL", () => {
  const csp = contentSecurityPolicy({ s3: { publicUrl: "https://cdn.example.org/bucket" } });
  assert.match(csp, /img-src 'self' data: blob: https:\/\/cdn\.example\.org;/);
  assert.doesNotMatch(csp, /\/bucket/);
});
