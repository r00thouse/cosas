// The JSON API (SPEC.md §8.12, `API.md`). Mounted under `/api/v1`; writes and the
// inventory list carry `Authorization: Bearer cosas_…` (or an admin's browser
// session, which is how the token page's own "try it" links work). `GET
// /items/:code` needs no credential and answers the public item shape. Answers are
// JSON except the photo bytes and the CSV export, and errors are always
// `{ "error": { "code", "message", "fields?" } }`.
//
// This module is deliberately self-contained: it owns its JSON parsing, validation
// and error mapping, and never lets an exception escape as HTML. The page routes in
// `server.js` are untouched.
import { parse as parseCode, pretty as prettyCode } from "./code.js";
import { freshCode, MAX_SHEET } from "./codes.js";
import { STATUSES, QTY_MODES, Conflict } from "./store.js";
import { MAX_PHOTO, MAX_PHOTOS, sniff, photoInfo, parseDataUrl } from "./photos.js";
import { createStorage } from "./storage.js";
import { bearerOf, SCOPES, TOKEN_LABEL } from "./tokens.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { clientIp, createLimiter } from "./security.js";
import { dateInZone, parseDateTime } from "./time.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const API_PREFIX = "/api/v1";
const PER_PAGE = 50;
const MAX_PER_PAGE = 200;
const MAX_QTY = 100000;
const MAX_BULK = 500;
// JSON bodies are small except a base64 photo: 8 MB of bytes is ~10.7 MB of text.
const MAX_JSON = 12 * 1024 * 1024;
// First path segments that exist, so anything else is a 404 before auth runs.
const ROOTS = new Set(["", "docs", "openapi.json", "health", "me", "tokens", "bulk", "codes", "export.csv", "items", "leases", "members", "events"]);
// §8.15: a member may borrow for 30 days after their last login. Exactly 30 days
// is already "inactive", hence the strict comparison.
const MEMBER_TTL_MS = 30 * 24 * 3600 * 1000;

/** True while `lastLoginAt` is younger than 30 days; exactly 30 days is already stale. */
export function memberCanBorrow(lastLoginAt, nowMs = Date.now()) {
  return Date.parse(lastLoginAt) > nowMs - MEMBER_TTL_MS;
}

export class ApiError extends Error {
  constructor(status, code, message, fields = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

const fail = (status, code, message, fields) => new ApiError(status, code, message, fields);

/**
 * @param {object} cfg
 * @param {object} deps { db, store, storage, tokens, appTokens, log, sessionOf, readForm, now }
 */
export function createApi(cfg, { db, store, storage: providedStorage, tokens, appTokens = null, log, sessionOf, readForm, now = () => Date.now() }) {
  const storage = providedStorage || createStorage(cfg, log);
  const limit = createLimiter({ limit: 240, windowMs: 60_000, now });
  const corsOrigins = cfg.apiCorsOrigins || [];

  // ------------------------------------------------------------ serialisation

  const stickerUrl = (code) => `${cfg.publicOrigin}/r/${String(code).toLowerCase()}`;
  const appPhotoUrl = (item, id) => `${cfg.publicOrigin}${API_PREFIX}/items/${item.code.toLowerCase()}/photos/${id}`;
  // With S3_PUBLIC_URL, photos live behind the bucket's public endpoint; otherwise
  // the API streams them itself.
  const photoUrl = (item, photo) => storage.url(photo.name) || appPhotoUrl(item, photo.id);

  /**
   * §8.3/§5.4: the fields behind the sticker code and nothing else. A code is a
   * capability to read the public view, not a licence to see serial, model,
   * held_by, thanks_to or notes.
   */
  function publicItemJson(row) {
    return {
      code: row.code,
      code_pretty: prettyCode(row.code),
      sticker_url: stickerUrl(row.code),
      name: row.name,
      category: row.category,
      status: row.status,
      location: row.location,
      qty: row.qty,
      for_sale: row.for_sale === 1,
    };
  }

  function itemJson(row, photoRows = null) {
    if (!row) return null;
    const photos = photoRows === null ? store.photosOf(row.id) : photoRows;
    const head = photos[0] || null;
    return {
      id: row.id,
      code: row.code,
      code_pretty: prettyCode(row.code),
      sticker_url: stickerUrl(row.code),
      name: row.name,
      category: row.category,
      model: row.model,
      serial: row.serial,
      location: row.location,
      status: row.status,
      held_by: row.held_by,
      thanks_to: row.thanks_to,
      for_sale: row.for_sale === 1,
      leaseable: row.leaseable === 1,
      qty_mode: row.qty_mode,
      qty: row.qty,
      notes: row.notes,
      photo_count: photos.length,
      main_photo_url: head ? photoUrl(row, head) : null,
      photos: photos.map((p) => photoJson(row, p)),
      deleted: Boolean(row.deleted_at),
      deleted_at: row.deleted_at || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /** /items/:code/leases — the tablet's two calls live here (§8.14). */
  async function leaseRoutes(req, res, principal, item, seg, m) {
    if (seg.length !== 3) throw fail(404, "not_found", "No such endpoint.");
    if (m === "GET") {
      // The tablet only needs to know what is out right now, so a kiosk token
      // gets no history at all (§8.15). A read token still cannot look.
      if (!canLease(principal)) throw fail(403, "forbidden", "Only an admin or the kiosk can see loans of an item.");
      const open = store.openLeasesOf(item.id).map(leaseJson);
      if (principal.scope === "kiosk") return send(res, 200, { open });
      const history = store.leasesOf(item.id, 50).map(leaseJson);
      return send(res, 200, { open, history });
    }
    if (m === "POST") {
      requireLease(principal);
      const body = await readJson(req);
      const member = leasedMember(body, principal);
      const input = leaseInput(body, principal, member);
      let lease;
      try {
        lease = store.startLease(item.id, {
          qty: input.qty,
          borrower: input.borrower,
          hours: input.hours,
          actor: leaseActor(principal),
          channel: leaseChannel(principal),
          tokenId: principal.kind === "token" ? principal.id : null,
          notes: input.notes,
          memberId: member ? member.id : null,
        });
      } catch (e) {
        if (e instanceof Conflict) throw leaseConflict(e);
        throw e;
      }
      log("info", "lease.start", { id: lease.id, code: lease.code, qty: lease.qty, borrower: lease.borrower, member_id: lease.member_id ?? null, channel: lease.channel, actor: leaseActor(principal), via: "api" });
      return send(res, 201, { lease: leaseJson(lease), item: itemJson(store.itemForScan(lease.code)) }, {
        location: `${API_PREFIX}/leases/${lease.id}`,
      });
    }
    throw fail(405, "method_not_allowed", `${m} is not allowed on this endpoint.`);
  }

  function photoJson(item, photo) {
    return {
      id: photo.id,
      url: photoUrl(item, photo),
      created_at: photo.created_at,
    };
  }

  // ------------------------------------------------------------------ helpers

  /** One exit for every answer: JSON unless the body is a Buffer, plus CORS. */
  function send(res, status, body, headers = {}) {
    const isBuf = Buffer.isBuffer(body);
    const buf = isBuf ? body : Buffer.from(JSON.stringify(body), "utf8");
    const { "content-type": declared, ...rest } = headers;
    const type = declared !== undefined ? declared : isBuf ? "application/octet-stream" : "application/json; charset=utf-8";
    res.writeHead(status, {
      ...(type ? { "content-type": type } : {}),
      "content-length": buf.length,
      "cache-control": "no-store",
      ...corsHeaders(res.__req),
      ...rest,
    });
    res.end(buf);
  }

  function corsHeaders(req) {
    const origin = String(req?.headers?.origin || "");
    if (!origin) return {};
    if (!corsOrigins.length) return {};
    if (!corsOrigins.includes("*") && !corsOrigins.includes(origin)) return {};
    return {
      "access-control-allow-origin": corsOrigins.includes("*") ? "*" : origin,
      "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "600",
      vary: "origin",
    };
  }

  async function readJson(req) {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > MAX_JSON) throw fail(413, "too_large", "The request body is too large.");
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_JSON) throw fail(413, "too_large", "The request body is too large.");
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw fail(400, "bad_request", "Send a JSON object.");
      }
      return value;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw fail(400, "bad_request", "The body is not valid JSON.");
    }
  }

