// API tokens (SPEC.md §8.13): the database must never hold anything that can be
// replayed. These checks pin that, plus the exact wire format clients depend on.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/index.js";
import { TOKEN_LABEL, PREFIX_LEN, SCOPES, hashToken, newToken, bearerOf, createTokens } from "../../tokens.js";

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "cosas-tokens-"));
  const db = openDb(join(dir, "t.db"));
  return { db, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a token is cosas_ + 43 base64url chars, and only its prefix and hash are kept", () => {
  const { token, prefix, hash } = newToken();
  assert.ok(token.startsWith(TOKEN_LABEL), `starts with ${TOKEN_LABEL}`);
  assert.match(token.slice(TOKEN_LABEL.length), /^[A-Za-z0-9_-]{43}$/, "32 random bytes as base64url");
  assert.equal(prefix, token.slice(0, PREFIX_LEN));
  assert.equal(prefix.length, TOKEN_LABEL.length + 8);
  assert.equal(hash, hashToken(token));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(newToken().token === token, false, "every token is unique");
});

test("bearerOf reads only a well-formed Bearer header", () => {
  assert.equal(bearerOf({ authorization: "Bearer cosas_abc" }), "cosas_abc");
  assert.equal(bearerOf({ authorization: "bearer cosas_abc" }), "cosas_abc", "scheme is case-insensitive");
  assert.equal(bearerOf({ authorization: "  Bearer   cosas_abc  " }), "cosas_abc");
  assert.equal(bearerOf({ authorization: "Basic dXNlcjpwYXNz" }), null);
  assert.equal(bearerOf({ authorization: "Bearer" }), null);
  assert.equal(bearerOf({ authorization: "Bearer a b" }), null);
  assert.equal(bearerOf({}), null);
  assert.equal(bearerOf(null), null);
});

test("an unknown token does not resolve, and the row keeps no plaintext", () => {
  const { db, done } = freshDb();
  try {
    const tokens = createTokens(db);
    assert.equal(tokens.find("cosas_nope"), null);
    assert.equal(tokens.find(""), null);
    assert.equal(tokens.find(null), null);
    const made = tokens.create({ name: "printer", scope: "read", actor: "kanidm-admin" });
    const row = db.prepare("SELECT * FROM api_tokens WHERE id = ?").get(made.row.id);
    assert.equal(row.prefix, made.token.slice(0, PREFIX_LEN));
    assert.equal(row.hash, hashToken(made.token));
    assert.equal(row.scope, "read");
    assert.equal(row.created_by, "kanidm-admin");
    assert.equal(row.revoked_at, null);
    assert.ok(!JSON.stringify({ ...row }).includes(made.token), "the raw token is not in the row");
  } finally {
    done();
  }
});

test("read tokens act as members, write tokens as admins, and last_used_at is stamped", () => {
  const { db, done } = freshDb();
  try {
    const tokens = createTokens(db);
    const read = tokens.create({ name: "site", scope: "read", actor: "a" });
    const write = tokens.create({ name: "bot", scope: "write", actor: "a" });
    const r = tokens.find(read.token);
    assert.deepEqual({ ...r }, { id: read.row.id, name: "site", scope: "read", role: "member" });
    assert.equal(tokens.find(write.token).role, "admin");
    const stamp = db.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?").get(read.row.id).last_used_at;
    assert.match(stamp, /^\d{4}-\d\d-\d\dT/, "last use is recorded as an ISO instant");
  } finally {
    done();
  }
});

test("a token with the right prefix but the wrong secret does not resolve", () => {
  const { db, done } = freshDb();
  try {
    const tokens = createTokens(db);
    const made = tokens.create({ name: "x", scope: "read", actor: "a" });
    const forged = made.token.slice(0, -1) + (made.token.endsWith("A") ? "B" : "A");
    assert.equal(tokens.find(forged), null, "same prefix, different hash");
    assert.ok(tokens.find(made.token), "and the real one still works");
  } finally {
    done();
  }
});

test("revoking is immediate, idempotent and keeps the row", () => {
  const { db, done } = freshDb();
  try {
    const tokens = createTokens(db);
    const made = tokens.create({ name: "old", scope: "write", actor: "a" });
    assert.ok(tokens.find(made.token));
    const revoked = tokens.revoke(made.row.id);
    assert.ok(revoked.revoked_at, "stamped, not deleted");
    assert.equal(tokens.find(made.token), null, "a revoked token stops working at once");
    assert.equal(tokens.list().length, 1, "history stays visible");
    const again = tokens.revoke(made.row.id);
    assert.equal(again.revoked_at, revoked.revoked_at, "revoking twice does not move the timestamp");
    assert.equal(tokens.revoke(999999), undefined, "unknown ids are reported, not thrown");
  } finally {
    done();
  }
});

test("only read, write and kiosk are valid scopes, and the table enforces it", () => {
  assert.deepEqual(SCOPES, ["read", "write", "kiosk"]);
  const { db, done } = freshDb();
  try {
    assert.throws(
      () => db.prepare("INSERT INTO api_tokens (name, prefix, hash, scope, created_by, created_at) VALUES ('x','p','h','admin','a','2026-01-01T00:00:00.000Z')").run(),
      /CHECK constraint failed/,
    );
    db.prepare("INSERT INTO api_tokens (name, prefix, hash, scope, created_by, created_at) VALUES ('k','kp','kh','kiosk','a','2026-01-01T00:00:00.000Z')").run();
    const tokens = createTokens(db);
    const kiosk = tokens.list().find((t) => t.scope === "kiosk");
    assert.equal(kiosk.scope, "kiosk", "the tablet scope is stored as given");
    assert.equal("role" in kiosk, false, "the row shape stays a database row");
  } finally {
    done();
  }
});

test("prefixes are unique, so an insert collision is a hard error", () => {
  const { db, done } = freshDb();
  try {
    const tokens = createTokens(db);
    const made = tokens.create({ name: "one", scope: "read", actor: "a" });
    assert.throws(
      () => db.prepare("INSERT INTO api_tokens (name, prefix, hash, scope, created_by, created_at) VALUES ('two', ?, 'h', 'read', 'a', '2026-01-01T00:00:00.000Z')").run(made.row.prefix),
      /UNIQUE constraint failed/,
    );
  } finally {
    done();
  }
});
