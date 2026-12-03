// Data access for items (SPEC.md §6.3). Raw SQL, prepared statements, one nowIso().
// Multi-row invariants run inside one explicit BEGIN/COMMIT.
//
// Code ownership: `items.code` is the canonical CURRENT code of the item (UNIQUE);
// `item_codes` is the claim of live items; a retired code survives only in
// `code_history` and `forgotten_codes`.
const EDITABLE = ["name", "category", "model", "serial", "location", "status", "held_by", "thanks_to", "for_sale", "leaseable", "qty_mode", "qty", "notes"];
/** Loan channels, kept in sync with the CHECK in migration 007 (§8.14). */
const LEASE_CHANNELS = ["web", "kiosk", "api"];
const STATUSES = ["available", "in_use", "broken", "missing"];
const QTY_MODES = ["count", "bin"];
/** Every action `items_audit` can store, in the order the audit filter lists them. */
const AUDIT_ACTIONS = [
  "register", "update", "bulk_update", "status", "qty", "photo_add", "photo_replace",
  "photo_remove", "photo_move", "delete", "restore", "rebind", "lease", "lease_return",
];

export const nowIso = () => new Date().toISOString();

export class Conflict extends Error {}

export function createStore(db, { log } = {}) {
  const stmt = {
    byCode: db.prepare("SELECT * FROM items WHERE code = ?"),
    byId: db.prepare("SELECT * FROM items WHERE id = ?"),
    forgotten: db.prepare("SELECT reason FROM forgotten_codes WHERE code = ?"),
    claim: db.prepare("SELECT item_id FROM item_codes WHERE code = ?"),
    liveClaim: db.prepare(
      "SELECT i.* FROM item_codes c JOIN items i ON i.id = c.item_id WHERE c.code = ? AND i.deleted_at IS NULL",
    ),
    insertItem: db.prepare(`INSERT INTO items
      (code, code_seq, name, category, model, serial, location, status, held_by, thanks_to, for_sale, leaseable, qty_mode, qty, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    photosOf: db.prepare("SELECT id, name, position, created_at FROM item_photos WHERE item_id = ? ORDER BY position, id"),
    photoById: db.prepare("SELECT id, name, position FROM item_photos WHERE id = ? AND item_id = ?"),
    nextPhotoPosition: db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS n FROM item_photos WHERE item_id = ?"),
    insertPhoto: db.prepare("INSERT INTO item_photos (item_id, name, created_at, position) VALUES (?, ?, ?, ?)"),
    updatePhoto: db.prepare("UPDATE item_photos SET name = ? WHERE id = ?"),
    deletePhoto: db.prepare("DELETE FROM item_photos WHERE id = ?"),
    insertCode: db.prepare("INSERT INTO item_codes (code, item_id, created_at) VALUES (?, ?, ?)"),
    forgetCode: db.prepare("INSERT INTO forgotten_codes (code, reason, at) VALUES (?, ?, ?)"),
    deleteCode: db.prepare("DELETE FROM item_codes WHERE code = ?"),
    insertHistory: db.prepare("INSERT INTO code_history (code, item_id, reason, at) VALUES (?, ?, ?, ?)"),
    history: db.prepare("SELECT item_id FROM code_history WHERE code = ?"),
    audit: db.prepare("INSERT INTO items_audit (code, action, actor, before, after, at) VALUES (?, ?, ?, ?, ?, ?)"),
    // Leases (§8.14).
    insertLease: db.prepare(`INSERT INTO leases
      (item_id, code, qty, borrower, actor, channel, token_id, started_at, due_at, notes, member_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    leaseById: db.prepare("SELECT * FROM leases WHERE id = ?"),
    openLeases: db.prepare("SELECT * FROM leases WHERE item_id = ? AND returned_at IS NULL ORDER BY started_at, id"),
    itemLeases: db.prepare("SELECT * FROM leases WHERE item_id = ? ORDER BY started_at DESC, id DESC LIMIT ?"),
    countOpen: db.prepare("SELECT count(*) AS n FROM leases WHERE item_id = ? AND returned_at IS NULL"),
    closeLease: db.prepare("UPDATE leases SET returned_at = ?, returned_by = ?, return_channel = ? WHERE id = ?"),
    // Members (§8.15): the set of people who have completed an OIDC login.
    upsertMember: db.prepare(`INSERT INTO members (sub, username, display_name, last_login_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(sub) DO UPDATE SET
        username      = excluded.username,
        display_name  = excluded.display_name,
        last_login_at = excluded.last_login_at,
        updated_at    = excluded.updated_at`),
    memberById: db.prepare("SELECT * FROM members WHERE id = ?"),
    memberBySub: db.prepare("SELECT * FROM members WHERE sub = ?"),
    touchMember: db.prepare("UPDATE members SET last_login_at = ?, updated_at = ? WHERE sub = ?"),
  };

  function audit(code, action, actor, before, after, at) {
    stmt.audit.run(code, action, actor, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, at);
  }

  function tx(fn) {
    db.exec("BEGIN");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  const isForgotten = (code) => Boolean(stmt.forgotten.get(code));
  const liveFor = (code) => stmt.liveClaim.get(code) || null;
  /** The item of the live claim on `code`, or null. */
  const ownerOf = (code) => {
    const claim = stmt.claim.get(code);
    return claim ? stmt.byId.get(claim.item_id) || null : null;
  };

  /** Free = no live item holds it and no retired sticker carries it. */
  const isFree = (code) => !liveFor(code) && !isForgotten(code);

  /**
   * Which item a scanned code shows (§8.1). A live claim wins; otherwise a retired
   * sticker that a *new* item was registered with shows that item (scan.reused);
   * else the item that owned it last (deleted → 410), or null (free → 404).
   */
  function itemForScan(code) {
    const live = liveFor(code);
    if (live) return { ...live, reused: isForgotten(code) ? "rebound" : null };
    const h = stmt.history.get(code);
    if (h) {
      const item = stmt.byId.get(h.item_id);
      if (item && !item.deleted_at && item.code === code) return { ...item, reused: "reused_code" };
      if (!item) return null;
    }
    return ownerOf(code) || stmt.byCode.get(code) || null;
  }

  /** The item for an exact known code (alias kept for callers of the old API). */
  const itemByCode = (code) => itemForScan(code) || undefined;

  function claimFree(code, seq, fields, actor, now) {
    const r = stmt.insertItem.run(
      code,
      seq,
      fields.name,
      fields.category,
      fields.model,
      fields.serial,
      fields.location,
      fields.status,
      fields.held_by,
      fields.thanks_to,
      fields.for_sale,
      fields.leaseable,
      fields.qty_mode,
      fields.qty,
      fields.notes,
      now,
      now,
    );
    const id = Number(r.lastInsertRowid);
    stmt.insertCode.run(code, id, now);
    audit(code, "register", actor, null, { ...fields }, now);
    return stmt.byId.get(id);
  }

  /**
   * Register a new item with the sticker's code (§6.3 r3).
   * - held by a live item                              -> Conflict('code_taken')
   * - retired by rebind, or held by a deleted item     -> the new item takes the
   *   sticker over (a repurposed sticker must show its current device).
   */
  function register(code, seq, fields, actor) {
    const now = nowIso();
    return tx(() => {
      if (liveFor(code)) throw new Conflict("code_taken");
      stmt.deleteCode.run(code); // predecessor (deleted or retired) loses the sticker
      return claimFree(code, seq, fields, actor, now);
    });
  }

  function update(id, code, fields, actor) {
    const before = stmt.byId.get(id);
    if (!before) return undefined;
    const now = nowIso();
    const set = EDITABLE.map((k) => `${k} = ?`).join(", ");
    db.prepare(`UPDATE items SET ${set}, updated_at = ? WHERE id = ?`).run(...EDITABLE.map((k) => fields[k]), now, id);
    audit(before.code, "update", actor, before, fields, now);
    return stmt.byId.get(id);
  }

  function setStatus(id, code, status, actor) {
    assertStatus(status);
    const before = stmt.byId.get(id);
    const now = nowIso();
    db.prepare("UPDATE items SET status = ?, updated_at = ? WHERE id = ?").run(status, now, id);
    audit(before ? before.code : code, "status", actor, before ? { status: before.status } : null, { status }, now);
    return stmt.byId.get(id);
  }

  /** delta is ±n; clamped to 0..100000. Returns the new row. */
  function bumpQty(id, code, delta, actor) {
    const before = stmt.byId.get(id);
    const now = nowIso();
    db.prepare("UPDATE items SET qty = min(100000, max(0, qty + ?)), updated_at = ? WHERE id = ?").run(delta, now, id);
    const after = stmt.byId.get(id);
    audit(
      before ? before.code : code,
      "qty",
      actor,
      before ? { qty: before.qty } : null,
      after && after.qty !== undefined ? { delta, qty: after.qty } : { delta },
      now,
    );
    return after;
  }

  function setQty(id, code, qty, actor) {
    const before = stmt.byId.get(id);
    const now = nowIso();
    db.prepare("UPDATE items SET qty = ?, updated_at = ? WHERE id = ?").run(qty, now, id);
    audit(before ? before.code : code, "qty", actor, before ? { qty: before.qty } : null, { qty }, now);
    return stmt.byId.get(id);
  }

  /** Columns the list's bulk form may change (§8.4a); everything else stays put. */
  const BULK_FIELDS = ["status", "category", "location", "held_by", "thanks_to", "for_sale"];

  /**
   * Apply a partial field set to several live items in one transaction. Fields
   * absent from `fields` are left untouched, so a blank bulk form input means
   * "unchanged", not "clear". Returns how many rows were updated.
   */
  function bulkUpdate(ids, fields, actor) {
    const cols = BULK_FIELDS.filter((k) => fields[k] !== undefined);
    if (!cols.length) return 0;
    const now = nowIso();
    const run = db.prepare(
      `UPDATE items SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    );
    return tx(() => {
      let n = 0;
      for (const id of ids) {
        const before = stmt.byId.get(id);
        if (!before || before.deleted_at) continue;
        run.run(...cols.map((k) => fields[k]), now, id);
        audit(before.code, "bulk_update", actor, before, Object.fromEntries(cols.map((k) => [k, fields[k]])), now);
        n++;
      }
      return n;
    });
  }

  /**
   * Photos of an item in display order (§8.8). The first row is the main photo,
   * the one the list shows; `position` is 1-based and independent of the row id.
   */
  const photosOf = (itemId) => stmt.photosOf.all(itemId);

  /** Attach an already-written file name to the end of the item's photo order. */
  function addPhoto(itemId, code, name, actor) {
    const now = nowIso();
    const position = stmt.nextPhotoPosition.get(itemId).n;
    stmt.insertPhoto.run(itemId, String(name), now, position);
    db.prepare("UPDATE items SET updated_at = ? WHERE id = ?").run(now, itemId);
    audit(code, "photo_add", actor, null, { name, position }, now);
    return stmt.photosOf.all(itemId);
  }

  /**
   * Move one photo one slot left/right, or to the front as the main photo
   * (§8.8). The whole order is rewritten inside the transaction, so a database
   * whose positions drifted (old rows, manual edits) comes out contiguous.
   * Returns null when the photo is not this item's; a no-op move changes nothing.
   */
  function movePhoto(itemId, photoId, code, direction, actor) {
    const rows = stmt.photosOf.all(itemId);
    const from = rows.findIndex((p) => p.id === Number(photoId));
    if (from < 0) return null;
    const to = direction === "left" ? from - 1 : direction === "right" ? from + 1 : direction === "main" ? 0 : -1;
    if (to < 0 || to >= rows.length) return { photo: rows[from], from, to: from, moved: false };
    if (to === from) return { photo: rows[from], from, to, moved: false };
    const now = nowIso();
    const moved = rows[from];
    tx(() => {
      rows.splice(to, 0, rows.splice(from, 1)[0]);
      const setPosition = db.prepare("UPDATE item_photos SET position = ? WHERE id = ?");
      rows.forEach((photo, i) => setPosition.run(i + 1, photo.id));
      db.prepare("UPDATE items SET updated_at = ? WHERE id = ?").run(now, itemId);
      audit(code, "photo_move", actor, { name: moved.name, position: from + 1 }, { name: moved.name, position: to + 1 }, now);
    });
    return { photo: moved, from, to, moved: true };
  }

  /**
   * Point one photo row at a freshly written file (§8.8 recovery). The row keeps its
   * id and position; returns the old row so the caller can delete the replaced file.
   */
  function replacePhoto(itemId, photoId, code, name, actor) {
    const row = stmt.photoById.get(Number(photoId), itemId);
    if (!row) return null;
    const now = nowIso();
    stmt.updatePhoto.run(String(name), row.id);
    db.prepare("UPDATE items SET updated_at = ? WHERE id = ?").run(now, itemId);
    audit(code, "photo_replace", actor, { name: row.name }, { name }, now);
    return row;
  }

  /** Detach one photo; returns the removed row (so the caller can delete the file). */
  function removePhoto(itemId, photoId, code, actor) {
    const row = stmt.photoById.get(Number(photoId), itemId);
    if (!row) return null;
    const now = nowIso();
    stmt.deletePhoto.run(row.id);
    db.prepare("UPDATE items SET updated_at = ? WHERE id = ?").run(now, itemId);
    audit(code, "photo_remove", actor, { name: row.name }, null, now);
    return row;
  }

  /** Every photo file name still referenced by a row — the keep-list for GC. */
  function photoNames() {
    return db.prepare("SELECT name FROM item_photos").all().map((r) => r.name);
  }

  /** item_id -> photo file names in display order, for the list (§8.4). */
  function photoNamesByItem() {
    const map = new Map();
    for (const r of db.prepare("SELECT item_id, name FROM item_photos ORDER BY item_id, position, id").all()) {
      const list = map.get(r.item_id);
      if (list) list.push(r.name);
      else map.set(r.item_id, [r.name]);
    }
    return map;
  }

  /**
   * item_id -> photo rows in display order (id, name, position, created_at).
   * One query, so an item list can carry every photo URL without N+1.
   */
  function photosByItem() {
    const map = new Map();
    for (const r of db.prepare("SELECT item_id, id, name, position, created_at FROM item_photos ORDER BY item_id, position, id").all()) {
      const list = map.get(r.item_id);
      if (list) list.push(r);
      else map.set(r.item_id, [r]);
    }
    return map;
  }

  /** item_id -> {id, name} of its first photo, the main one shown in the list (§8.4). */
  function photoHeads() {
    const map = new Map();
    for (const r of db.prepare("SELECT item_id, id, name FROM item_photos ORDER BY item_id, position, id").all()) {
      if (!map.has(r.item_id)) map.set(r.item_id, { id: r.id, name: r.name });
    }
    return map;
  }

  /** item_id -> photo count, for the CSV export. One query, not one per row. */
  function photoCounts() {
    const map = new Map();
    for (const r of db.prepare("SELECT item_id, count(*) AS n FROM item_photos GROUP BY item_id").all()) {
      map.set(r.item_id, r.n);
    }
    return map;
  }

  /**
   * Soft delete (§6.3 r4): the row stays, the claim goes away, so the code reads
   * as 410 until `restore` takes it back — unless a new item registers with the
   * same sticker first (register deletes the claim and shows the new item).
   */
  function softDelete(id, code, actor) {
    const before = stmt.byId.get(id);
    if (!before) return undefined;
    const now = nowIso();
    return tx(() => {
      db.prepare("UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
      stmt.deleteCode.run(before.code);
      audit(before.code, "delete", actor, before, null, now);
      return stmt.byId.get(id);
    });
  }

  /** Undo a soft delete; Conflict('code_taken') when a live item now owns the sticker. */
  function restore(id, code, actor) {
    const before = stmt.byId.get(id);
    if (!before) return undefined;
    const now = nowIso();
    return tx(() => {
      const owner = ownerOf(before.code);
      if ((owner && owner.id !== id) || isForgotten(before.code)) throw new Conflict("code_taken");
      db.prepare("UPDATE items SET deleted_at = NULL, updated_at = ? WHERE id = ?").run(now, id);
      stmt.insertCode.run(before.code, id, now);
      audit(before.code, "restore", actor, before, null, now);
      return stmt.byId.get(id);
    });
  }

  /**
   * Give the item a fresh code (§6.3 r2) in one transaction: the old sticker is
   * retired (410 from now on, forever), the item is bound to the new one.
   */
  function rebind(item, newCode, actor) {
    const before = stmt.byId.get(item.id);
    if (!before) return undefined;
    if (before.deleted_at) throw new Conflict("deleted");
    if (newCode === before.code) throw new Conflict("same_code");
    const now = nowIso();
    return tx(() => {
      if (!isFree(newCode)) throw new Conflict("code_taken");
      audit(before.code, "rebind", actor, before, { code: newCode }, now);
      stmt.forgetCode.run(before.code, "rebind", now);
      stmt.insertHistory.run(before.code, before.id, "rebind", now);
      stmt.deleteCode.run(before.code);
      stmt.insertCode.run(newCode, before.id, now);
      db.prepare("UPDATE items SET code = ?, updated_at = ? WHERE id = ?").run(newCode, now, before.id);
      return stmt.byId.get(before.id);
    });
  }

  // ------------------------------------------------------------- leases §8.14

  /** Longest loan the form and the API accept: one year. */
  const LEASE_MAX_HOURS = 24 * 365;

  /** Open loans of one item, oldest first — what the item page and the kiosk show. */
  const openLeasesOf = (itemId) => stmt.openLeases.all(itemId);

  const leaseById = (id) => stmt.leaseById.get(Number(id)) || null;

  /** Recent history of one item, newest first. */
  const leasesOf = (itemId, limit = 20) => stmt.itemLeases.all(itemId, limit);

  /**
   * Lend `qty` units of an item (§8.14). One transaction, three effects: the units
   * leave `items.qty`, the item becomes `in_use` with `held_by` naming the
   * borrower, and the `leases` row is the durable record. Throws `Conflict` with
   * a machine-readable code the callers map to their own errors.
   */
  function startLease(itemId, { qty = 1, borrower, hours, actor, channel, tokenId = null, notes = "", memberId = null }) {
    if (!LEASE_CHANNELS.includes(channel)) throw new Conflict("bad_channel");
    const name = String(borrower ?? "").trim().slice(0, 100);
    if (!name) throw new Conflict("borrower_required");
    const n = Number(qty);
    if (!Number.isInteger(n) || n < 1) throw new Conflict("qty_range");
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0 || h > LEASE_MAX_HOURS) throw new Conflict("hours_range");
    const now = nowIso();
    const due = new Date(Date.parse(now) + Math.round(h * 3600) * 1000).toISOString();
    return tx(() => {
      const item = stmt.byId.get(itemId);
      if (!item) throw new Conflict("not_found");
      if (item.deleted_at) throw new Conflict("deleted");
      if (!item.leaseable) throw new Conflict("not_leaseable");
      // Bins hold "some" units and their qty is a coarse count, but lending more
      // than a bin says it has is still a mistake.
      if (n > item.qty) throw new Conflict("no_qty");
      const r = stmt.insertLease.run(
        item.id,
        item.code,
        n,
        name,
        String(actor),
        channel,
        tokenId,
        now,
        due,
        String(notes ?? "").slice(0, 4000),
        memberId,
      );
      const id = Number(r.lastInsertRowid);
      db.prepare("UPDATE items SET qty = qty - ?, status = 'in_use', held_by = ?, updated_at = ? WHERE id = ?").run(n, name, now, item.id);
      audit(item.code, "lease", actor, null, { id, qty: n, borrower: name, due_at: due, channel, member_id: memberId }, now);
      return stmt.leaseById.get(id);
    });
  }

  /**
   * Close a loan and put the units back (§8.14). The item only leaves `in_use`
   * (and only forgets `held_by`) when this was its last open loan; a manual
   * `broken`/`missing` set by an admin survives the return.
   */
  function returnLease(leaseId, { actor, channel }) {
    if (!LEASE_CHANNELS.includes(channel)) throw new Conflict("bad_channel");
    const now = nowIso();
    return tx(() => {
      const lease = stmt.leaseById.get(Number(leaseId));
      if (!lease) throw new Conflict("not_found");
      if (lease.returned_at) throw new Conflict("already_returned");
      stmt.closeLease.run(now, String(actor), channel, lease.id);
      const item = stmt.byId.get(lease.item_id);
      if (item) {
        const open = stmt.countOpen.get(item.id).n;
        const free = open === 0;
        db.prepare("UPDATE items SET qty = min(100000, qty + ?), status = ?, held_by = ?, updated_at = ? WHERE id = ?").run(
          lease.qty,
          free && item.status === "in_use" ? "available" : item.status,
          free && item.held_by === lease.borrower ? "" : item.held_by,
          now,
          item.id,
        );
        audit(item.code, "lease_return", actor, { id: lease.id, qty: lease.qty, borrower: lease.borrower }, { qty: item.qty + lease.qty }, now);
      }
      return stmt.leaseById.get(lease.id);
    });
  }

  /**
   * The admin leases page (§8.14): open, overdue, closed or everything, optionally
   * filtered by a search over borrower, sticker and item name.
   */
  function listLeases(opts = {}) {
    const where = [];
    const args = [];
    if (opts.state === "open") where.push("l.returned_at IS NULL");
    else if (opts.state === "closed") where.push("l.returned_at IS NOT NULL");
    else if (opts.state === "overdue") {
      where.push("l.returned_at IS NULL AND l.due_at < ?");
      args.push(nowIso());
    }
    const q = String(opts.q ?? "").trim().slice(0, 100);
    if (q) {
      const pat = `%${escapeLike(q)}%`;
      where.push("(l.borrower LIKE ? ESCAPE '\\' OR l.code LIKE ? ESCAPE '\\' OR coalesce(i.name, '') LIKE ? ESCAPE '\\')");
      args.push(pat, pat, pat);
    }
    const filter = `FROM leases l LEFT JOIN items i ON i.id = l.item_id${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
    if (opts.count) return db.prepare(`SELECT count(*) AS n ${filter}`).get(...args).n;
    return db
      .prepare(`SELECT l.*, i.name AS item_name, i.category AS item_category ${filter} ORDER BY l.started_at DESC, l.id DESC LIMIT ? OFFSET ?`)
      .all(...args, opts.limit || 50, opts.offset || 0);
  }

  /** Open loans whose promise has passed — the number behind the overdue badge. */
  const countOverdue = () => db.prepare("SELECT count(*) AS n FROM leases WHERE returned_at IS NULL AND due_at < ?").get(nowIso()).n;

  // ------------------------------------------------------------ members §8.15

  /**
   * Record a completed OIDC login (§8.15). The `sub` is the identity; every other
   * field is refreshed from the claims on each login. `now` defaults to the clock
   * so the API tests can pin it.
   */
  function upsertMember({ sub, username = "", displayName, now = nowIso() }) {
    const key = String(sub ?? "").trim();
    if (!key) throw new Conflict("sub_required");
    const name = String(displayName ?? "").trim().slice(0, 100);
    if (!name) throw new Conflict("display_name_required");
    stmt.upsertMember.run(key, String(username ?? "").slice(0, 100), name, now, now, now);
    return stmt.memberBySub.get(key) || null;
  }

  const memberById = (id) => stmt.memberById.get(Number(id)) || null;
  const memberBySub = (sub) => stmt.memberBySub.get(String(sub)) || null;

  /**
   * Refresh `last_login_at` for an app user without overwriting the profile a
   * web login may have set. Returns null when the person has no member row yet.
   */
  function touchMember(sub, now = nowIso()) {
    const key = String(sub ?? "").trim();
    if (!key) return null;
    stmt.touchMember.run(now, now, key);
    return stmt.memberBySub.get(key) || null;
  }

  /** One page of members (§8.15), name order; `q` matches name or username. */
  function listMembers(opts = {}) {
    const where = [];
    const args = [];
    if (opts.q) {
      where.push("(display_name LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\')");
      const pat = `%${escapeLike(opts.q)}%`;
      args.push(pat, pat);
    }
    const filter = where.length ? `FROM members WHERE ${where.join(" AND ")}` : "FROM members";
    if (opts.count) return db.prepare(`SELECT count(*) AS n ${filter}`).get(...args).n;
    return db
      .prepare(`SELECT id, display_name, username, last_login_at ${filter} ORDER BY display_name COLLATE NOCASE, id LIMIT ? OFFSET ?`)
      .all(...args, opts.limit || 50, opts.offset || 0);
  }

  /**
   * §8.16: the audit log, newest first. An audit row keeps the code it happened
   * on; code_history maps a retired sticker back to the item, so a rebind moves
   * the old rows with the item instead of orphaning them.
   */
  function listAudit(opts = {}) {
    const where = [];
    const args = [];
    const q = String(opts.q ?? "").trim().slice(0, 100);
    if (q) {
      const pat = `%${escapeLike(q)}%`;
      where.push(`(a.code LIKE ? ESCAPE '\\' OR a.actor LIKE ? ESCAPE '\\' OR a.action LIKE ? ESCAPE '\\'
        OR coalesce(i.name, hi.name, '') LIKE ? ESCAPE '\\'
        OR coalesce(m.display_name, t.name, '') LIKE ? ESCAPE '\\'
        OR coalesce(a.before, '') LIKE ? ESCAPE '\\' OR coalesce(a.after, '') LIKE ? ESCAPE '\\')`);
      for (let i = 0; i < 7; i++) args.push(pat);
    }
    if (AUDIT_ACTIONS.includes(opts.action)) {
      where.push("a.action = ?");
      args.push(opts.action);
    }
    const filter = `FROM items_audit a
      LEFT JOIN items i ON i.code = a.code
      LEFT JOIN code_history h ON h.code = a.code
      LEFT JOIN items hi ON hi.id = h.item_id
      LEFT JOIN members m ON m.sub = a.actor
      LEFT JOIN api_tokens t ON a.actor = 'token:' || t.id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`;
    if (opts.count) return db.prepare(`SELECT count(*) AS n ${filter}`).get(...args).n;
    return db
      .prepare(`SELECT a.*,
          coalesce(i.id, hi.id) AS item_id,
          coalesce(i.name, hi.name) AS item_name,
          coalesce(i.code, hi.code) AS item_code,
          coalesce(i.status, hi.status) AS item_status,
          coalesce(i.qty, hi.qty) AS item_qty,
          coalesce(i.location, hi.location) AS item_location,
          coalesce(i.deleted_at, hi.deleted_at) AS item_deleted_at,
          coalesce(m.display_name, t.name, a.actor) AS actor_name
        ${filter} ORDER BY a.at DESC, a.id DESC LIMIT ? OFFSET ?`)
      .all(...args, opts.limit || 50, opts.offset || 0);
  }

  /** Every audit row that belongs to one item, including retired codes (§8.3). */
  function auditOfItem(itemId, limit = 20) {
    const codes = db
      .prepare("SELECT code FROM items WHERE id = ? UNION SELECT code FROM code_history WHERE item_id = ?")
      .all(itemId, itemId)
      .map((r) => r.code);
    if (!codes.length) return [];
    const marks = codes.map(() => "?").join(", ");
    return db
      .prepare(`SELECT a.*, coalesce(m.display_name, t.name, a.actor) AS actor_name
        FROM items_audit a
        LEFT JOIN members m ON m.sub = a.actor
        LEFT JOIN api_tokens t ON a.actor = 'token:' || t.id
        WHERE a.code IN (${marks}) ORDER BY a.at DESC, a.id DESC LIMIT ?`)
      .all(...codes, limit);
  }

  /** Total number of non-deleted items. */
  const countLive = () => db.prepare("SELECT count(*) AS n FROM items WHERE deleted_at IS NULL").get().n;
  /** Number of non-deleted items matching the same filters as listLive(). */
  const countFiltered = (opts = {}) => listLive({ ...opts, count: true });

  /** Distinct non-empty values for the autocomplete datalists (§8.5), live items
   *  only. `limit` keeps a form from embedding a huge <datalist> (0 = no limit). */
  const distinct = (column, limit = 0) =>
    db
      .prepare(`SELECT DISTINCT ${column} AS v FROM items WHERE ${column} <> '' AND deleted_at IS NULL ORDER BY v${limit ? " LIMIT ?" : ""}`)
      .all(...(limit ? [limit] : []))
      .map((r) => r.v);
  /** Last sequence number ever used, deleted items included (never reuse a seq). */

  function listLive(opts = {}) {
    // Anonymous visitors search the public subset only (§8.4).
    const cols = opts.anon
      ? ["name", "category", "location"]
      : ["name", "model", "serial", "category", "location", "held_by", "notes"];
    const where = ["deleted_at IS NULL"];
    const args = [];
    if (opts.q) {
      where.push(`(${cols.map((c) => `coalesce(${c}, '') LIKE ? ESCAPE '\\'`).join(" OR ")})`);
      const pat = `%${escapeLike(opts.q)}%`;
      for (const _ of cols) args.push(pat);
    }
    if (opts.category) {
      where.push("category = ?");
      args.push(opts.category);
    }
    if (opts.status) {
      assertStatus(opts.status);
      where.push("status = ?");
      args.push(opts.status);
    }
    // Anonymous visitors only get the public shop window (§8.4).
    if (opts.forSale) where.push("for_sale = 1");
    const filter = `FROM items WHERE ${where.join(" AND ")}`;
    if (opts.count) return db.prepare(`SELECT count(*) AS n ${filter}`).get(...args).n;
    return db
      .prepare(`SELECT * ${filter} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...args, opts.limit || 50, opts.offset || 0);
  }

  return {
    itemForScan,
    itemByCode,
    isFree,
    isForgotten,
    register,
    update,
    setStatus,
    bumpQty,
    setQty,
    bulkUpdate,
    photosOf,
    addPhoto,
    movePhoto,
    replacePhoto,
    removePhoto,
    photoNames,
    photoNamesByItem,
    photosByItem,
    photoHeads,
    photoCounts,
    softDelete,
    restore,
    rebind,
    listLive,
    countLive,
    countFiltered,
    distinct,
    // Audit (§8.16), read-only: entries are written by the mutators above.
    listAudit,
    auditOfItem,
    // Members (§8.15).
    upsertMember,
    touchMember,
    memberById,
    memberBySub,
    listMembers,
    // Leases (§8.14).
    startLease,
    returnLease,
    listLeases,
    openLeasesOf,
    leasesOf,
    leaseById,
    countOverdue,
  };
}

export function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}
function assertStatus(v) {
  if (!STATUSES.includes(v)) throw new RangeError(`bad status ${v}`);
}
export { STATUSES, QTY_MODES, EDITABLE, LEASE_CHANNELS, AUDIT_ACTIONS };