  const text = (v, max) => String(v ?? "").trim().slice(0, max);

  /** Partial item fields -> {values, errors}; `base` holds the current row for PATCH. */
  function itemFields(input, base = null) {
    const src = input && typeof input === "object" ? input : {};
    const has = (k) => Object.prototype.hasOwnProperty.call(src, k);
    const pick = (k, max, fallback) => (has(k) ? text(src[k], max) : (base ? base[k] : fallback));
    const errors = {};
    const name = pick("name", 200, "");
    const category = pick("category", 100, "");
    if (!name) errors.name = "required";
    if (!category) errors.category = "required";

    let status = base ? base.status : "available";
    if (has("status")) {
      if (!STATUSES.includes(src.status)) errors.status = `one of ${STATUSES.join(", ")}`;
      else status = src.status;
    }
    let qtyMode = base ? base.qty_mode : "count";
    if (has("qty_mode")) {
      if (!QTY_MODES.includes(src.qty_mode)) errors.qty_mode = `one of ${QTY_MODES.join(", ")}`;
      else qtyMode = src.qty_mode;
    }
    let qty = base ? base.qty : 1;
    if (has("qty")) {
      if (!Number.isInteger(src.qty) || src.qty < 0 || src.qty > MAX_QTY) errors.qty = `integer 0..${MAX_QTY}`;
      else qty = src.qty;
    }
    let forSale = base ? base.for_sale : 0;
    if (has("for_sale")) {
      if (typeof src.for_sale !== "boolean") errors.for_sale = "boolean";
      else forSale = src.for_sale ? 1 : 0;
    }
    let leaseable = base ? base.leaseable : 0;
    if (has("leaseable")) {
      if (typeof src.leaseable !== "boolean") errors.leaseable = "boolean";
      else leaseable = src.leaseable ? 1 : 0;
    }
    if (Object.keys(errors).length) throw fail(422, "validation", "Some fields are missing or invalid.", errors);
    return {
      name,
      category,
      model: pick("model", 200, ""),
      serial: pick("serial", 200, ""),
      location: pick("location", 200, ""),
      status,
      held_by: pick("held_by", 200, ""),
      thanks_to: pick("thanks_to", 200, ""),
      for_sale: forSale,
      leaseable,
      qty_mode: qtyMode,
      qty,
      notes: pick("notes", 4000, ""),
    };
  }

  /** /api/v1/items/:code[/...] -> {parsed, item, state}; mirrors the page rules. */
  function lookup(codeParam, { allowDeleted = false } = {}) {
    const parsed = parseCode(cfg.codeSecret, codeParam);
    if (!parsed) throw fail(404, "not_found", "Unknown sticker code.");
    const item = store.itemForScan(parsed.code);
    if (!item) {
      if (store.isForgotten(parsed.code)) throw fail(410, "gone", "This sticker was revoked.");
      throw fail(404, "not_found", "No item is registered with this sticker.");
    }
    if (item.deleted_at && !allowDeleted) throw fail(410, "gone", "This item is deleted.");
    return { parsed, item };
  }

  // --------------------------------------------------------------------- auth

  /** A bearer token or a browser session; null when neither is present/valid. */
  async function principalOf(req) {
    const raw = bearerOf(req.headers);
    if (raw) {
      if (raw.startsWith(TOKEN_LABEL)) {
        const token = tokens.find(raw);
        if (!token) throw fail(401, "unauthorized", "Unknown or revoked API token.");
        return { kind: "token", id: token.id, name: token.name, scope: token.scope, role: token.role, sub: `token:${token.id}` };
      }
      // A Kanidm access token from the Android app (§4.2). It was issued to a
      // different client, so it cannot be checked against our own JWKS: ask the
      // IdP which user, client and scopes it represents.
      if (!appTokens) throw fail(401, "unauthorized", "Unknown or revoked API token.");
      let principal;
      try {
        principal = await appTokens.find(raw);
      } catch (e) {
        log("warn", "api.introspect_failed", { message: e && e.message ? e.message : String(e) });
        throw fail(503, "idp_unavailable", "The identity provider is unavailable.");
      }
      if (!principal) throw fail(401, "unauthorized", "Unknown or expired access token.");
      return principal;
    }
    const session = sessionOf(req);
    if (session) {
      return { kind: "session", id: session.sub, name: session.name, scope: "write", role: session.role, sub: session.sub };
    }
    throw fail(401, "unauthorized", "Send an API token: Authorization: Bearer cosas_…");
  }

  /**
   * Public endpoints (index, docs, spec, health) must stay reachable without a
   * token, but a token that IS sent still has to be valid: a revoked token is an
   * error even on the index, never silently anonymous.
   */
  async function optionalPrincipal(req) {
    if (!bearerOf(req.headers) && !sessionOf(req)) return null;
    return principalOf(req);
  }

