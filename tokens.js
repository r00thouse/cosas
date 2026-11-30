// API tokens (SPEC.md §8.13). A token looks like `cosas_<43 base64url chars>`; the
// database keeps only a short prefix (for indexed lookup and display) and the SHA-256
// of the whole token, so a database copy does not reveal usable credentials.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { nowIso } from "./store.js";

export const TOKEN_LABEL = "cosas_";
/** How much of the token is stored in clear: enough to tell tokens apart in a list. */
export const PREFIX_LEN = TOKEN_LABEL.length + 8;
export const SCOPES = ["read", "write", "kiosk"];

export const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex");

/** A fresh token and the two values worth keeping. The raw token is never stored. */
export function newToken() {
  const token = TOKEN_LABEL + randomBytes(32).toString("base64url");
  return { token, prefix: token.slice(0, PREFIX_LEN), hash: hashToken(token) };
}

/** `Authorization: Bearer <token>` → the token, or null. */
export function bearerOf(headers) {
  const raw = String((headers && headers.authorization) || "").trim();
  const m = /^Bearer\s+(\S+)$/i.exec(raw);
  return m ? m[1] : null;
}

/**
 * Token storage. `find(raw)` resolves a bearer token to a principal
 * `{id, name, scope, role}` (role is the session role the token acts as) and stamps
 * `last_used_at`. Anything unknown, malformed or revoked resolves to null.
 */
export function createTokens(db) {
  const stmt = {
    byPrefix: db.prepare("SELECT * FROM api_tokens WHERE prefix = ?"),
    list: db.prepare("SELECT * FROM api_tokens ORDER BY id DESC"),
    byId: db.prepare("SELECT * FROM api_tokens WHERE id = ?"),
    insert: db.prepare(
      "INSERT INTO api_tokens (name, prefix, hash, scope, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    touch: db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?"),
    revoke: db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"),
  };

  function find(raw) {
    if (typeof raw !== "string" || !raw.startsWith(TOKEN_LABEL) || raw.length > 200) return null;
    const row = stmt.byPrefix.get(raw.slice(0, PREFIX_LEN));
    if (!row || row.revoked_at) return null;
    const got = Buffer.from(hashToken(raw), "hex");
    const want = Buffer.from(row.hash, "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    // One update per request is cheap and makes "last used" honest for a small tool.
    stmt.touch.run(nowIso(), row.id);
    // `kiosk` is deliberately not a session role: it can only reach the two lease
    // endpoints, which check the scope directly (§8.14). It gets `member` so nothing
    // that merely asks for a signed-in reader treats a tablet as an admin.
    return { id: row.id, name: row.name, scope: row.scope, role: row.scope === "write" ? "admin" : "member" };
  }

  function create({ name, scope, actor }) {
    const fresh = newToken();
    const r = stmt.insert.run(String(name), fresh.prefix, fresh.hash, scope, String(actor), nowIso());
    return { row: stmt.byId.get(Number(r.lastInsertRowid)), token: fresh.token };
  }

  /** Soft revoke; returns the updated row or undefined for an unknown id. */
  function revoke(id) {
    stmt.revoke.run(nowIso(), Number(id));
    return stmt.byId.get(Number(id));
  }

  return { find, create, revoke, list: () => stmt.list.all(), byId: (id) => stmt.byId.get(Number(id)) };
}
