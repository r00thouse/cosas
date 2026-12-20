// HTTP server (SPEC.md §5, §8). node:http only, one file, explicit routes.
//
// Pipeline, in order: security headers → route match → rate limit (/r/*) → CSRF on
// every POST → auth (member/admin) → handler. GET renders, POST mutates and ends in
// a 302 (or 409/410/422 with the same shell as every other page, §9.5).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, normalize, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssets } from "./assets.js";
import { randomUUID } from "node:crypto";

import { loadConfig } from "./config.js";
import { openDb, log } from "./db/index.js";
import { createStore, Conflict, STATUSES, QTY_MODES, AUDIT_ACTIONS } from "./store.js";
import { createTokens, SCOPES } from "./tokens.js";
import { createAppTokens } from "./appTokens.js";
import { createApi } from "./api.js";
import { normalize as normalizeCode, parse as parseCode, normalizeScan } from "./code.js";
import { parseSheetQuery, sheetCodes, freshCode, stickerUrl } from "./codes.js";
import { boundaryOf, parseMultipart, MultipartError } from "./multipart.js";
import { MAX_PHOTO, MAX_PHOTOS, parseDataUrl, photoInfo, sniff } from "./photos.js";
import { createStorage } from "./storage.js";
import { makeT, pickLang, LANGS } from "./i18n.js";
import { sign, unsign, csrfFor, csrfValid, newSecret, clientIp, createLimiter } from "./security.js";
import { OidcClient, pkcePair, roleDiagnostics, safeNext, OidcError } from "./oidc.js";
import * as V from "./views.js";
import { html } from "./html.js";
import { dateInZone, localInput, parseDateTime, formatDateTime } from "./time.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(HERE, "public");

// §8.11: content hashes for every browser asset, computed once at boot.
const assets = createAssets(PUBLIC_DIR, {
  "jsQR.js": join(HERE, "node_modules/jsqr/dist/jsQR.js"),
  "cropper.js": join(HERE, "node_modules/cropperjs/dist/cropper.min.js"),
  "cropper.css": join(HERE, "node_modules/cropperjs/dist/cropper.min.css"),
});
// What the service worker precaches. The manifest is versioned through the same
// global hash, so the worker and the manifest always agree on icon URLs.
const SW_ASSETS = ["/static/app.css", "/static/app.js", "/static/scan.js", "/static/planner.js", "/vendor/jsQR.js", "/static/icon-192.png", "/static/icon-512.png"];
const MIME = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};
const COOKIE = { session: "session", tx: "oidc_tx", lang: "lang", photos: "list_photos" };
const SESSION_TTL_S = 8 * 60 * 60;
const TX_TTL_S = 10 * 60;
const PAGE_SIZE = 50;
const MAX_QTY = 100000;
// The bulk form is one page of the list (50 rows); the cap only stops a hand-made POST.
const MAX_BULK = 500;
// A photo upload is the only large body: 8 MB of bytes plus multipart overhead,
// with room for the phone's base64 fallback (~4/3 of the image).
// Several photos can arrive in one register post (§8.8): 8 x 8 MB would be 64 MB, so
// the cap is 24 MB and each file is checked against MAX_PHOTO as well. A phone posts
// downscaled JPEGs (~150 KB each), so this only matters for a desktop without JS.
const MAX_BODY = 24 * 1024 * 1024;

/** Static files served from the repo root, outside the /static/ prefix (§5.2). */
// Served from the repo root rather than public/: the PWA files must answer on "/" to
// own the whole scope, and the QR decoder is a plain browser build of an npm package.
const ROOT_FILES = {
  "/manifest.webmanifest": { file: join(PUBLIC_DIR, "manifest.webmanifest"), type: "application/manifest+json", cache: "no-cache" },
  "/sw.js": { file: join(PUBLIC_DIR, "sw.js"), type: "text/javascript; charset=utf-8", cache: "no-cache" },
  "/vendor/jsQR.js": { file: join(HERE, "node_modules/jsqr/dist/jsQR.js"), type: "text/javascript; charset=utf-8", cache: "public, max-age=86400" },
  // Cropper.js (MIT), the only other front-end component: the optional crop step (§8.8).
  "/vendor/cropper.js": { file: join(HERE, "node_modules/cropperjs/dist/cropper.min.js"), type: "text/javascript; charset=utf-8", cache: "public, max-age=86400" },
  "/vendor/cropper.css": { file: join(HERE, "node_modules/cropperjs/dist/cropper.min.css"), type: "text/css; charset=utf-8", cache: "public, max-age=86400" },
};

/** `meta` rides along for the error page (e.g. the item holding a taken code). */
export class HttpError extends Error {
  constructor(status, key, meta = null) {
    super(key);
    this.status = status;
    this.key = key;
    this.meta = meta;
  }
}

/**
 * SPEC.md §5.2: deny everything that is not listed, so a page can only load its
 * own stylesheet, scripts and images. connect-src is for the qty fetch,
 * manifest-src/worker-src for the PWA (§8.10), media-src for the camera stream.
 * A public S3/CDN photo origin has to be allowed explicitly or the browser
 * refuses the direct images from §8.8.
 */