  const canWrite = (p) => p.role === "admin" && (p.kind === "session" || p.scope === "write");
  const requireWrite = (p) => {
    if (!canWrite(p)) throw fail(403, "forbidden", "This token is read-only (scope=read).");
  };
  /**
   * §8.14: starting and closing loans is the one thing a `kiosk` token may do. A
   * browser session counts only when it is an admin's (the page itself refuses
   * members, but the API should not depend on the page).
   */
  const canLease = (p) => (p.kind === "session" ? p.role === "admin" : p.scope === "write" || p.scope === "kiosk");
  const requireLease = (p) => {
    if (!canLease(p)) throw fail(403, "forbidden", "This token cannot start or close loans.");
  };

  // ------------------------------------------------------------------ handler

  async function handle(req, res) {
    res.__req = req;
    const url = new URL(req.url || "/", "http://localhost");
    const path = url.pathname;
    if (req.method === "OPTIONS") {
      return send(res, 204, Buffer.alloc(0), { "content-type": "" });
    }

    // Rate limit per credential before anything expensive. Unknown tokens are
    // limited per IP so a brute-force loop cannot use the token itself as a key.
    const raw = bearerOf(req.headers);
    const ip = clientIp(req.socket?.remoteAddress, req.headers["x-forwarded-for"], cfg.trustProxy);
    const hit = limit(raw ? `t:${raw}` : `ip:${ip}`);
    if (!hit.ok) {
      res.setHeader("retry-after", String(hit.retryAfter));
      throw fail(429, "rate_limited", "Too many requests. Wait a minute.");
    }

    const rest = path.slice(API_PREFIX.length).replace(/\/+$/, "") || "/";
    const seg = rest.split("/").filter(Boolean);
    const m = req.method;
    // An unknown first segment is a 404 for everyone, so a typo never looks like
    // an auth problem. Everything below this line is a real endpoint.
    if (!ROOTS.has(seg[0] || "")) throw fail(404, "not_found", "No such endpoint.");
    // The index, the docs, the health probe and one item by sticker code are
    // readable by anyone; everything else needs a credential. A bad credential is
    // an error even on the public endpoints, never silently anonymous.
    const publicGet =
      m === "GET" &&
      (seg.length === 0 || seg[0] === "docs" || seg[0] === "openapi.json" || seg[0] === "health" || (seg[0] === "items" && seg.length === 2));
    const principal = publicGet ? await optionalPrincipal(req) : await principalOf(req);

    // A read-only credential is refused before anything else, so a write attempt
    // never leaks whether a sticker exists. Loans are the exception: a `kiosk`
    // token may post them, and only them (§8.14).
    const leaseWrite = m === "POST" && (seg[0] === "leases" || (seg[0] === "items" && seg[2] === "leases"));
    if (m !== "GET" && m !== "HEAD" && !canWrite(principal) && !(leaseWrite && canLease(principal))) {
      throw fail(403, "forbidden", "This token is read-only (scope=read).");
    }

    // ---- metadata
    if (seg.length === 0 && m === "GET") {
      return send(res, 200, {
        name: "hacklab-cosas",
        version: "v1",
        api_root: `${cfg.publicOrigin}${API_PREFIX}`,
        docs: `${cfg.publicOrigin}/api/v1/docs`,
        openapi: `${cfg.publicOrigin}/api/v1/openapi.json`,
        auth: "Authorization: Bearer cosas_…",
        scope: principal ? principal.scope : null,
        // Additive hints for clients that need a newer server than this one.
        capabilities: ["members", "member-leases", "kiosk-open-leases", "setup-qr", "main-photo", "item-photos", "public-item", "events"],
        endpoints: {
          items: ["GET /api/v1/items", "POST /api/v1/items", "GET /api/v1/items/:code", "PATCH /api/v1/items/:code", "DELETE /api/v1/items/:code"],
          actions: ["POST /api/v1/items/:code/status", "POST /api/v1/items/:code/qty", "POST /api/v1/items/:code/rebind", "POST /api/v1/items/:code/restore"],
          photos: ["GET /api/v1/items/:code/photos", "POST /api/v1/items/:code/photos", "GET /api/v1/items/:code/photos/:id", "DELETE /api/v1/items/:code/photos/:id"],
          bulk: ["POST /api/v1/bulk"],
          leases: ["GET /api/v1/leases", "POST /api/v1/leases/:id/return", "GET /api/v1/items/:code/leases", "POST /api/v1/items/:code/leases"],
          members: ["GET /api/v1/members"],
          events: ["GET /api/v1/events", "POST /api/v1/events", "GET /api/v1/events/:id", "PATCH /api/v1/events/:id", "POST /api/v1/events/:id/{start,close,cancel}", "POST /api/v1/events/:id/check/start", "POST /api/v1/events/:id/items", "DELETE /api/v1/events/:id/items/:code", "POST /api/v1/events/:id/items/:code/{out,check,missing,return,lost}"],
          codes: ["GET /api/v1/codes?n="],
          tokens: ["GET /api/v1/tokens", "POST /api/v1/tokens", "DELETE /api/v1/tokens/:id"],
          export: ["GET /api/v1/export.csv"],
        },
      });
    }
    // `/api/v1/docs` is the human/agent guide as plain Markdown, and
    // `/api/v1/openapi.json` the machine-readable description. Both are static
    // files read from disk, so editing API.md never needs a code change.
    if (seg[0] === "docs" && seg.length === 1 && m === "GET") return sendDoc(res, "API.md", "text/markdown; charset=utf-8");
    if (seg[0] === "openapi.json" && seg.length === 1 && m === "GET") return sendDoc(res, "openapi.json", "application/json; charset=utf-8");
    if (seg[0] === "health" && seg.length === 1 && m === "GET") {
      db.prepare("SELECT 1").get();
      return send(res, 200, { ok: true, time: new Date(now()).toISOString() });
    }
    if (seg[0] === "me" && seg.length === 1 && m === "GET") {
      if (!principal) throw fail(401, "unauthorized", "Send an API token: Authorization: Bearer cosas_…");
      const body = {
        kind: principal.kind,
        id: principal.id,
        name: principal.name,
        scope: principal.scope,
        role: principal.role,
      };
      // Personal (OIDC) principals carry the IdP subject and the token expiry. Kiosk and
      // read/write API tokens keep the old shape so existing clients do not break.
      if (principal.kind === "oidc") {
        body.sub = principal.sub;
        body.expires_at = principal.expiresAt || null;
      }
      return send(res, 200, body);
    }

    // ---- tokens: always an admin browser session, never an API token
    if (seg[0] === "tokens") {
      if (principal.kind !== "session" || principal.role !== "admin") {
        throw fail(403, "forbidden", "Only an admin signed in to the web app can manage API tokens.");
      }
      if (m === "GET" && seg.length === 1) {
        return send(res, 200, { tokens: tokens.list().map(tokenJson) });
      }
      if (m === "POST" && seg.length === 1) {
        const body = await readJson(req);
        const name = text(body.name, 100);
        const scope = text(body.scope, 10) || "read";
        const errors = {};
        if (!name) errors.name = "required";
        if (!SCOPES.includes(scope)) errors.scope = `one of ${SCOPES.join(", ")}`;
        if (Object.keys(errors).length) throw fail(422, "validation", "Some fields are missing or invalid.", errors);
        const made = tokens.create({ name, scope, actor: principal.sub });
        log("info", "api_token.create", { id: made.row.id, name, scope, actor: principal.sub });
        return send(res, 201, { token: made.token, ...tokenJson(made.row), warning: "Copy the token now: it is not shown again." });
      }
      if (m === "DELETE" && seg.length === 2) {
        const row = tokens.revoke(seg[1]);
        if (!row) throw fail(404, "not_found", "No such token.");
        log("info", "api_token.revoke", { id: row.id, actor: principal.sub });
        return send(res, 200, tokenJson(row));
      }
      throw fail(m === "GET" || m === "POST" || m === "DELETE" ? 404 : 405, "not_found", "No such endpoint.");
    }

    // ---- members (§8.15): the tablet picks a person, never types a name
    if (seg[0] === "members") {
      if (seg.length !== 1) throw fail(404, "not_found", "No such endpoint.");
      if (m !== "GET") throw fail(405, "method_not_allowed", `${m} is not allowed on this endpoint.`);
      if (!canWrite(principal) && !(principal.kind === "token" && principal.scope === "kiosk")) {
        throw fail(403, "forbidden", "This token cannot list members.");
      }
      return listMembers(res, url);
    }

    // ---- leases (§8.14)
    if (seg[0] === "leases") {
      if (seg.length === 1 && m === "GET") {
        // The tablet does not browse loans; only an admin's session does.
        if (principal.kind !== "session" || principal.role !== "admin") {
          throw fail(403, "forbidden", "Only an admin signed in to the web app can list loans.");
        }
        return listLeases(res, url);
      }
      if (seg.length === 3 && seg[2] === "return" && m === "POST") {
        requireLease(principal);
        const lease = store.leaseById(seg[1]);
        if (!lease) throw fail(404, "not_found", "No such loan.");
        if (lease.returned_at) throw fail(409, "conflict", "That loan was already closed.");
        try {
          const closed = store.returnLease(lease.id, { actor: leaseActor(principal), channel: leaseChannel(principal) });
          log("info", "lease.return", { id: closed.id, code: closed.code, qty: closed.qty, channel: closed.return_channel, actor: leaseActor(principal), via: "api" });
          return send(res, 200, { lease: leaseJson(closed), item: itemJson(store.itemForScan(closed.code)) });
        } catch (e) {
          if (e instanceof Conflict) throw fail(409, "conflict", "That loan cannot be closed.");
          throw e;
        }
      }
      if (m === "GET" || m === "POST") throw fail(404, "not_found", "No such endpoint.");
      throw fail(405, "method_not_allowed", `${m} is not allowed on this endpoint.`);
    }

    // ---- bulk
    if (seg[0] === "bulk" && seg.length === 1 && m === "POST") {
      requireWrite(principal);
      const body = await readJson(req);
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_BULK);
      const input = body.fields && typeof body.fields === "object" ? body.fields : {};
      const fields = {};
      if (input.status !== undefined) {
        if (!STATUSES.includes(input.status)) throw fail(422, "validation", "Some fields are invalid.", { status: `one of ${STATUSES.join(", ")}` });
        fields.status = input.status;
      }
      for (const [k, max] of [["category", 100], ["location", 200], ["held_by", 200], ["thanks_to", 200]]) {
        if (input[k] !== undefined) {
          const v = text(input[k], max);
          if (v) fields[k] = v;
        }
      }
      if (input.for_sale !== undefined) {
        if (typeof input.for_sale !== "boolean") throw fail(422, "validation", "Some fields are invalid.", { for_sale: "boolean" });
        fields.for_sale = input.for_sale ? 1 : 0;
      }
      if (!ids.length) throw fail(422, "validation", "Send at least one item id.", { ids: "required" });
      if (!Object.keys(fields).length) throw fail(422, "validation", "Send at least one field to change.", { fields: "required" });
      const count = store.bulkUpdate(ids, fields, principal.sub);
      log("info", "item.bulk_update", { count, fields: Object.keys(fields), actor: principal.sub });
      return send(res, 200, { updated: count, fields: Object.keys(fields) });
    }

    // ---- sticker codes
    if (seg[0] === "codes" && seg.length === 1 && m === "GET") {
      const n = Number(url.searchParams.get("n") || "1");
      if (!Number.isInteger(n) || n < 1 || n > MAX_SHEET) throw fail(422, "validation", `n must be an integer 1..${MAX_SHEET}.`, { n: `1..${MAX_SHEET}` });
      requireWrite(principal);
      const codes = [];
      const seen = new Set();
      while (codes.length < n) {
        const code = freshCode(cfg.codeSecret);
        if (seen.has(code)) continue;
        seen.add(code);
        codes.push({ code, code_pretty: prettyCode(code), sticker_url: stickerUrl(code) });
      }
      log("info", "api.codes", { n, actor: principal.sub });
      return send(res, 200, { codes });
    }

    // ---- CSV export
    if (seg[0] === "export.csv" && seg.length === 1 && m === "GET") {
      return sendCsv(res);
    }

    // ---- /items
    if (seg[0] === "items") {
      if (seg.length === 1 && m === "GET") return listItems(req, res, url);
      if (seg.length === 1 && m === "POST") {
        requireWrite(principal);
        const body = await readJson(req);
        const values = itemFields(body);
        let code;
        if (body.code === undefined || body.code === null || body.code === "") {
          code = freshCode(cfg.codeSecret);
        } else {
          const parsed = parseCode(cfg.codeSecret, body.code);
          if (!parsed) throw fail(422, "validation", "That is not a valid sticker code.", { code: "invalid" });
          code = parsed.code;
          if (!store.isFree(code)) throw fail(409, "conflict", "That sticker is already used.");
        }
        let item;
        try {
          item = store.register(code, parseCode(cfg.codeSecret, code).seq, values, principal.sub);
        } catch (e) {
          if (e instanceof Conflict) throw fail(409, "conflict", "That sticker is already used.");
          throw e;
        }
        log("info", "item.register", { code: item.code, actor: principal.sub, via: "api" });
        return send(res, 201, { item: itemJson(item, []) }, { location: `${API_PREFIX}/items/${item.code.toLowerCase()}` });
      }
      if (seg.length >= 2) return itemRoutes(req, res, url, principal, seg, m);
    }

    // ---- events (§8.14a)
    if (seg[0] === "events") return eventRoutes(req, res, url, principal, seg, m);