export function contentSecurityPolicy(cfg) {
  const photoOrigin = cfg.s3?.publicUrl ? new URL(cfg.s3.publicUrl).origin : "";
  const imgSrc = photoOrigin ? `img-src 'self' data: blob: ${photoOrigin};` : "img-src 'self' data: blob:;";
  return `default-src 'none'; style-src 'self'; script-src 'self'; ${imgSrc} connect-src 'self' blob:; manifest-src 'self'; worker-src 'self'; media-src 'self' blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

export function createApp(cfg, { db, oidc, storage: providedStorage, now = () => Date.now() }) {
  const store = createStore(db);
  const storage = providedStorage || createStorage(cfg, log);
  const secure = cfg.publicOrigin.startsWith("https://");
  const rateLimit = createLimiter({ limit: 30, windowMs: 60_000, now });

  // ---------------------------------------------------------------- sessions

  const sessions = {
    issue(user) {
      const t = Math.floor(now() / 1000);
      return sign(cfg.sessionSecret, {
        sub: user.sub,
        name: user.name,
        role: user.role,
        iat: t,
        exp: t + SESSION_TTL_S,
      });
    },
    read(req) {
      const raw = cookie(req, COOKIE.session);
      if (!raw) return null;
      const p = unsign(cfg.sessionSecret, raw, now());
      if (!p || typeof p.sub !== "string" || !["admin", "member"].includes(p.role)) return null;
      return p;
    },
  };

  function ctxFor(req, session, extra = {}) {
    const lang = pickLang(cookie(req, COOKIE.lang), req.headers["accept-language"]);
    // Decode exactly like cookie() does, or the token is not reproducible on POST.
    const rawSession = cookie(req, COOKIE.session) || "";
    return {
      t: makeT(lang),
      lang,
      session,
      member: Boolean(session),
      admin: session?.role === "admin",
      csrf: session ? csrfFor(cfg.sessionSecret, rawSession) : "",
      // Direct public object URL when S3_PUBLIC_URL is configured; otherwise the
      // app's authenticated /photo route (which also serves the disk backend).
      photoUrl: (name, code, id) => storage.url(name) || `/photo/${String(code).toLowerCase()}/${id}`,
      stickerUrl: (code) => stickerUrl(cfg.publicOrigin, code),
      asset: (path) => assets.url(path),
      categories: store.distinct("category"),
      locations: store.distinct("location"),
      // Names repeat a lot in an inventory ("Monitor LG 24" x 12); 500 is far more
      // than a <datalist> needs and keeps the register form's HTML small (§8.5).
      names: store.distinct("name", 500),
      // Only admins see the leases page, so only they need the overdue counter.
      overdueLeases: session?.role === "admin" ? store.countOverdue() : 0,
      ...extra,
    };
  }

  // ---------------------------------------------------------------- responses

  function send(req, res, status, body, headers = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "", "utf8");
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "content-length": buf.length,
      ...headers,
    });
    res.end(req.method === "HEAD" ? undefined : buf);
  }
  const sendHtml = (req, res, status, doc, headers = {}) =>
    send(req, res, status, String(doc), { "cache-control": "no-store", ...headers });
  const sendJson = (req, res, status, obj) =>
    send(req, res, status, JSON.stringify(obj), { "content-type": "application/json", "cache-control": "no-store" });

  function redirect(res, location, setCookies = []) {
    const headers = { location, "cache-control": "no-store" };
    if (setCookies.length) headers["set-cookie"] = setCookies;
    res.writeHead(302, headers);
    res.end();
  }

  function setCookie(name, value, { maxAge, secure: sec = secure, httpOnly = true } = {}) {
    const parts = [`${name}=${value}`, "Path=/", "SameSite=Lax"];
    if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
    if (httpOnly) parts.push("HttpOnly");
    if (sec) parts.push("Secure");
    return parts.join("; ");
  }

  // ---------------------------------------------------------------- helpers

  /** The whole request body, capped. Photos are the only big ones (§8.8). */
  async function readBody(req) {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > MAX_BODY) throw new HttpError(413, "err.photo_too_big");
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new HttpError(413, "err.photo_too_big");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** A POST body -> { fields, files }. Accepts urlencoded and multipart (§5.4). */
  async function readForm(req) {
    const type = String(req.headers["content-type"] || "");
    const body = await readBody(req);
    if (type.toLowerCase().startsWith("multipart/form-data")) {
      const boundary = boundaryOf(type);
      if (!boundary) throw new HttpError(400, "err.internal");
      try {
        const { fields, files } = parseMultipart(body, boundary, { maxFile: MAX_PHOTO });
        return { fields, files };
      } catch (e) {
        if (e instanceof MultipartError && e.code === "file_too_large") throw new HttpError(413, "err.photo_too_big");
        throw new HttpError(400, "err.internal");
      }
    }
    // A repeated key (several downscaled `photo_data` fields) becomes an array, the
    // same shape parseMultipart returns.
    const fields = {};
    for (const [k, v] of new URLSearchParams(body.toString("utf8"))) {
      if (fields[k] === undefined) fields[k] = v;
      else if (Array.isArray(fields[k])) fields[k].push(v);
      else fields[k] = [fields[k], v];
    }
    return { fields, files: {} };
  }

  /**
   * The photo of a form: an uploaded file, the phone's downscaled `photo_data`
   * data-URL, or nothing. Throws 422 when the bytes are not JPEG/PNG/WebP.
   */
  /** One value, or every value of a repeated field (§5.4). */
  function asList(value) {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value : [value];
  }

  /**
   * Photos from a form (§8.8): every uploaded file plus every downscaled
   * `photo_data` field, in order. Returns [{bytes, ext}]; throws an HttpError the
   * caller turns into a field error.
   */
  function readPhotos(form, files) {
    const out = [];
    const check = (bytes) => {
      if (bytes.length > MAX_PHOTO) throw new HttpError(413, "err.photo_too_big");
      const kind = sniff(bytes);
      if (!kind) throw new HttpError(422, "err.bad_photo");
      out.push({ bytes, ext: kind.ext });
    };
    for (const up of asList(files && files.photo)) {
      if (up && up.bytes && up.bytes.length) check(up.bytes);
    }
    for (const raw of asList(form.photo_data)) {
      const text = String(raw ?? "").trim();
      if (!text) continue;
      const bytes = parseDataUrl(text);
      if (!bytes) throw new HttpError(422, "err.bad_photo");
      check(bytes);
    }
    if (out.length > MAX_PHOTOS) throw new HttpError(422, "err.photo_limit");
    return out;
  }

  /** Item fields from a form (§8.2). Returns {values, errors}. */
  function readItemFields(form) {
    const text = (k, max) => String(form[k] ?? "").trim().slice(0, max);
    const errors = {};
    const name = text("name", 200);
    const category = text("category", 100);
    if (!name) errors.name = "err.field_required";
    if (!category) errors.category = "err.field_required";
    const qtyRaw = String(form.qty ?? "1").trim();
    const qty = qtyRaw === "" ? 1 : Number(qtyRaw);
    if (!Number.isInteger(qty) || qty < 0 || qty > MAX_QTY) errors.qty = "err.qty_range";
    return {
      errors,
      values: {
        name,
        category,
        model: text("model", 200),
        serial: text("serial", 200),
        location: text("location", 200),
        status: STATUSES.includes(form.status) ? form.status : "available",
        held_by: text("held_by", 200),
        thanks_to: text("thanks_to", 200),
        for_sale: form.for_sale === "1" || form.for_sale === "on" ? 1 : 0,
        leaseable: form.leaseable === "1" || form.leaseable === "on" ? 1 : 0,
        qty_mode: QTY_MODES.includes(form.qty_mode) ? form.qty_mode : "count",
        qty: Number.isInteger(qty) && qty >= 0 && qty <= MAX_QTY ? qty : 1,
        notes: text("notes", 4000),
      },
    };
  }

  /** The §8.1 decision table for `/r/<code>`; `state` is 'bound' | 'deleted' | 'free'. */
  function resolveCode(codeParam) {
    const parsed = parseCode(cfg.codeSecret, codeParam);
    if (!parsed) return null;
    const item = store.itemForScan(parsed.code);
    return { parsed, item, state: item ? (item.deleted_at ? "deleted" : "bound") : "free" };
  }

  function resolveOr404(codeParam) {
    const r = resolveCode(codeParam);
    if (!r) throw new HttpError(404, "scan.not_found");
    return r;
  }

  /** A bound (live) item, or 404/410 per the table. */
  function boundOr410(codeParam) {
    const r = resolveOr404(codeParam);
    if (r.state === "deleted") throw new HttpError(410, "scan.deleted");
    if (r.state === "free") throw new HttpError(410, "scan.revoked");
    return r;
  }

  function flashFor(req, url) {
    const f = url.searchParams.get("flash");
    if (f === "+1") return "action.qty_plus";
    if (f === "-1") return "action.qty_minus";
    if (f === "photo") return "action.photo_saved";
    if (f === "photo_removed") return "action.photo_removed";
    if (f === "photo_replaced") return "action.photo_replaced";
    if (f === "photo_moved") return "action.photo_moved";
    if (f === "leased") return "lease.started_flash";
    if (f === "returned") return "lease.returned_flash";
    if (f === "lease_denied") return "lease.not_allowed";
    if (f === "event_created") return "events.flash.created";
    if (f === "event_updated") return "events.flash.updated";
    if (f === "event_started") return "events.flash.started";
    if (f === "event_closed") return "events.flash.closed";
    if (f === "event_cancelled") return "events.flash.cancelled";
    if (f === "event_item_added") return "events.flash.item_added";
    if (f === "event_item_removed") return "events.flash.item_removed";
    if (f === "event_out") return "events.flash.out";
    if (f === "event_returned") return "events.flash.returned";
    if (f === "event_checked") return "events.flash.checked";
    if (f === "event_already") return "events.flash.already";
    if (f === "event_round") return "events.flash.round";
    if (f === "event_missing") return "events.flash.missing";
    if (f === "event_found") return "events.flash.found";
    if (f === "event_lost") return "events.flash.lost";
    return null;
  }

  async function renderItem(req, res, status, session, { item, code, editing = false, confirm = null, errors = null, url = null }) {
    const c = ctxFor(req, session);
    const flash = url ? flashFor(req, url) : null;
    const photos = item ? store.photosOf(item.id) : [];
    const missingPhotoIds = new Set();
    if (session?.role === "admin" && photos.length) {
      const present = await storage.list();
      for (const p of photos) if (!present.has(p.name)) missingPhotoIds.add(p.id);
    }
    const leases = item ? store.openLeasesOf(item.id) : [];
    const leaseHistory = item ? store.leasesOf(item.id, 10) : [];
    const leaseError = url ? LEASE_ERRORS[url.searchParams.get("lease_err") || ""] || null : null;
    const eventHold = item ? store.openEventOf(item.id) : null;
    const eventHistory = item ? store.eventsOfItem(item.id, 10) : [];
    const audit = session?.role === "admin" && item ? store.auditOfItem(item.id, 20) : [];
    sendHtml(req, res, status, V.itemPage(c, { code, item, photos, missingPhotoIds, flash, errors, editing, confirm, leases, leaseHistory, leaseError, eventHold, eventHistory, audit }));
  }

  // ---------------------------------------------------------------- leases §8.14

  /** Preset durations the form offers, in hours (1 h, 4 h, 1 day, 1 week). */
  const LEASE_PRESETS = [1, 4, 24, 168];

  /** The duration a lease form asked for: the custom box wins over a preset chip. */
  function leaseHours(form) {
    const custom = Number(String(form.hours_custom ?? "").trim() || "0");
    if (Number.isFinite(custom) && custom > 0) return custom;
    const preset = Number(form.hours);
    return LEASE_PRESETS.includes(preset) ? preset : 1;
  }

  /** Store conflict codes -> the i18n key the item page shows in the lease panel. */
  const LEASE_ERRORS = {
    not_leaseable: "lease.err.not_leaseable",
    no_qty: "lease.err.no_qty",
    qty_range: "lease.err.qty_range",
    hours_range: "lease.err.hours_range",
    borrower_required: "lease.err.borrower_required",
    already_returned: "lease.err.already_returned",
    not_found: "err.not_found",
    deleted: "scan.deleted",
  };

  /**
   * §8.14: a signed-in person lends an item out. The borrower defaults to their own
   * name (the phone case) but the form may name someone else, since a friend without
   * an account can take the drill home. POST-redirect-GET, so a refresh cannot lend
   * twice; a refusal comes back as `?lease_err=`, not a re-rendered form.
   */
  function postLease(req, res, session, { code: codeParam, form }) {
    const { item } = boundOr410(codeParam);
    const borrower = String(form.borrower ?? "").trim().slice(0, 100) || session.name;
    const qty = Number(String(form.qty ?? "1").trim() || "1");
    try {
      const lease = store.startLease(item.id, {
        qty,
        borrower,
        hours: leaseHours(form),
        actor: session.sub,
        channel: "web",
      });
      log("info", "lease.start", { id: lease.id, code: item.code, qty: lease.qty, hours: leaseHours(form), channel: "web", actor: session.sub });
      redirect(res, `/r/${item.code.toLowerCase()}?flash=leased`);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      log("info", "lease.refused", { code: item.code, reason: e.message, actor: session.sub });
      redirect(res, `/r/${item.code.toLowerCase()}?lease_err=${encodeURIComponent(e.message)}`);
    }
  }

  /**
   * §8.14: mark a loan returned. Admins only in the web app — the tablet uses
   * `POST /api/v1/leases/:id/return` with a kiosk token — because the return happens
   * where the object physically is, and a phone should not be able to close a loan
   * it never handed back.
   */
  function postLeaseReturn(req, res, session, { id, form }) {
    const back = safeBack(req) || "/leases";
    try {
      const lease = store.returnLease(Number(id), { actor: session.sub, channel: "web" });
      log("info", "lease.return", { id: lease.id, code: lease.code, qty: lease.qty, channel: "web", actor: session.sub });
      redirect(res, `${back}${back.includes("?") ? "&" : "?"}flash=returned`);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      log("info", "lease.return_refused", { id: Number(id), reason: e.message, actor: session.sub });
      redirect(res, `${back}${back.includes("?") ? "&" : "?"}lease_err=${encodeURIComponent(e.message)}`);
    }
  }

  /** §8.14: the admin leases page — open, overdue, returned or everything. */
  function handleLeases(req, res, session, url) {
    const rawState = url.searchParams.get("state") || "open";
    const state = ["open", "overdue", "closed", "all"].includes(rawState) ? rawState : "open";
    const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const opts = { state, q };
    const total = store.listLeases({ ...opts, count: true });
    const rows = store.listLeases({ ...opts, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
    const c = ctxFor(req, session, {
      leases: rows,
      leaseState: state,
      leaseQuery: q,
      leaseTotal: total,
      leasePage: page,
      leasePages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
      overdueCount: store.countOverdue(),
      flash: flashFor(req, url),
      leaseError: LEASE_ERRORS[url.searchParams.get("lease_err") || ""] || null,
    });
    sendHtml(req, res, 200, V.leasesPage(c));
  }

  /** §8.16: the admin audit log — every change, newest first. */
  function handleAudit(req, res, session, url) {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const rawAction = url.searchParams.get("action") || "";
    const action = AUDIT_ACTIONS.includes(rawAction) ? rawAction : "";
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const opts = { q, action };
    const total = store.listAudit({ ...opts, count: true });
    const rows = store.listAudit({ ...opts, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
    const c = ctxFor(req, session, {
      auditRows: rows,
      auditQuery: q,
      auditAction: action,
      auditTotal: total,
      auditPage: page,
      auditPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    });
    sendHtml(req, res, 200, V.auditPage(c));
  }

  // ---------------------------------------------------------------- handlers

  function handleHealthz(req, res) {
    db.prepare("SELECT 1").get();
    send(req, res, 200, "ok", { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  }

  /**
   * Per-item photo state for the list (§8.4), signed-in readers only: the warning
   * map (no photos at all, or rows whose files are gone) and the main-photo map
   * (first photo in display order, plus whether its file is on disk). One directory
   * read for the whole page, never a stat per item.
   */
  async function listPhotoState(rows) {
    const namesByItem = store.photoNamesByItem();
    const heads = store.photoHeads();
    const present = await storage.list();
    const warnings = new Map();
    const thumbs = new Map();
    for (const row of rows) {
      const names = namesByItem.get(row.id) || [];
      if (!names.length) {
        warnings.set(row.id, { total: 0, missing: 0 });
      } else {
        const missing = names.filter((n) => !present.has(n)).length;
        if (missing) warnings.set(row.id, { total: names.length, missing });
      }
      const head = heads.get(row.id);
      if (head) thumbs.set(row.id, { id: head.id, name: head.name, missing: !present.has(head.name) });
    }
    return { warnings, thumbs };
  }

  async function handleList(req, res, session, url) {
    const c = ctxFor(req, session);
    const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const category = (url.searchParams.get("category") || "").slice(0, 100);
    const rawStatus = url.searchParams.get("status") || "";
    const status = STATUSES.includes(rawStatus) ? rawStatus : "";
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const opts = { q, category, status, anon: !session, forSale: !session };
    const total = store.countFiltered(opts);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const rows = store.listLive({ ...opts, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
    // §8.4: "photos" is a real option, remembered in a cookie. Default on for
    // signed-in readers; anonymous visitors cannot fetch the bytes at all.
    const photoParam = url.searchParams.get("photos");
    const photoChoice = photoParam === "1" || photoParam === "0" ? photoParam : null;
    const showPhotos = Boolean(session) && (photoChoice ? photoChoice === "1" : cookie(req, COOKIE.photos) !== "0");
    const photoState = session ? await listPhotoState(rows) : null;
    const headers = photoChoice
      ? { "set-cookie": setCookie(COOKIE.photos, photoChoice, { maxAge: 31536000, httpOnly: false }) }
      : {};
    const bulk = url.searchParams.get("bulk") || "";
    const flash =
      bulk === "none"
        ? { key: "bulk.none" }
        : bulk === "fields"
          ? { key: "bulk.no_fields" }
          : /^\d+$/.test(bulk)
            ? { key: "bulk.done", count: Number(bulk) }
            : null;
    sendHtml(
      req,
      res,
      200,
      V.listPage(c, {
        rows,
        total,
        page,
        pages,
        filters: { q, category, status },
        photoWarnings: photoState ? photoState.warnings : null,
        photoThumbs: photoState ? photoState.thumbs : null,
        showPhotos,
        flash,
      }),
      headers,
    );
  }

  function handleScan(req, res, session, url, codeParam) {
    const r = resolveOr404(codeParam);
    const confirm = url.searchParams.get("confirm");
    if (r.state === "deleted") {
      return sendHtml(req, res, 410, V.gonePage(ctxFor(req, session), { code: r.item.code, reason: "deleted" }));
    }
    // §8.1: a sticker retired by rebind must never fall through to the 200 "register me" page.
    if (r.state === "free" && store.isForgotten(r.parsed.code)) {
      return sendHtml(req, res, 410, V.gonePage(ctxFor(req, session), { code: r.parsed.code, reason: "revoked" }));
    }
    if (r.state === "free") {
      const code = r.parsed.code;
      if (!session) return sendHtml(req, res, 200, V.loginPrompt(ctxFor(req, session), codeParam));
      // Read-only accounts may look at an unbound sticker but must not claim it (§4.1).
      if (session.role !== "admin") {
        return sendHtml(req, res, 403, V.readOnlyPrompt(ctxFor(req, session), { code }));
      }
      return sendHtml(req, res, 200, V.registerPage(ctxFor(req, session), { code }));
    }
    const editing = session?.role === "admin" && url.searchParams.get("edit") === "1";
    const okConfirm = confirm === "rebind" || confirm === "delete" ? confirm : null;
    return renderItem(req, res, 200, session, { item: r.item, code: r.item.code, editing, confirm: okConfirm, url });
  }

  /** `GET /add` (§8.9): the phone's scan page, or the no-JS `?code=` fallback. */
  function handleAdd(req, res, session, url) {
    const c = ctxFor(req, session);
    if (url.searchParams.has("code")) {
      const code = normalizeScan(url.searchParams.get("code"));
      if (code && parseCode(cfg.codeSecret, code)) return redirect(res, `/r/${code.toLowerCase()}`);
      return sendHtml(req, res, 422, V.scanPage(c, { error: "scan.not_found" }));
    }
    return sendHtml(req, res, 200, V.scanPage(c, {}));
  }

  // ---------------------------------------------------------------- events §8.14a

  const EVENT_ERRORS = {
    name_required: "events.err.name_required",
    range: "events.err.range",
    not_found: "events.err.not_found",
    not_planned: "events.err.not_planned",
    not_active: "events.err.not_active",
    not_open: "events.err.not_open",
    event_has_out_items: "events.err.event_has_out_items",
    item_busy: "events.err.item_busy",
    item_not_available: "events.err.item_not_available",
    item_in_event: "events.err.item_in_event",
    not_in_event: "events.err.not_in_event",
    not_reserved: "events.err.not_reserved",
    not_out: "events.err.not_out",
    no_qty: "events.err.no_qty",
    qty_range: "events.err.qty_range",
    bad_state: "events.err.bad_state",
    bad_channel: "events.err.bad_channel",
    scan_mode: "events.err.scan_mode",
    deleted: "events.err.item_not_available",
  };

  const eventError = (url) => EVENT_ERRORS[url.searchParams.get("event_err") || ""] || null;

  function eventOr404(idParam) {
    const id = Number(idParam);
    const event = Number.isInteger(id) ? store.eventById(id) : null;
    if (!event) throw new HttpError(404, "events.err.not_found");
    return event;
  }

  /** ISO -> the value a datetime-local input expects, in La Paz wall time. */
  function localDateTime(iso) {
    return localInput(iso);
  }

  function eventValues(event = null) {
    return {
      name: event?.name || "",
      place: event?.place || "",
      starts_at: localDateTime(event?.starts_at),
      ends_at: localDateTime(event?.ends_at),
      notes: event?.notes || "",
    };
  }

  /** Event fields from a form; dates are parsed as local wall time. */
  function readEventFields(form) {
    const text = (k, max) => String(form[k] ?? "").trim().slice(0, max);
    const values = {
      name: text("name", 200),
      place: text("place", 200),
      starts_at: String(form.starts_at ?? "").trim().slice(0, 40),
      ends_at: String(form.ends_at ?? "").trim().slice(0, 40),
      notes: text("notes", 4000),
    };
    const errors = {};
    if (!values.name) errors.name = "events.err.name_required";
    const starts = parseDateTime(values.starts_at);
    const ends = parseDateTime(values.ends_at);
    if (!Number.isFinite(starts) || !Number.isFinite(ends) || ends <= starts) errors.range = "events.err.range";
    return { values, errors };
  }

  function eventFormError(e, errors) {
    if (!(e instanceof Conflict)) throw e;
    if (e.message === "name_required") errors.name = "events.err.name_required";
    else if (e.message === "range") errors.range = "events.err.range";
    else throw e;
  }

  // ---------------------------------------------------------------- planner (§8.17)

  async function plannerPhotoState(c, items) {
    const present = await storage.list();
    const byItem = store.photosByItem();
    const heads = store.photoHeads();
    return items.map((it) => {
      const itemId = it.item_id ?? it.id;
      const photos = [];
      const all = byItem.get(itemId) || [];
      for (const p of all) {
        if (present.has(p.name)) photos.push(c.photoUrl(p.name, it.code, p.id));
      }
      const head = heads.get(itemId);
      if (!photos.length && head && present.has(head.name)) {
        photos.push(c.photoUrl(head.name, it.code, head.id));
      }
      const photo_url = photos[0] || "";
      return { ...it, item_id: itemId, photo_url, photos };
    });
  }

  async function plannerState(c, plan) {
    if (!plan) return null;
    return { ...plan, items: await plannerPhotoState(c, plan.items) };
  }

  function plannerPlansFor(c, plans) {
    return plans.map((p) => ({
      ...p,
      updated_label: formatDateTime(c.lang, p.updated_at),
      counts_label: c.t("planner.plan_counts", { boxes: p.box_count || 0, items: p.item_count || 0 }),
    }));
  }

  async function plannerPalette(c) {
    const rows = store.listLive({ limit: 50, offset: 0 });
    return plannerPhotoState(c, rows);
  }

  async function handlePlanner(req, res, session) {
    const lastId = session && session.sub ? store.lastPlanId(session.sub) : null;
    if (lastId && store.plannerPlan(lastId)) {
      redirect(res, `/planner/${lastId}`);
      return;
    }
    const c = ctxFor(req, session);
    const [palette] = await Promise.all([plannerPalette(c)]);
    sendHtml(req, res, 200, V.plannerPage(c, {
      plan: null,
      plans: plannerPlansFor(c, store.plannerPlans()),
      palette,
    }));
  }

  async function handlePlannerPlan(req, res, session, url, { id }) {
    const plan = store.plannerPlan(id);
    const c = ctxFor(req, session);
    if (!plan) return sendHtml(req, res, 404, V.plannerMissingPage(c));
    store.setLastPlan(session.sub, plan.id);
    const [state, palette] = await Promise.all([plannerState(c, plan), plannerPalette(c)]);
    sendHtml(req, res, 200, V.plannerPage(c, {
      plan: state,
      plans: plannerPlansFor(c, store.plannerPlans()),
      palette,
    }));
  }

  async function postPlannerNew(req, res, session, { form, wantsJson }) {
    const c = ctxFor(req, session);
    const name = String(form.name ?? "").trim().slice(0, 120) || c.t("planner.untitled");
    const created = store.createPlan(name);
    store.setLastPlan(session.sub, created.id);
    const plan = await plannerState(c, created);
    if (wantsJson) return sendJson(req, res, 200, { ok: true, plan });
    redirect(res, `/planner/${plan.id}`);
  }

  async function handlePlannerPlansApi(req, res, session) {
    const c = ctxFor(req, session);
    sendJson(req, res, 200, { plans: plannerPlansFor(c, store.plannerPlans()) });
  }

  async function postPlannerMutate(req, res, session, { form }) {
    let payload;
    try {
      payload = JSON.parse(String(form.payload ?? ""));
    } catch {
      return sendJson(req, res, 400, { error: "bad_request" });
    }
    if (!payload || typeof payload !== "object") return sendJson(req, res, 400, { error: "bad_request" });
    const planId = Number(payload.plan_id);
    const action = String(payload.action ?? "");
    const input = payload.input && typeof payload.input === "object" ? payload.input : {};
    let result;
    try {
      result = store.plannerMutate(planId, payload.revision, action, input);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      const status = e.message === "stale_revision" ? 409 : e.message === "plan_deleted" ? 410 : e.message === "box_not_found" || e.message === "item_not_found" ? 404 : 422;
      return sendJson(req, res, status, { error: e.message });
    }
    if (!result) return sendJson(req, res, 200, { ok: true, deleted: true });
    const c = ctxFor(req, session);
    sendJson(req, res, 200, { ok: true, plan: await plannerState(c, result) });
  }

  async function postPlannerSearch(req, res, session, { form }) {
    const q = String(form.q ?? "").trim().slice(0, 100);
    const c = ctxFor(req, session);
    const rows = store.listLive({ q, limit: 50, offset: 0 });
    const total = store.countFiltered({ q });
    sendJson(req, res, 200, { items: await plannerPhotoState(c, rows), total });
  }

  /** GET /events: list and filter events. */
  function handleEvents(req, res, session, url) {
    const rawState = url.searchParams.get("state") || "all";
    const state = ["planned", "active", "closed", "cancelled", "all"].includes(rawState) ? rawState : "all";
    const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const total = store.listEvents({ state, q, count: true });
    const rows = store.listEvents({ state, q, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
    const c = ctxFor(req, session, {
      events: rows,
      eventState: state,
      eventQuery: q,
      eventTotal: total,
      eventPage: page,
      eventPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
      flash: flashFor(req, url),
    });
    sendHtml(req, res, 200, V.eventsPage(c));
  }

  /** GET /events/:id: event, its item table and lifecycle controls. */
  function handleEvent(req, res, session, url, { id }) {
    const event = eventOr404(id);
    const items = store.eventItems(event.id);
    const counts = store.eventCounts(event.id);
    const round = event.check_started_at ? Date.parse(event.check_started_at) : null;
    const checked = round
      ? items.filter((r) => r.state === "out" && r.last_checked_at && Date.parse(r.last_checked_at) >= round).length
      : 0;
    const c = ctxFor(req, session, {
      event,
      eventItems: items,
      eventCounts: counts,
      eventChecked: checked,
      flash: flashFor(req, url),
      eventError: eventError(url),
    });
    sendHtml(req, res, 200, V.eventPage(c));
  }

  function handleEventNew(req, res, session) {
    const c = ctxFor(req, session);
    sendHtml(req, res, 200, V.eventFormPage(c, { event: null, values: eventValues(), errors: {} }));
  }

  function postEventCreate(req, res, session, { form }) {
    const { values, errors } = readEventFields(form);
    if (Object.keys(errors).length) {
      return sendHtml(req, res, 422, V.eventFormPage(ctxFor(req, session), { event: null, values, errors }));
    }
    let event;
    try {
      event = store.createEvent({
        name: values.name,
        place: values.place,
        startsAt: values.starts_at,
        endsAt: values.ends_at,
        notes: values.notes,
        actor: session.sub,
      });
    } catch (e) {
      eventFormError(e, errors);
      return sendHtml(req, res, 422, V.eventFormPage(ctxFor(req, session), { event: null, values, errors }));
    }
    redirect(res, `/events/${event.id}?flash=event_created`);
  }

  function handleEventEdit(req, res, session, url, { id }) {
    const event = eventOr404(id);
    if (event.state !== "planned") return redirect(res, `/events/${event.id}?event_err=not_planned`);
    const c = ctxFor(req, session);
    sendHtml(req, res, 200, V.eventFormPage(c, { event, values: eventValues(event), errors: {} }));
  }

  function postEventUpdate(req, res, session, { id, form }) {
    const event = eventOr404(id);
    if (event.state !== "planned") return redirect(res, `/events/${event.id}?event_err=not_planned`);
    const { values, errors } = readEventFields(form);
    if (Object.keys(errors).length) {
      return sendHtml(req, res, 422, V.eventFormPage(ctxFor(req, session), { event, values, errors }));
    }
    try {
      store.updateEvent(event.id, {
        name: values.name,
        place: values.place,
        startsAt: values.starts_at,
        endsAt: values.ends_at,
        notes: values.notes,
      }, session.sub);
    } catch (e) {
      eventFormError(e, errors);
      return sendHtml(req, res, 422, V.eventFormPage(ctxFor(req, session), { event, values, errors }));
    }
    redirect(res, `/events/${event.id}?flash=event_updated`);
  }

  function postEventStart(req, res, session, { id }) {
    const event = eventOr404(id);
    try {
      store.startEvent(event.id, session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=event_started`);
  }

  function postEventClose(req, res, session, { id }) {
    const event = eventOr404(id);
    try {
      store.closeEvent(event.id, session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=event_closed`);
  }

  function postEventCancel(req, res, session, { id }) {
    const event = eventOr404(id);
    try {
      store.cancelEvent(event.id, session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=event_cancelled`);
  }

  function postEventAdd(req, res, session, { id, form }) {
    const event = eventOr404(id);
    const r = resolveCode(form.code);
    if (!r || r.state !== "bound") {
      return redirect(res, `/events/${event.id}?event_err=${r && r.state === "deleted" ? "deleted" : "not_found"}`);
    }
    try {
      store.addEventItem(event.id, r.item.id, form.qty, session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=event_item_added`);
  }

  function postEventRemove(req, res, session, { id, item }) {
    const event = eventOr404(id);
    try {
      store.removeEventItem(event.id, Number(item), session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=event_item_removed`);
  }

  function postEventMissing(req, res, session, { id, item, form }) {
    const event = eventOr404(id);
    try {
      store.markEventItemMissing(event.id, Number(item), form.missing === "1", session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=${form.missing === "1" ? "event_missing" : "event_found"}`);
  }

  function postEventLost(req, res, session, { id, item }) {
    const event = eventOr404(id);
    try {
      store.lostEventItem(event.id, Number(item), session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=event_lost`);
  }

  function postEventCheckStart(req, res, session, { id }) {
    const event = eventOr404(id);
    try {
      store.startEventCheck(event.id, session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      return redirect(res, `/events/${event.id}?event_err=${encodeURIComponent(e.message)}`);
    }
    redirect(res, `/events/${event.id}?flash=event_round`);
  }

  function scanCheckedCount(event, items) {
    if (!event.check_started_at) return 0;
    const round = Date.parse(event.check_started_at);
    return items.filter((r) => r.state === "out" && r.last_checked_at && Date.parse(r.last_checked_at) >= round).length;
  }

  /** The joined row used by the scan JSON, so `item` has the same shape as the API. */
  function eventItemView(eventId, itemId) {
    return store.eventItems(eventId).find((r) => r.item_id === Number(itemId)) || null;
  }

  function handleEventScan(req, res, session, url, { id }) {
    const event = eventOr404(id);
    const rawMode = url.searchParams.get("mode") || "out";
    if (!["out", "check", "return"].includes(rawMode)) throw new HttpError(422, "events.err.scan_mode");
    const mode = rawMode;
    if (event.state !== "active") throw new HttpError(409, "events.err.not_active");
    const items = store.eventItems(event.id);
    const c = ctxFor(req, session, {
      scanEvent: event,
      scanMode: mode,
      scanItems: items,
      scanCounts: store.eventCounts(event.id),
      scanChecked: scanCheckedCount(event, items),
      eventError: eventError(url),
      flash: flashFor(req, url),
    });
    sendHtml(req, res, 200, V.eventScanPage(c));
  }

  function postEventScan(req, res, session, { id, form, wantsJson }) {
    const event = eventOr404(id);
    const mode = form.mode;
    if (!["out", "check", "return"].includes(mode)) {
      if (wantsJson) return sendJson(req, res, 422, { error: { code: "bad_request", message: "unknown scan mode", reason: "bad_mode" } });
      throw new HttpError(422, "events.err.scan_mode");
    }
    const r = resolveCode(form.code);
    if (!r || r.state !== "bound") {
      if (wantsJson) return sendJson(req, res, 404, { error: { code: "not_found", message: "unknown sticker" } });
      return redirect(res, `/events/${event.id}/scan?mode=${mode}&event_err=not_found`);
    }
    let result;
    try {
      if (mode === "out") result = store.outEventItem(event.id, r.item.id, session.sub);
      else if (mode === "check") result = store.checkEventItem(event.id, r.item.id, session.sub);
      else result = store.returnEventItem(event.id, r.item.id, session.sub, "web");
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      if (wantsJson) return sendJson(req, res, 409, { error: { code: "conflict", message: e.message, reason: e.message } });
      return redirect(res, `/events/${event.id}/scan?mode=${mode}&event_err=${encodeURIComponent(e.message)}`);
    }
    const counts = store.eventCounts(event.id);
    if (wantsJson) {
      return sendJson(req, res, 200, {
        ok: true,
        code: r.item.code,
        state: result.row.state,
        already: Boolean(result.already),
        counts,
        item: eventItemView(event.id, r.item.id) || result.row,
      });
    }
    const flash = mode === "out" ? (result.already ? "event_already" : "event_out")
      : mode === "return" ? (result.already ? "event_already" : "event_returned")
        : "event_checked";
    redirect(res, `/events/${event.id}/scan?mode=${mode}&flash=${flash}`);
  }

  async function postRegister(req, res, session, { code: codeParam, form, files }) {
    const r = resolveOr404(codeParam);
    if (r.state === "deleted") throw new HttpError(410, "scan.deleted");
    if (r.state !== "free") throw new HttpError(409, "err.code_taken", { existing: r.item });
    const c = ctxFor(req, session);
    const { values, errors } = readItemFields(form);
    let photos = [];
    try {
      photos = readPhotos(form, files);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      errors.photo = e.key;
    }
    if (Object.keys(errors).length) {
      return sendHtml(req, res, 422, V.registerPage(c, { code: r.parsed.code, values, errors }));
    }
    let item;
    try {
      item = store.register(r.parsed.code, r.parsed.seq, values, session.sub);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      // Lost a race or a retired sticker: never a silent overwrite (§6.3 r3).
      const existing = store.itemByCode(r.parsed.code);
      if (existing && !existing.deleted_at) {
        return sendHtml(req, res, 409, V.takenPage(c, { code: r.parsed.code, existing }));
      }
      throw new HttpError(409, "err.code_taken", { existing });
    }
    await savePhotos(item, photos, session);
    log("info", "item.register", { code: item.code, actor: session.sub, photos: photos.length });
    redirect(res, `/r/${item.code.toLowerCase()}`);
  }

  /**
   * `POST /r/:code/photo` (§8.8): attach the photos of one pick, up to MAX_PHOTOS.
   * The form carries one `photo_data` field per picked file, so the whole batch
   * must be read, not just the first one: the picker offers several at a time.
   */
  async function postPhoto(req, res, session, { code: codeParam, form, files }) {
    const { item } = boundOr410(codeParam);
    const home = `/r/${item.code.toLowerCase()}`;
    const photos = readPhotos(form, files);
    if (!photos.length) throw new HttpError(422, "err.bad_photo");
    // Refuse an oversized pick whole rather than saving half of it silently.
    if (store.photosOf(item.id).length + photos.length > MAX_PHOTOS) {
      throw new HttpError(422, "err.photo_limit");
    }
    await savePhotos(item, photos, session);
    log("info", "item.photo_add", {
      code: item.code,
      photos: photos.length,
      bytes: photos.reduce((n, p) => n + p.bytes.length, 0),
      actor: session.sub,
    });
    redirect(res, `${home}?flash=photo`);
  }

  /** Save each photo's bytes, then its row: a row must never point at a missing file. */
  async function savePhotos(item, photos, session) {
    for (const photo of photos) {
      const name = await storage.save(item.id, photo.bytes, photo.ext);
      store.addPhoto(item.id, item.code, name, session.sub);
    }
  }

  /** `POST /r/:code/photo/:photo/delete` (§8.8): drop one photo and its file. */
  async function postPhotoDelete(req, res, session, { code: codeParam, photo: photoParam }) {
    const { item } = boundOr410(codeParam);
    const home = `/r/${item.code.toLowerCase()}`;
    const row = store.removePhoto(item.id, Number(photoParam), item.code, session.sub);
    if (!row) throw new HttpError(404, "err.not_found");
    await storage.remove(row.name);
    log("info", "item.photo_remove", { code: item.code, actor: session.sub });
    redirect(res, `${home}?flash=photo_removed`);
  }

  /**
   * `POST /r/:code/photo/:photo/move` (§8.8): reorder one photo. `dir=left|right`
   * swaps it with its neighbour; `dir=main` puts it first, which is also the photo
   * the main list shows. A move at the edge is a no-op, not an error.
   */
  function postPhotoMove(req, res, session, { code: codeParam, photo: photoParam, form }) {
    const { item } = boundOr410(codeParam);
    const home = `/r/${item.code.toLowerCase()}`;
    const dir = String(form.dir || "");
    if (!["left", "right", "main"].includes(dir)) throw new HttpError(422, "err.bad_move");
    const moved = store.movePhoto(item.id, Number(photoParam), item.code, dir, session.sub);
    if (!moved) throw new HttpError(404, "err.not_found");
    if (moved.moved) {
      log("info", "item.photo_move", {
        code: item.code,
        photo: moved.photo.id,
        from: moved.from + 1,
        to: moved.to + 1,
        actor: session.sub,
      });
    }
    redirect(res, `${home}?flash=photo_moved`);
  }

  /**
   * `POST /r/:code/photo/:photo/replace` (§8.8 recovery): put a new file behind an
   * existing photo row, keeping its id and position. One photo, written before the
   * row changes; the old file (usually already gone) is removed afterwards.
   */
  async function postPhotoReplace(req, res, session, { code: codeParam, photo: photoParam, form, files }) {
    const { item } = boundOr410(codeParam);
    const home = `/r/${item.code.toLowerCase()}`;
    const row = store.photosOf(item.id).find((p) => p.id === Number(photoParam));
    if (!row) throw new HttpError(404, "err.not_found");
    const photos = readPhotos(form, files);
    if (!photos.length) throw new HttpError(422, "err.bad_photo");
    if (photos.length > 1) throw new HttpError(422, "err.photo_replace_one");
    const replacement = photos[0];
    const name = await storage.save(item.id, replacement.bytes, replacement.ext);
    const old = store.replacePhoto(item.id, row.id, item.code, name, session.sub);
    if (!old) {
      await storage.remove(name);
      throw new HttpError(404, "err.not_found");
    }
    await storage.remove(old.name);
    log("info", "item.photo_replace", {
      code: item.code,
      photo: row.id,
      from: old.name,
      to: name,
      actor: session.sub,
    });
    redirect(res, `${home}?flash=photo_replaced`);
  }

  /** `GET /photo/:code/:photo` (§8.8): the bytes of one photo, admins only. */
  async function handlePhoto(req, res, session, url, { code: codeParam, photo: photoParam }) {
    const { item } = boundOr410(codeParam);
    const row = store.photosOf(item.id).find((p) => p.id === Number(photoParam));
    const info = row ? photoInfo(row.name) : null;
    if (!info) {
      if (row) log("warn", "photo.missing", { code: item.code, photo: row.id, name: row.name, reason: "bad_name" });
      throw new HttpError(404, "err.not_found");
    }
    let data;
    try {
      data = await storage.read(row.name);
    } catch (err) {
      // The row survived but its bytes did not: say so, with the name, so a lost
      // photo dir or an unreachable bucket is visible instead of a bare 404.
      log("warn", "photo.missing", { code: item.code, photo: row.id, name: row.name, reason: err.code || "read_failed" });
      throw new HttpError(404, "err.not_found");
    }
    if (!data) {
      log("warn", "photo.missing", { code: item.code, photo: row.id, name: row.name, reason: "not_found" });
      throw new HttpError(404, "err.not_found");
    }
    send(req, res, 200, data.bytes, { "content-type": data.mime, "cache-control": "private, max-age=300" });
  }

  function postEdit(req, res, session, { code: codeParam, form }) {
    const { item } = boundOr410(codeParam);
    const { values, errors } = readItemFields(form);
    if (Object.keys(errors).length) {
      return renderItem(req, res, 422, session, {
        item: { ...item, ...values },
        code: item.code,
        editing: true,
        errors,
      });
    }
    const updated = store.update(item.id, item.code, values, session.sub);
    log("info", "item.update", { code: updated.code, actor: session.sub });
    redirect(res, `/r/${updated.code.toLowerCase()}`);
  }

  function postStatus(req, res, session, { code: codeParam, form }) {
    const { item } = boundOr410(codeParam);
    if (!STATUSES.includes(form.status)) throw new HttpError(422, "err.field_required");
    store.setStatus(item.id, item.code, form.status, session.sub);
    log("info", "item.status", { code: item.code, status: form.status, actor: session.sub });
    redirect(res, `/r/${item.code.toLowerCase()}`);
  }

  /** §8.3: `qty` (absolute) xor `delta`; ±1 redirects with `?flash=`, fetch gets JSON. */
  function postQty(req, res, session, { code: codeParam, form, wantsJson }) {
    const { item } = boundOr410(codeParam);
    const hasQty = form.qty !== undefined && String(form.qty).trim() !== "";
    const hasDelta = form.delta !== undefined && String(form.delta).trim() !== "";
    const bad = () =>
      wantsJson
        ? sendJson(req, res, 422, { error: "err.qty_range" })
        : renderItem(req, res, 422, session, { item, code: item.code, errors: { qty: "err.qty_range" } });
    if (hasQty === hasDelta) return bad();
    let updated;
    if (hasDelta) {
      const delta = Number(form.delta);
      if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > MAX_QTY) return bad();
      updated = store.bumpQty(item.id, item.code, delta, session.sub);
    } else {
      const qty = Number(form.qty);
      if (!Number.isInteger(qty) || qty < 0 || qty > MAX_QTY) return bad();
      updated = store.setQty(item.id, item.code, qty, session.sub);
    }
    log("info", "item.qty", { code: item.code, qty: updated.qty, actor: session.sub });
    if (wantsJson) return sendJson(req, res, 200, { qty: updated.qty });
    const flash = hasDelta ? `?flash=${encodeURIComponent(form.delta)}` : "";
    redirect(res, `/r/${item.code.toLowerCase()}${flash}`);
  }

  /**
   * §8.4a: the list's row checkboxes plus one partial field set. Empty inputs mean
   * "leave unchanged", so a bulk move cannot accidentally blank a column; at least
   * one pick and one field are required.
   */
  function postBulk(req, res, session, { form }) {
    const ids = [...new Set(asList(form.id).map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_BULK);
    const text = (k, max) => String(form[k] ?? "").trim().slice(0, max);
    const fields = {};
    if (STATUSES.includes(form.status)) fields.status = form.status;
    const category = text("category", 100);
    if (category) fields.category = category;
    for (const [k, max] of [["location", 200], ["held_by", 200], ["thanks_to", 200]]) {
      const v = text(k, max);
      if (v) fields[k] = v;
    }
    if (form.for_sale === "1") fields.for_sale = 1;
    else if (form.for_sale === "0") fields.for_sale = 0;
    if (!ids.length) return redirect(res, "/?bulk=none");
    if (!Object.keys(fields).length) return redirect(res, "/?bulk=fields");
    const n = store.bulkUpdate(ids, fields, session.sub);
    log("info", "item.bulk_update", { count: n, fields: Object.keys(fields), actor: session.sub });
    redirect(res, `/?bulk=${n}`);
  }

  function postRebind(req, res, session, { code: codeParam, form }) {
    if (form.confirm !== "1") {
      // The first press only asks the confirmation question (§8.3, no confirm()).
      const r = resolveOr404(codeParam);
      if (r.state !== "bound") throw new HttpError(r.state === "deleted" ? 410 : 409, r.state === "deleted" ? "scan.deleted" : "err.code_taken");
      return renderItem(req, res, 200, session, { item: r.item, code: r.item.code, confirm: "rebind" });
    }
    const r = resolveOr404(codeParam);
    if (r.state === "deleted") throw new HttpError(410, "scan.deleted");
    const item = r.item || store.itemByCode(r.parsed.code);
    if (!item || item.deleted_at) throw new HttpError(409, "err.code_taken");
    let updated;
    try {
      updated = store.rebind(item, freshCode(cfg.codeSecret), session.sub);
    } catch (e) {
      if (e instanceof Conflict) throw new HttpError(409, "err.code_taken");
      throw e;
    }
    log("info", "item.rebind", { from: item.code, to: updated.code, actor: session.sub });
    redirect(res, `/r/${updated.code.toLowerCase()}`);
  }

  function postDelete(req, res, session, { code: codeParam, form }) {
    if (form.confirm !== "1") {
      const r = resolveOr404(codeParam);
      if (r.state !== "bound") throw new HttpError(r.state === "deleted" ? 410 : 409, r.state === "deleted" ? "scan.deleted" : "err.code_taken");
      return renderItem(req, res, 200, session, { item: r.item, code: r.item.code, confirm: "delete" });
    }
    const { item } = boundOr410(codeParam);
    store.softDelete(item.id, item.code, session.sub);
    log("info", "item.delete", { code: item.code, actor: session.sub });
    redirect(res, "/");
  }

  function postRestore(req, res, session, { code: codeParam }) {
    const r = resolveOr404(codeParam);
    if (r.state !== "deleted") throw new HttpError(r.state === "free" ? 410 : 409, r.state === "free" ? "scan.revoked" : "err.code_taken");
    try {
      store.restore(r.item.id, r.item.code, session.sub);
    } catch (e) {
      if (e instanceof Conflict) throw new HttpError(409, "err.code_taken");
      throw e;
    }
    log("info", "item.restore", { code: r.item.code, actor: session.sub });
    redirect(res, `/r/${r.item.code.toLowerCase()}`);
  }

  function postItemsNew(req, res, session) {
    const code = freshCode(cfg.codeSecret);
    log("info", "item.new_code", { actor: session.sub });
    redirect(res, `/r/${code.toLowerCase()}`);
  }

  function stickerHost() {
    try {
      return new URL(cfg.publicOrigin).host;
    } catch {
      return cfg.publicOrigin;
    }
  }

  function svgFor(stickers) {
    return V.sheetSvg(stickers, { host: stickerHost() });
  }

  function handleCodes(req, res, session, url) {
    const c = ctxFor(req, session);
    const sheet = parseSheetQuery(url.searchParams);
    if (sheet.mode === "range") return sendHtml(req, res, 422, V.errorPage(c, 422, "err.range"));
    if (sheet.mode === "form") return sendHtml(req, res, 200, V.codesFormPage(c, { n: sheet.n }));
    const stickers = sheetCodes(cfg.codeSecret, cfg.publicOrigin, sheet.n);
    sendHtml(req, res, 200, V.codesSheetPage(c, { stickers, n: sheet.n }));
  }

  function handleCodesSvg(req, res, session, url) {
    // `/codes/svg?code=X` is the single sticker of X's page (§8.3); with `n` it is a sheet.
    if (url.searchParams.has("code") && !url.searchParams.has("n")) return handleStickerSvg(req, res, session, url);
    const sheet = parseSheetQuery(url.searchParams);
    if (sheet.mode !== "sheet") {
      const key = sheet.mode === "range" ? "err.range" : "err.not_found";
      return sendHtml(req, res, 422, V.errorPage(ctxFor(req, session), 422, key));
    }
    const stickers = sheetCodes(cfg.codeSecret, cfg.publicOrigin, sheet.n);
    send(req, res, 200, svgFor(stickers), {
      "content-type": "image/svg+xml; charset=utf-8",
      "content-disposition": `attachment; filename="cosas-stickers-${sheet.n}.svg"`,
      "cache-control": "no-store",
    });
  }

  /** The sticker of one item's page (§8.3): `/codes/svg?code=<code>`. */
  function handleStickerSvg(req, res, session, url) {
    const parsed = parseCode(cfg.codeSecret, url.searchParams.get("code") || "");
    if (!parsed) throw new HttpError(404, "scan.not_found");
    const sticker = { code: parsed.code, url: stickerUrl(cfg.publicOrigin, parsed.code) };
    send(req, res, 200, svgFor([sticker]), { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" });
  }

  function csvCell(v) {
    return `"${String(v ?? "").replace(/"/g, '""')}"`;
  }

  function handleExport(req, res) {
    const cols = ["code", "name", "category", "model", "serial", "location", "status", "held_by", "thanks_to", "for_sale", "qty", "notes", "photos", "created_at", "updated_at"];
    const rows = db.prepare("SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id").all();
    const photoCount = store.photoCounts();
    const lines = [cols.join(",")];
    for (const r of rows) {
      const cells = cols.map((k) => csvCell(k === "photos" ? (photoCount.get(r.id) || 0) : r[k]));
      lines.push(cells.join(","));
    }
    const day = dateInZone();
    send(req, res, 200, lines.join("\r\n") + "\r\n", {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="cosas-${day}.csv"`,
      "cache-control": "no-store",
    });
  }

  // ------------------------------------------------------------- tokens (§8.13)

  /**
   * The tablet's one-shot setup payload: the server address and the credential in a
   * single string the QR can carry. Percent-encoded, so a slash in the base URL or a
   * base64url token character never breaks parsing on the other side.
   */
  function setupPayload(token) {
    const base = `${cfg.publicOrigin}/api/v1`;
    return `cosas://setup?v=1&url=${encodeURIComponent(base)}&token=${encodeURIComponent(token)}&kiosk=1`;
  }

  function handleTokens(req, res, session, url) {
    const c = ctxFor(req, session, {
      revokedId: Number(url.searchParams.get("revoked")) || 0,
      tokenList: tokens.list(),
    });
    sendHtml(req, res, 200, V.tokensPage(c));
  }

  function postTokens(req, res, session, { form }) {
    const name = String(form.name ?? "").trim().slice(0, 100);
    const scope = SCOPES.includes(form.scope) ? form.scope : "read";
    if (!name) {
      const c = ctxFor(req, session, { tokenList: tokens.list(), tokenError: "err.field_required", name, scope });
      return sendHtml(req, res, 422, V.tokensPage(c));
    }
    const made = tokens.create({ name, scope, actor: session.sub });
    log("info", "api_token.create", { id: made.row.id, name, scope, actor: session.sub });
    // The plaintext exists only in this response: it is not stored, so it cannot be
    // shown again. Rendering instead of redirecting keeps it in the one page.
    // A kiosk token additionally gets a one-time setup payload for the tablet (§8.13);
    // it is built from this response only and never persisted.
    const setup = scope === "kiosk" ? setupPayload(made.token) : null;
    const c = ctxFor(req, session, { tokenList: tokens.list(), createdToken: made.token, createdRow: made.row, setupPayload: setup });
    sendHtml(req, res, 201, V.tokensPage(c));
  }

  function postTokensRevoke(req, res, session, { id }) {
    const row = tokens.revoke(Number(id));
    log("info", "api_token.revoke", { id: Number(id), actor: session.sub, revoked: Boolean(row) });
    redirect(res, `/admin/tokens?revoked=${row ? row.id : 0}`);
  }

  async function handleLogin(req, res, url) {
    const next = safeNext(url.searchParams.get("next") || "/");
    const { verifier, challenge } = pkcePair();
    const state = newSecret(24);
    const tx = sign(cfg.sessionSecret, {
      state,
      verifier,
      next,
      nonce: newSecret(8),
      exp: Math.floor(now() / 1000) + TX_TTL_S,
    });
    // `?as=member` is a dev knob: the mock IdP reads it to issue a token without the
    // admin role (TESTING.md §5). A real Kanidm ignores unknown authorization params,
    // so this is inert in production.
    const authUrl = await oidc.authorizeUrl(state, challenge);
    const as = url.searchParams.get("as");
    redirect(res, as === "member" ? `${authUrl}&as=member` : authUrl, [
      setCookie(COOKIE.tx, tx, { maxAge: TX_TTL_S }),
    ]);
  }

  async function handleCallback(req, res, url) {
    const txRaw = cookie(req, COOKIE.tx);
    const tx = txRaw ? unsign(cfg.sessionSecret, txRaw, now()) : null;
    const clearTx = setCookie(COOKIE.tx, "", { maxAge: 0 });
    const idpError = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (idpError) {
      const err = new HttpError(403, "auth.denied");
      err.setCookies = [clearTx];
      err.reason = idpError;
      throw err;
    }
    if (!code || !state || !tx || tx.state !== state || typeof tx.verifier !== "string") {
      const err = new HttpError(403, "auth.denied");
      err.setCookies = [clearTx];
      err.reason = "state_mismatch_or_expired";
      throw err;
    }
    let claims;
    try {
      claims = await oidc.exchange(code, tx.verifier);
    } catch (e) {
      const err = new HttpError(403, "auth.denied");
      err.setCookies = [clearTx];
      err.reason = e instanceof OidcError ? e.kind : "exchange_failed";
      throw err;
    }
    // Diagnostic line for "I am in the admin group but the app says reader" (§5.3):
    // it names the configured group, the raw `groups` claim, the normalised names and
    // whether userinfo was consulted, so a wrong scope map or a wrong SPN is visible.
    const diag = roleDiagnostics(claims.claims, cfg.oidcAdminGroup);
    log("info", "auth.login", {
      sub: claims.sub,
      name: claims.name,
      userinfo: claims.sources?.userinfo ?? false,
      ...diag,
      // What we asked for and what the IdP says it granted: the two must overlap on a
      // groups scope, and a missing `groups` claim is nearly always one of them (§5.7).
      requested_scopes: cfg.oidcScopes,
      granted_scopes: claims.claims?.scopes ?? null,
      ...(diag.admin_group && diag.group_names.length === 0
        ? {
            hint: "no groups claim: request a groups scope (OIDC_SCOPES) AND grant it in `kanidm system oauth2 update-scope-map`",
          }
        : {}),
    });
    // §8.15: remember who signed in so the tablet can lend by name. A member row
    // is a convenience, never a gate: if the upsert fails the login still lands.
    try {
      store.upsertMember({
        sub: claims.sub,
        username: memberUsername(claims.claims),
        displayName: memberDisplayName(claims),
      });
    } catch (e) {
      log("error", "member.upsert_failed", { sub: claims.sub, error: e.message });
    }
    redirect(res, safeNext(typeof tx.next === "string" ? tx.next : "/"), [
      clearTx,
      setCookie(COOKIE.session, sessions.issue(claims), { maxAge: SESSION_TTL_S }),
    ]);
  }

  function handleLang(req, res, lang) {
    if (!LANGS.includes(lang)) throw new HttpError(404, "err.not_found");
    redirect(res, safeBack(req), [setCookie(COOKIE.lang, lang, { maxAge: 31536000, httpOnly: false })]);
  }

  function handleLogout(req, res) {
    redirect(res, "/", [setCookie(COOKIE.session, "", { maxAge: 0 })]);
  }

  async function handleStatic(req, res, pathname, url) {
    const rel = decodeURIComponent(pathname.slice("/static/".length));
    // public/ is flat: one segment, no dots in the name, known extension only.
    if (!rel || rel.includes("/") || rel.includes("\\") || rel.startsWith(".") || rel.includes("\0")) {
      throw new HttpError(404, "err.not_found");
    }
    const ext = extname(rel);
    if (!MIME[ext]) throw new HttpError(404, "err.not_found");
    const file = join(PUBLIC_DIR, rel);
    if (normalize(file) !== file || !file.startsWith(PUBLIC_DIR + sep)) throw new HttpError(404, "err.not_found");
    let data;
    try {
      data = await readFile(file);
    } catch {
      throw new HttpError(404, "err.not_found");
    }
    // A versioned URL can be cached forever: changing a file changes the URL (§8.11).
    const cache = url?.searchParams.get("v") === assets.version ? "public, max-age=31536000, immutable" : "public, max-age=300";
    send(req, res, 200, data, { "content-type": MIME[ext], "cache-control": cache });
  }

  /** `/manifest.webmanifest`, `/sw.js` and the vendored QR decoder. */
  async function handleRootFile(req, res, pathname) {
    const spec = ROOT_FILES[pathname];
    let data;
    try {
      data = await readFile(spec.file);
    } catch {
      throw new HttpError(404, "err.not_found");
    }
    let body = data;
    if (pathname === "/sw.js" || pathname === "/manifest.webmanifest") {
      const list = SW_ASSETS.map((p) => assets.url(p)).concat("/manifest.webmanifest");
      body = Buffer.from(
        data
          .toString("utf8")
          .replaceAll("__VERSION__", assets.version)
          .replace("__ASSETS__", () => JSON.stringify(list)),
      );
    }
    send(req, res, 200, body, { "content-type": spec.type, "cache-control": spec.cache });
  }

  // ---------------------------------------------------------------- routing
  const ROUTES = [
    ["GET", "/healthz", (req, res) => handleHealthz(req, res), "anon"],
    ["GET", "/", (req, res, s, url) => handleList(req, res, s, url), "anon"],
    ["GET", "/login", (req, res, s, url) => handleLogin(req, res, url), "anon"],
    ["GET", "/oidc/callback", (req, res, s, url) => handleCallback(req, res, url), "anon"],
    ["POST", "/logout", (req, res) => handleLogout(req, res), "anon"],
    ["GET", "/lang/:lang", (req, res, s, url, p) => handleLang(req, res, p.lang), "anon"],
    ["GET", "/r/:code", (req, res, s, url, p) => handleScan(req, res, s, url, p.code), "anon"],
    ["POST", "/r/:code/register", postRegister, "member"],
    ["POST", "/r/:code/edit", postEdit, "member"],
    ["POST", "/r/:code/status", postStatus, "member"],
    ["POST", "/r/:code/qty", postQty, "member"],
    ["POST", "/r/:code/photo", postPhoto, "member"],
    ["POST", "/r/:code/photo/:photo/replace", postPhotoReplace, "member"],
    ["POST", "/r/:code/photo/:photo/move", postPhotoMove, "member"],
    ["POST", "/r/:code/photo/:photo/delete", postPhotoDelete, "member"],
    ["POST", "/r/:code/rebind", postRebind, "member"],
    ["POST", "/r/:code/lease", postLease, "user"],
    ["POST", "/lease/:id/return", postLeaseReturn, "member"],
    ["POST", "/r/:code/delete", postDelete, "member"],
    ["POST", "/r/:code/restore", postRestore, "member"],
    ["GET", "/photo/:code/:photo", (req, res, s, url, p) => handlePhoto(req, res, s, url, p), "member"],
    ["POST", "/items/new", postItemsNew, "member"],
    ["POST", "/bulk", postBulk, "member"],
    ["GET", "/add", (req, res, s, url) => handleAdd(req, res, s, url), "member"],
    ["GET", "/planner", (req, res, s) => handlePlanner(req, res, s), "user"],
    ["GET", "/planner/api/plans", (req, res, s) => handlePlannerPlansApi(req, res, s), "user"],
    ["POST", "/planner/new", postPlannerNew, "user"],
    ["POST", "/planner/api/mutate", postPlannerMutate, "user"],
    ["POST", "/planner/api/search", postPlannerSearch, "user"],
    ["GET", "/planner/:id", (req, res, s, url, p) => handlePlannerPlan(req, res, s, url, p), "user"],
    ["GET", "/events", (req, res, s, url) => handleEvents(req, res, s, url), "user"],
    ["GET", "/events/new", (req, res, s) => handleEventNew(req, res, s), "member"],
    ["POST", "/events/new", postEventCreate, "member"],
    ["GET", "/events/:id", (req, res, s, url, p) => handleEvent(req, res, s, url, p), "user"],
    ["GET", "/events/:id/edit", (req, res, s, url, p) => handleEventEdit(req, res, s, url, p), "member"],
    ["POST", "/events/:id/edit", postEventUpdate, "member"],
    ["POST", "/events/:id/start", postEventStart, "member"],
    ["POST", "/events/:id/close", postEventClose, "member"],
    ["POST", "/events/:id/cancel", postEventCancel, "member"],
    ["POST", "/events/:id/check/start", postEventCheckStart, "user"],
    ["POST", "/events/:id/items", postEventAdd, "member"],
    ["POST", "/events/:id/items/:item/remove", postEventRemove, "member"],
    ["POST", "/events/:id/items/:item/missing", postEventMissing, "user"],
    ["POST", "/events/:id/items/:item/lost", postEventLost, "member"],
    ["GET", "/events/:id/scan", (req, res, s, url, p) => handleEventScan(req, res, s, url, p), "user"],
    ["POST", "/events/:id/scan", postEventScan, "user"],
    ["GET", "/manifest.webmanifest", (req, res, s, url) => handleRootFile(req, res, url.pathname), "anon"],
    ["GET", "/sw.js", (req, res, s, url) => handleRootFile(req, res, url.pathname), "anon"],
    ["GET", "/vendor/jsQR.js", (req, res, s, url) => handleRootFile(req, res, url.pathname), "anon"],
    ["GET", "/vendor/cropper.js", (req, res, s, url) => handleRootFile(req, res, url.pathname), "anon"],
    ["GET", "/vendor/cropper.css", (req, res, s, url) => handleRootFile(req, res, url.pathname), "anon"],
    ["GET", "/export.csv", (req, res) => handleExport(req, res), "member"],
    ["GET", "/codes", (req, res, s, url) => handleCodes(req, res, s, url), "member"],
    ["GET", "/codes/svg", (req, res, s, url) => handleCodesSvg(req, res, s, url), "member"],
    ["GET", "/leases", (req, res, s, url) => handleLeases(req, res, s, url), "member"],
    ["GET", "/audit", (req, res, s, url) => handleAudit(req, res, s, url), "member"],
    ["GET", "/admin/tokens", (req, res, s, url) => handleTokens(req, res, s, url), "member"],
    ["POST", "/admin/tokens", postTokens, "member"],
    ["POST", "/admin/tokens/:id/revoke", postTokensRevoke, "member"],
    ["GET", "/static/:file", (req, res, s, url) => handleStatic(req, res, url.pathname, url), "anon"],
  ];

  function matchRoute(method, pathname) {
    for (const [m, pattern, handler, auth] of ROUTES) {
      if (m !== method) continue;
      if (!pattern.includes(":")) {
        if (pattern === pathname) return { method: m, handler, auth, params: {} };
        continue;
      }
      const want = pattern.split("/");
      const got = pathname.split("/");
      if (want.length !== got.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < want.length; i++) {
        if (want[i].startsWith(":")) {
          if (!got[i]) {
            ok = false;
            break;
          }
          params[want[i].slice(1)] = got[i];
        } else if (want[i] !== got[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { method: m, handler, auth, params };
    }
    return null;
  }

  // SPEC.md §5.2: the CSP denies everything that is not listed, so a page can only
  // load its own stylesheet, scripts and images (a configured public photo origin is
  // added by contentSecurityPolicy()).
  const SECURITY_HEADERS = {
    "content-security-policy": contentSecurityPolicy(cfg),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  };

  async function dispatch(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    const route = matchRoute(req.method, url.pathname);
    if (!route) throw new HttpError(404, "err.not_found");

    // Sticker scans only (§10.3): POST actions stay bearer-token (CSRF) guarded, but
    // are not rate limited, so a bulk owner never locks their own session out.
    if (req.method === "GET" && url.pathname.startsWith("/r/")) {
      const ip = clientIp(req.socket?.remoteAddress, req.headers["x-forwarded-for"], cfg.trustProxy);
      const hit = rateLimit(ip);
      if (!hit.ok) {
        res.setHeader("retry-after", String(hit.retryAfter));
        throw new HttpError(429, "err.rate_limited");
      }
    }

    const session = sessions.read(req);
    let form = {};
    let files = {};
    if (req.method === "POST") {
      const parsed = await readForm(req);
      form = parsed.fields;
      files = parsed.files;
      if (!csrfValid(cfg.sessionSecret, cookie(req, COOKIE.session), form._csrf)) {
        log("warn", "csrf.rejected", { path: url.pathname, session: Boolean(session) });
        throw new HttpError(403, "err.csrf");
      }
    }
    // `member` means "admin only" (§4.1: only admins write). `user` is the one
    // exception: any signed-in person may start a loan from their phone (§8.14).
    if (route.auth === "member" && session?.role !== "admin") throw new HttpError(403, "err.forbidden");
    if (route.auth === "user" && !session) throw new HttpError(403, "err.forbidden");

    const wantsJson = String(req.headers.accept || "").includes("application/json");
    // The sticker is whichever code the URL carries, so every handler that needs it
    // passes it explicitly instead of relying on a shared argument position.
    if (route.method === "POST") return route.handler(req, res, session, { ...route.params, form, files, wantsJson });
    return route.handler(req, res, session, url, route.params);
  }

  // SPEC.md §8.13. Tokens are rows, never cookies: an admin creates them here and a
  // client sends them as `Authorization: Bearer cosas_…` to `/api/v1`.
  const tokens = createTokens(db);

  // SPEC.md §4.2: the Android app is a public OIDC client. Its Kanidm access
  // token is introspected on each cache miss, then treated as a personal
  // principal. A web login already created the member row; an app-only login
  // creates it here so the 30-day borrowing rule has a last_login_at.
  const appTokens = createAppTokens(cfg, {
    introspect: (token) => oidc.introspect(token),
    log,
    now,
    onLogin(principal) {
      const at = new Date(now()).toISOString();
      if (store.memberBySub(principal.sub)) {
        store.touchMember(principal.sub, at);
      } else {
        store.upsertMember({ sub: principal.sub, username: principal.name, displayName: principal.name, now: at });
      }
    },
  });

  // SPEC.md §8.12. The JSON API is a sibling of the page routes: it is matched
  // before `dispatch`, so no CSRF token or HTML error page applies to it.
  const api = createApi(cfg, { db, store, storage, tokens, appTokens, log, sessionOf: (req) => sessions.read(req), readForm, now });

  const server = createServer((req, res) => {
    const rid = randomUUID().slice(0, 8);
    const started = now();
    const pathname = (req.url || "").split("?")[0];
    // The API owns its headers (CORS, content-type, cache) and its errors, so it is
    // dispatched before the page pipeline adds the HTML-minded security headers.
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      res.on("finish", () => {
        log(cfg.logLevel === "debug" ? "info" : "debug", "http", {
          rid,
          method: req.method,
          path: pathname,
          status: res.statusCode,
          ms: now() - started,
          api: true,
        });
      });
      return api.serve(req, res);
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    res.setHeader("cache-control", "no-store");
    res.on("finish", () => {
      log(cfg.logLevel === "debug" ? "info" : "debug", "http", {
        rid,
        method: req.method,
        path: (req.url || "").split("?")[0],
        status: res.statusCode,
        ms: now() - started,
      });
    });
    dispatch(req, res).catch((e) => {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) {
        if (e.reason) log("warn", "auth.denied", { reason: e.reason });
        if (Array.isArray(e.setCookies)) res.setHeader("set-cookie", e.setCookies);
        try {
          const c = ctxFor(req, sessions.read(req));
          let extra = null;
          if (e.key === "err.csrf") {
            extra = html`<p><a class="button primary" href="/login">${c.t("auth.login_cta")}</a></p>`;
          } else if (e.key === "auth.denied") {
            extra = html`<p><a class="button primary" href="/login">${c.t("auth.login_cta")}</a></p>`;
          } else if (e.key === "err.code_taken" && e.meta?.existing) {
            const ex = e.meta.existing;
            extra = html`<p><a href="/r/${ex.code.toLowerCase()}">${ex.name || V.paddedCode(ex.code)}</a></p>`;
          } else if (e.key === "err.code_taken") {
            extra = html`<p>${c.t("err.code_taken")}</p>`;
          }
          return sendHtml(req, res, e.status, V.errorPage(c, e.status, e.key, extra));
        } catch (inner) {
          log("error", "http.error_render", { rid, error: String(inner) });
          return send(req, res, 500, "error", { "content-type": "text/plain; charset=utf-8" });
        }
      }
      log("error", "http.unhandled", { rid, path: req.url, error: e?.stack || String(e) });
      try {
        sendHtml(req, res, 500, V.errorPage(ctxFor(req, sessions.read(req)), 500, "err.internal"));
      } catch {
        res.destroy();
      }
    });
  });

  return { server, store };
}

function cookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/** §8.15: the username claim, or "" when the IdP has none. */
function memberUsername(claims) {
  const v = claims && claims.preferred_username;
  return typeof v === "string" ? v.trim().slice(0, 100) : "";
}

/**
 * §8.15: the name shown on the tablet. Prefer the full name, then the username,
 * then the email, then the subject; always trimmed and capped at 100 characters.
 */
function memberDisplayName(claims) {
  const raw = claims?.claims || {};
  for (const v of [raw.name, claims?.name, raw.preferred_username, raw.email, claims?.sub]) {
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 100);
  }
  return String(claims?.sub ?? "").slice(0, 100);
}

/** Same-origin path from Referer, for `GET /lang/:lang` (§8 route 5). */
function safeBack(req) {
  const ref = req.headers.referer;
  if (!ref) return "/";
  try {
    const u = new URL(ref);
    if (req.headers.host && u.host !== req.headers.host) return "/";
    const p = u.pathname + (u.search || "");
    return p.startsWith("/") && !p.startsWith("//") ? p.slice(0, 500) : "/";
  } catch {
    return "/";
  }
}


/** Open the database, explaining the usual container mistake when it fails. */
function openBootDb(cfg) {
  try {
    return openDb(cfg.dbPath);
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/unable to open|EACCES|EROFS|SQLITE_CANTOPEN/i.test(msg)) {
      log("error", "db.open_failed", {
        path: cfg.dbPath,
        error: msg,
        hint: `the directory holding ${cfg.dbPath} must be writable by uid ${process.getuid?.() ?? "node"}; a bind-mounted host directory created by Docker is owned by root, so run: mkdir -p data photos && sudo chown -R 1000:1000 data photos`,
      });
      process.exit(1);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Boot (`node server.js`, SPEC.md §10.1). Compose runs exactly this.

if (process.argv[1] && normalize(process.argv[1]) === normalize(fileURLToPath(import.meta.url))) {
  const cfg = loadConfig();
  // Always name the resolved storage backend: a PHOTO_DIR outside the container's mount
  // is invisible until the first recreation swallows the uploads, and this line is what
  // makes /app/photos versus /photos obvious in the log (SPEC.md §10.1).
  const storage = createStorage(cfg, log);
  log("info", "storage", { db: cfg.dbPath, ...storage.describe });
  const db = openBootDb(cfg);
  const oidc = new OidcClient(cfg, log);
  await oidc.init();
  const { server, store } = createApp(cfg, { db, oidc, storage });
  // Rows that point at no object mean the photo store moved or lost bytes: report it.
  try {
    const names = store.photoNames();
    const missing = await storage.missing(names);
    if (missing.length) {
      const detail = { backend: storage.kind, count: missing.length, sample: missing.slice(0, 5) };
      // Every row missing = the location is wrong or empty, not a few stray deletes.
      if (missing.length === names.length) {
        log("error", "photos.missing", {
          ...detail,
          hint:
            storage.kind === "s3"
              ? "no row has an object: check S3_ENDPOINT/S3_BUCKET/S3_PREFIX and run `npm run migrate-storage -- --to s3` if the photos are still on disk"
              : "no row has a file: PHOTO_DIR is probably not the directory that is actually mounted (a relative PHOTO_DIR like ./photos resolves inside the container, not to /photos); fix PHOTO_DIR and restore the files before the bytes are gone",
        });
      } else {
        log("warn", "photos.missing", detail);
      }
    }
  } catch (err) {
    log("warn", "photos.audit_failed", { error: String(err && err.message) });
  }
  // Drop photo objects no row points at (e.g. a crash between write and COMMIT, §8.8).
  try {
    const removed = await storage.collectGarbage(store.photoNames());
    if (removed) log("info", "photos.collected", { removed });
  } catch (err) {
    log("warn", "photos.collect_failed", { error: String(err && err.message) });
  }
  server.listen(cfg.port, () => log("info", "listening", { port: cfg.port, origin: cfg.publicOrigin }));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