    throw fail(404, "not_found", "No such endpoint.");
  }

  function tokenJson(row) {
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      scope: row.scope,
      created_by: row.created_by,
      created_at: row.created_at,
      last_used_at: row.last_used_at || null,
      revoked_at: row.revoked_at || null,
    };
  }

  function leaseJson(row) {
    return {
      id: row.id,
      item_id: row.item_id,
      code: row.code,
      code_pretty: prettyCode(row.code),
      qty: row.qty,
      borrower: row.borrower,
      channel: row.channel,
      started_at: row.started_at,
      due_at: row.due_at,
      returned_at: row.returned_at || null,
      returned_by: row.returned_by || null,
      return_channel: row.return_channel || null,
      notes: row.notes,
      member_id: row.member_id ?? null,
      overdue: !row.returned_at && Date.parse(row.due_at) < now(),
    };
  }

  /** §8.14a: one event row plus its current counts, optionally with its items. */
  function eventJson(row, items = null) {
    const body = {
      id: row.id,
      name: row.name,
      place: row.place,
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      notes: row.notes,
      state: row.state,
      check_started_at: row.check_started_at || null,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      started_at: row.started_at || null,
      started_by: row.started_by || null,
      closed_at: row.closed_at || null,
      closed_by: row.closed_by || null,
      cancelled_at: row.cancelled_at || null,
      cancelled_by: row.cancelled_by || null,
      counts: store.eventCounts(row.id),
    };
    if (items) body.items = items.map(eventItemJson);
    return body;
  }

  /** The historical hold row; the live item is only an aid for clients. */
  function eventItemJson(row) {
    return {
      code: row.code,
      name: row.name,
      qty: row.qty,
      state: row.state,
      original_location: row.original_location,
      original_status: row.original_status,
      original_held_by: row.original_held_by,
      missing: Boolean(row.missing_at),
      checked_out_at: row.checked_out_at || null,
      last_checked_at: row.last_checked_at || null,
      returned_at: row.returned_at || null,
      lost_at: row.lost_at || null,
      item_status: row.item_status,
      item_qty: row.item_qty,
      item_location: row.item_location,
      item_held_by: row.item_held_by,
      deleted: Boolean(row.item_deleted_at),
    };
  }

  /** Map a store `Conflict` from an event call onto the API's event errors. */
  function eventConflict(e) {
    const reason = e.message;
    if (reason === "name_required") return fail(422, "validation", "The event name is required.", { name: "required" });
    if (reason === "range") return fail(422, "validation", "The end must be after the start.", { ends_at: "after starts_at" });
    if (reason === "qty_range") return fail(422, "validation", "qty must be a positive integer no larger than the item's stock.", { qty: "1..item.qty" });
    if (reason === "not_found") return fail(404, "not_found", "No such event or item.");
    if (reason === "deleted") return fail(410, "gone", "This item is deleted.");
    const messages = {
      event_not_active: "This event is not active.",
      event_not_planned: "Only a planned event can be edited.",
      event_not_open: "This event is closed or cancelled.",
      event_has_out_items: "Return or write off every item that is still out before closing the event.",
      item_busy: "This item is on loan or held by another event.",
      item_not_available: "This item is not available.",
      not_in_event: "That sticker is not part of this event.",
      not_reserved: "That item is not reserved.",
      not_out: "That item is not out.",
      no_qty: "There are not enough units left.",
    };
    return fail(409, "conflict", messages[reason] || `The event was refused: ${reason}.`, { reason });
  }

  /** Run a store event call and translate its Conflict into an ApiError. */
  function eventCall(fn) {
    try {
      return fn();
    } catch (e) {
      if (e instanceof Conflict) throw eventConflict(e);
      throw e;
    }
  }

  function eventByIdOr404(idParam) {
    const id = Number(idParam);
    const event = Number.isInteger(id) && id > 0 ? store.eventById(id) : null;
    if (!event) throw fail(404, "not_found", "No such event.");
    return event;
  }

  /** Event fields from a JSON body; `base` makes PATCH a partial merge. */
  function eventFields(body, base = null) {
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    const errors = {};
    const name = has("name") ? text(body.name, 200) : base ? base.name : "";
    const place = has("place") ? text(body.place, 200) : base ? base.place : "";
    const notes = has("notes") ? text(body.notes, 4000) : base ? base.notes : "";
    const starts = has("starts_at") ? text(body.starts_at, 40) : base ? base.starts_at : "";
    const ends = has("ends_at") ? text(body.ends_at, 40) : base ? base.ends_at : "";
    if (!name) errors.name = "required";
    if (!starts) errors.starts_at = "required";
    if (!ends) errors.ends_at = "required";
    const startMs = parseDateTime(starts);
    const endMs = parseDateTime(ends);
    if (starts && !Number.isFinite(startMs)) errors.starts_at = "ISO 8601";
    if (ends && !Number.isFinite(endMs)) errors.ends_at = "ISO 8601";
    if (!errors.starts_at && !errors.ends_at && endMs <= startMs) errors.ends_at = "after starts_at";
    if (Object.keys(errors).length) throw fail(422, "validation", "Some fields are missing or invalid.", errors);
    return {
      name,
      place,
      startsAt: new Date(startMs).toISOString(),
      endsAt: new Date(endMs).toISOString(),
      notes,
    };
  }

  /** Resolve one event hold by its sticker snapshot. */
  function eventItemByCode(event, codeParam) {
    const parsed = parseCode(cfg.codeSecret, codeParam);
    const code = parsed ? parsed.code : String(codeParam || "").toLowerCase();
    const row = store.eventItems(event.id).find((r) => r.code === code);
    if (!row) throw eventConflict(new Conflict("not_in_event"));
    return row;
  }

  /** One hold with the item's current fields, the shape eventItemJson expects. */
  function eventItemView(eventId, itemId) {
    const row = store.eventItems(eventId).find((r) => r.item_id === Number(itemId));
    if (!row) throw fail(404, "not_found", "No such event item.");
    return row;
  }

  function listEvents(res, url) {
    const rawState = url.searchParams.get("state") || "all";
    const state = ["planned", "active", "closed", "cancelled", "all"].includes(rawState) ? rawState : null;
    if (!state) throw fail(422, "validation", "state must be planned, active, closed, cancelled or all.", { state: "invalid" });
    const q = text(url.searchParams.get("q"), 100);
    const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Number.parseInt(url.searchParams.get("per_page") || "", 10) || PER_PAGE));
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const total = store.listEvents({ state, q, count: true });
    const rows = store.listEvents({ state, q, limit: perPage, offset: (page - 1) * perPage });
    return send(res, 200, {
      events: rows.map((row) => eventJson(row)),
      page,
      per_page: perPage,
      total,
      pages: Math.max(1, Math.ceil(total / perPage)),
    });
  }

  async function eventRoutes(req, res, url, principal, seg, m) {
    // §8.12: events are admin data; a kiosk token gets 403 on the whole subtree.
    if (principal.scope === "kiosk") throw fail(403, "forbidden", "This token cannot access events.");

    if (seg.length === 1) {
      if (m === "GET") return listEvents(res, url);
      if (m === "POST") {
        requireWrite(principal);
        const body = await readJson(req);
        const fields = eventFields(body);
        const event = eventCall(() => store.createEvent({ ...fields, actor: principal.sub }));
        log("info", "event.create", { id: event.id, name: event.name, actor: principal.sub });
        return send(res, 201, { event: eventJson(event) }, { location: `${API_PREFIX}/events/${event.id}` });
      }
    }

    const event = seg.length >= 2 ? eventByIdOr404(seg[1]) : null;

    if (seg.length === 2) {
      if (m === "GET") return send(res, 200, { event: eventJson(event, store.eventItems(event.id)) });
      if (m === "PATCH" || m === "PUT") {
        requireWrite(principal);
        const body = await readJson(req);
        const fields = eventFields(body, event);
        const updated = eventCall(() => store.updateEvent(event.id, fields, principal.sub));
        log("info", "event.update", { id: updated.id, actor: principal.sub });
        return send(res, 200, { event: eventJson(updated, store.eventItems(updated.id)) });
      }
    }

    if (seg.length === 3 && m === "POST" && ["start", "close", "cancel"].includes(seg[2])) {
      requireWrite(principal);
      const action = seg[2];
      const updated = eventCall(() => store[`${action}Event`](event.id, principal.sub));
      log("info", `event.${action}`, { id: updated.id, actor: principal.sub });
      return send(res, 200, { event: eventJson(updated) });
    }

    if (seg.length === 3 && seg[2] === "items" && m === "POST") {
      requireWrite(principal);
      const body = await readJson(req);
      const { item } = lookup(body.code);
      const qty = body.qty === undefined ? 1 : Number(body.qty);
      eventCall(() => store.addEventItem(event.id, item.id, qty, principal.sub));
      log("info", "event.item_add", { id: event.id, code: item.code, qty, actor: principal.sub });
      return send(res, 201, {
        event_item: eventItemJson(eventItemView(event.id, item.id)),
        counts: store.eventCounts(event.id),
      });
    }

    if (seg.length === 4 && seg[2] === "check" && seg[3] === "start" && m === "POST") {
      requireWrite(principal);
      const updated = eventCall(() => store.startEventCheck(event.id, principal.sub));
      log("info", "event.check_start", { id: updated.id, actor: principal.sub });
      return send(res, 200, { event: eventJson(updated) });
    }

    if (seg.length === 4 && seg[2] === "items") {
      if (m !== "DELETE") throw fail(405, "method_not_allowed", `${m} is not allowed on this endpoint.`);
      requireWrite(principal);
      const row = eventItemByCode(event, seg[3]);
      eventCall(() => store.removeEventItem(event.id, row.item_id, principal.sub));
      log("info", "event.item_remove", { id: event.id, code: row.code, actor: principal.sub });
      res.writeHead(204, { "cache-control": "no-store", ...corsHeaders(res.__req) });
      return res.end();
    }

    if (seg.length === 5 && seg[2] === "items" && m === "POST") {
      const row = eventItemByCode(event, seg[3]);
      const action = seg[4];
      if (action === "lost") requireWrite(principal);
      if (action === "missing") {
        const body = await readJson(req);
        if (typeof body.missing !== "boolean") throw fail(422, "validation", "missing must be true or false.", { missing: "boolean" });
        eventCall(() => store.markEventItemMissing(event.id, row.item_id, body.missing, principal.sub));
        return send(res, 200, {
          item: eventItemJson(eventItemView(event.id, row.item_id)),
          counts: store.eventCounts(event.id),
        });
      }
      if (["out", "check", "return", "lost"].includes(action)) {
        const result = eventCall(() => {
          if (action === "out") return store.outEventItem(event.id, row.item_id, principal.sub);
          if (action === "check") return store.checkEventItem(event.id, row.item_id, principal.sub);
          if (action === "return") return store.returnEventItem(event.id, row.item_id, principal.sub, "api");
          return { row: store.lostEventItem(event.id, row.item_id, principal.sub) };
        });
        const updated = eventItemView(event.id, row.item_id);
        const body = { item: eventItemJson(updated), counts: store.eventCounts(event.id) };
        if (result.already !== undefined) body.already = result.already;
        if (result.found !== undefined) body.found = result.found;
        return send(res, 200, body);
      }
    }

    throw fail(404, "not_found", "No such endpoint.");
  }

  /** Who gets the audit line: the token's name, or the signed-in admin. */
  const leaseActor = (p) => (p.kind === "session" || p.kind === "oidc" ? p.sub : `token:${p.id}`);
  /** Where the loan happened: a kiosk token is the tablet, anything else the API. */
  const leaseChannel = (p) => (p.scope === "kiosk" ? "kiosk" : "api");

  function listLeases(res, url) {
    const rawState = url.searchParams.get("state") || "open";
    const state = ["open", "overdue", "closed", "all"].includes(rawState) ? rawState : "open";
    const q = text(url.searchParams.get("q"), 100);
    const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Number.parseInt(url.searchParams.get("per_page") || "", 10) || PER_PAGE));
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const total = store.listLeases({ state, q, count: true });
    const rows = store.listLeases({ state, q, limit: perPage, offset: (page - 1) * perPage });
    return send(res, 200, {
      leases: rows.map(leaseJson),
      page,
      per_page: perPage,
      total,
      pages: Math.max(1, Math.ceil(total / perPage)),
      overdue: store.countOverdue(),
    });
  }

  /** Body validation shared by the two ways of starting a loan. */
  function leaseInput(body, principal, member = null) {
    const errors = {};
    // A named member is the borrower; the typed name is then only a fallback.
    const borrower = member ? member.display_name : text(body.borrower, 100) || (principal.kind === "session" ? principal.name : "");
    if (!borrower) errors.borrower = "required";
    const hours = body.hours === undefined ? 24 : Number(body.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) errors.hours = "positive number of hours";
    const qty = body.qty === undefined ? 1 : Number(body.qty);
    if (!Number.isInteger(qty) || qty < 1) errors.qty = "positive integer";
    if (Object.keys(errors).length) throw fail(422, "validation", "Some fields are missing or invalid.", errors);
    return { borrower, hours, qty, notes: text(body.notes, 4000) };
  }

  /** §8.15: a member is only "can borrow" while the last login is younger than 30 days. */
  const canBorrow = (row) => memberCanBorrow(row.last_login_at, now());

  function memberJson(row) {
    return {
      id: row.id,
      display_name: row.display_name,
      username: row.username,
      can_borrow: canBorrow(row),
      last_login_at: row.last_login_at,
    };
  }

  /** The member named by `member_id`, validated for this principal. */
  function leasedMember(body, principal) {
    const errors = {};
    const hasMember = body.member_id !== undefined && body.member_id !== null && body.member_id !== "";
    if (!hasMember) {
      // The tablet has no free-text borrower: it must name a member (§8.15).
      if (principal.scope === "kiosk") errors.member_id = "required for kiosk";
      else if (text(body.borrower, 100)) return null;
      if (Object.keys(errors).length) throw fail(422, "validation", "Some fields are missing or invalid.", errors);
      return null;
    }
    if (text(body.borrower, 100)) throw fail(422, "validation", "Some fields are missing or invalid.", { borrower: "xor member_id" });
    const id = Number(body.member_id);
    if (!Number.isInteger(id) || id < 1) throw fail(422, "validation", "Some fields are missing or invalid.", { member_id: "positive integer" });
    const member = store.memberById(id);
    if (!member) throw fail(422, "validation", "No such member.", { member_id: "unknown" });
    if (!canBorrow(member)) {
      throw fail(409, "member_inactive", "This member has not signed in to Cosas for 30 days. Ask them to sign in, then try again.", { member_id: "inactive" });
    }
    return member;
  }

  function listMembers(res, url) {
    const q = text(url.searchParams.get("q"), 100);
    const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Number.parseInt(url.searchParams.get("per_page") || "", 10) || PER_PAGE));
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const total = store.listMembers({ q, count: true });
    const rows = store.listMembers({ q, limit: perPage, offset: (page - 1) * perPage });
    return send(res, 200, {
      members: rows.map(memberJson),
      page,
      per_page: perPage,
      total,
      pages: Math.max(1, Math.ceil(total / perPage)),
    });
  }

  /** Map a store `Conflict` from a lease call onto the API's error codes. */
  function leaseConflict(e) {
    const reason = e.message;
    if (reason === "not_found") return fail(404, "not_found", "No such item.");
    if (reason === "deleted") return fail(410, "gone", "This item is deleted.");
    if (reason === "not_leaseable") return fail(409, "conflict", "This item is not marked as lendable.");
    if (reason === "no_qty") return fail(409, "conflict", "There are not enough units left to lend.");
    if (reason === "already_returned") return fail(409, "conflict", "That loan was already closed.");
    return fail(422, "validation", `The loan was refused: ${reason}.`);
  }

  function listItems(req, res, url) {
    const q = text(url.searchParams.get("q"), 100);
    const category = text(url.searchParams.get("category"), 100);
    const status = STATUSES.includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "";
    const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Number.parseInt(url.searchParams.get("per_page") || "", 10) || PER_PAGE));
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const opts = { q, category, status };
    if (url.searchParams.get("for_sale") === "1") opts.forSale = true;
    const total = store.countFiltered(opts);
    const rows = store.listLive({ ...opts, limit: perPage, offset: (page - 1) * perPage });
    const photos = store.photosByItem();
    return send(res, 200, {
      items: rows.map((r) => itemJson(r, photos.get(r.id) || [])),
      page,
      per_page: perPage,
      total,
      pages: Math.max(1, Math.ceil(total / perPage)),
    });
  }

  async function itemRoutes(req, res, url, principal, seg, m) {
    const { parsed, item } = lookup(seg[1], { allowDeleted: m === "POST" && seg[2] === "restore" });

    // /items/:code
    if (seg.length === 2) {
      if (m === "GET") return send(res, 200, { item: principal ? itemJson(item) : publicItemJson(item) });
      if (m === "PATCH" || m === "PUT") {
        requireWrite(principal);
        const body = await readJson(req);
        const values = itemFields(body, item);
        const updated = store.update(item.id, item.code, values, principal.sub);
        log("info", "item.update", { code: updated.code, actor: principal.sub, via: "api" });
        return send(res, 200, { item: itemJson(updated) });
      }
      if (m === "DELETE") {
        requireWrite(principal);
        store.softDelete(item.id, item.code, principal.sub);
        log("info", "item.delete", { code: item.code, actor: principal.sub, via: "api" });
        return send(res, 200, { deleted: true, code: item.code });
      }
      throw fail(405, "method_not_allowed", `${m} is not allowed on this endpoint.`);
    }

    const action = seg[2];
    if (seg.length === 3) {
      if (action === "status" && m === "POST") {
        requireWrite(principal);
        const body = await readJson(req);
        if (!STATUSES.includes(body.status)) {
          throw fail(422, "validation", "Some fields are invalid.", { status: `one of ${STATUSES.join(", ")}` });
        }
        const updated = store.setStatus(item.id, item.code, body.status, principal.sub);
        log("info", "item.status", { code: item.code, status: body.status, actor: principal.sub, via: "api" });
        return send(res, 200, { item: itemJson(updated) });
      }
      if (action === "qty" && m === "POST") {
        requireWrite(principal);
        const body = await readJson(req);
        const hasQty = body.qty !== undefined;
        const hasDelta = body.delta !== undefined;
        if (hasQty === hasDelta) throw fail(422, "validation", "Send qty or delta, not both.", { qty: "xor delta" });
        let updated;
        if (hasDelta) {
          if (!Number.isInteger(body.delta) || body.delta === 0 || Math.abs(body.delta) > MAX_QTY) {
            throw fail(422, "validation", `delta must be a non-zero integer within ±${MAX_QTY}.`, { delta: `-${MAX_QTY}..${MAX_QTY}` });
          }
          updated = store.bumpQty(item.id, item.code, body.delta, principal.sub);
        } else {
          if (!Number.isInteger(body.qty) || body.qty < 0 || body.qty > MAX_QTY) {
            throw fail(422, "validation", `qty must be an integer 0..${MAX_QTY}.`, { qty: `0..${MAX_QTY}` });
          }
          updated = store.setQty(item.id, item.code, body.qty, principal.sub);
        }
        log("info", "item.qty", { code: item.code, qty: updated.qty, actor: principal.sub, via: "api" });
        return send(res, 200, { item: itemJson(updated) });
      }
      if (action === "rebind" && m === "POST") {
        requireWrite(principal);
        let updated;
        try {
          updated = store.rebind(item, freshCode(cfg.codeSecret), principal.sub);
        } catch (e) {
          if (e instanceof Conflict) throw fail(409, "conflict", "That sticker is already used.");
          throw e;
        }
        log("info", "item.rebind", { from: item.code, to: updated.code, actor: principal.sub, via: "api" });
        return send(res, 200, { item: itemJson(updated), old_code: item.code });
      }
      if (action === "restore" && m === "POST") {
        requireWrite(principal);
        let updated;
        try {
          updated = store.restore(item.id, item.code, principal.sub);
        } catch (e) {
          if (e instanceof Conflict) throw fail(409, "conflict", "Another live item now holds this sticker.");
          throw e;
        }
        log("info", "item.restore", { code: item.code, actor: principal.sub, via: "api" });
        return send(res, 200, { item: itemJson(updated) });
      }
      if (action === "photos") return photoRoutes(req, res, principal, item, seg, m, seg.length);
      if (action === "leases") return leaseRoutes(req, res, principal, item, seg, m);
      throw fail(404, "not_found", "No such endpoint.");
    }

    // /items/:code/photos/:id
    if (seg.length === 4 && action === "photos") return photoRoutes(req, res, principal, item, seg, m, seg.length);

    throw fail(404, "not_found", "No such endpoint.");
  }

  async function photoRoutes(req, res, principal, item, seg, m, len) {
    // LIST
    if (len === 3 && m === "GET") {
      const photos = store.photosOf(item.id);
      return send(res, 200, { photos: photos.map((p) => photoJson(item, p)) });
    }
    // ADD: multipart (field `photo`, repeated) or JSON `{photo: dataURL}` / `{photos: [...]}`
    if (len === 3 && m === "POST") {
      requireWrite(principal);
      const picked = [];
      const type = String(req.headers["content-type"] || "").toLowerCase();
      if (type.startsWith("multipart/form-data")) {
        const form = await readForm(req);
        for (const up of [].concat(form.files.photo || [])) {
          if (up && up.bytes && up.bytes.length) picked.push(up.bytes);
        }
        for (const raw of [].concat(form.fields.photo_data || [])) {
          const bytes = parseDataUrl(String(raw ?? "").trim());
          if (!bytes) throw fail(422, "validation", "That is not a JPEG, PNG or WebP data URL.", { photo_data: "invalid" });
          picked.push(bytes);
        }
      } else {
        const body = await readJson(req);
        const list = body.photos !== undefined ? (Array.isArray(body.photos) ? body.photos : [body.photos]) : [body.photo];
        for (const raw of list) {
          if (raw === undefined || raw === null || raw === "") continue;
          const bytes = parseDataUrl(String(raw).trim());
          if (!bytes) throw fail(422, "validation", "That is not a JPEG, PNG or WebP data URL.", { photo: "invalid" });
          picked.push(bytes);
        }
      }
      if (!picked.length) throw fail(422, "validation", "Send at least one photo.", { photo: "required" });
      if (store.photosOf(item.id).length + picked.length > MAX_PHOTOS) {
        throw fail(422, "validation", `An item holds at most ${MAX_PHOTOS} photos.`, { photos: `max ${MAX_PHOTOS}` });
      }
      const saved = [];
      for (const bytes of picked) {
        if (bytes.length > MAX_PHOTO) throw fail(413, "too_large", "A photo is larger than 8 MB.", { photo: "max 8 MB" });
        const kind = sniff(bytes);
        if (!kind) throw fail(422, "validation", "That is not a JPEG, PNG or WebP image.", { photo: "invalid" });
        const name = await storage.save(item.id, bytes, kind.ext);
        const photos = store.addPhoto(item.id, item.code, name, principal.sub);
        saved.push(photoJson(item, photos[photos.length - 1]));
      }
      log("info", "item.photo_add", { code: item.code, photos: saved.length, actor: principal.sub, via: "api" });
      return send(res, 201, { photos: saved, item: itemJson(item) });
    }
    // BYTES
    if (len === 4 && m === "GET") {
      const row = store.photosOf(item.id).find((p) => p.id === Number(seg[3]));
      const info = row ? photoInfo(row.name) : null;
      if (!info) throw fail(404, "not_found", "No such photo.");
      let data;
      try {
        data = await storage.read(row.name);
      } catch {
        log("warn", "photo.missing", { code: item.code, photo: row.id, name: row.name, reason: "api_read_failed" });
        throw fail(404, "not_found", "No such photo.");
      }
      if (!data) {
        log("warn", "photo.missing", { code: item.code, photo: row.id, name: row.name, reason: "api_not_found" });
        throw fail(404, "not_found", "No such photo.");
      }
      return send(res, 200, data.bytes, { "content-type": data.mime, "cache-control": "private, max-age=300" });
    }
    // DELETE
    if (len === 4 && m === "DELETE") {
      requireWrite(principal);
      const row = store.removePhoto(item.id, Number(seg[3]), item.code, principal.sub);
      if (!row) throw fail(404, "not_found", "No such photo.");
      await storage.remove(row.name);
      log("info", "item.photo_remove", { code: item.code, actor: principal.sub, via: "api" });
      return send(res, 200, { deleted: true, id: row.id });
    }
    throw fail(405, "method_not_allowed", `${m} is not allowed on this endpoint.`);
  }

  /** Static documentation file from the repo root (`API.md`, `openapi.json`). */
  async function sendDoc(res, name, type) {
    let data;
    try {
      data = await readFile(join(HERE, name));
    } catch {
      throw fail(404, "not_found", `${name} is not installed on this server.`);
    }
    return send(res, 200, data, { "content-type": type, "cache-control": "public, max-age=300" });
  }

  function sendCsv(res) {
    const cols = ["code", "name", "category", "model", "serial", "location", "status", "held_by", "thanks_to", "for_sale", "qty", "notes", "photos", "created_at", "updated_at"];
    const rows = db.prepare("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id").all();
    const counts = store.photoCounts();
    const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [cols.join(",")];
    for (const r of rows) {
      lines.push(cols.map((k) => cell(k === "photos" ? counts.get(r.id) || 0 : r[k])).join(","));
    }
    const day = dateInZone(now());
    const body = Buffer.from(lines.join("\r\n") + "\r\n", "utf8");
    res.writeHead(200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="cosas-${day}.csv"`,
      "content-length": body.length,
      "cache-control": "no-store",
      ...corsHeaders(res.__req),
    });
    res.end(body);
  }

  /** Never throws: maps ApiError and surprises to the JSON error envelope. */
  async function serve(req, res) {
    try {
      await handle(req, res);
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof ApiError) {
        if (e.status === 401) res.setHeader("www-authenticate", 'Bearer realm="cosas"');
        return send(res, e.status, { error: { code: e.code, message: e.message, ...(e.fields ? { fields: e.fields } : {}) } });
      }
      log("error", "api.unhandled", { path: (req.url || "").split("?")[0], error: e?.stack || String(e) });
      return send(res, 500, { error: { code: "internal", message: "Something failed on the server." } });
    }
  }

  return { serve, prefix: API_PREFIX };
}
