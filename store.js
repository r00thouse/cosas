// Data access for items (SPEC.md §6.3). Raw SQL, prepared statements, one nowIso().
// Multi-row invariants run inside one explicit BEGIN/COMMIT.
//
// Code ownership: `items.code` is the canonical CURRENT code of the item (UNIQUE);
// `item_codes` is the claim of live items; a retired code survives only in
// `code_history` and `forgotten_codes`.
import { parseDateTime } from "./time.js";

const EDITABLE = ["name", "category", "model", "serial", "location", "status", "held_by", "thanks_to", "for_sale", "leaseable", "qty_mode", "qty", "notes"];
/** Loan channels, kept in sync with the CHECK in migration 007 (§8.14). */
const LEASE_CHANNELS = ["web", "kiosk", "api"];
const STATUSES = ["available", "in_use", "broken", "missing"];
const QTY_MODES = ["count", "bin"];
/** Every action `items_audit` can store, in the order the audit filter lists them. */
const AUDIT_ACTIONS = [
  "register", "update", "bulk_update", "status", "qty", "photo_add", "photo_replace",
  "photo_remove", "photo_move", "delete", "restore", "rebind", "lease", "lease_return",
  "event_out", "event_return", "event_missing", "event_found", "event_lost",
];

export const nowIso = () => new Date().toISOString();

/** Board geometry shared by the server clamps and public/planner.js. */
export const PLANNER = Object.freeze({
  W: 4000, H: 3000,
  CARD_W: 190, CARD_H: 140,
  BOX_MIN_W: 220, BOX_MIN_H: 190,
  BOX_HEADER_H: 36, BOX_PAD: 8,
  BOX_DEFAULT_W: 340, BOX_DEFAULT_H: 260,
});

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
    setLastPlan: db.prepare("UPDATE members SET last_plan_id = ? WHERE sub = ?"),
    // Events (§8.14a).
    insertEvent: db.prepare(`INSERT INTO events
      (name, place, starts_at, ends_at, notes, state, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?)`),
    eventById: db.prepare("SELECT * FROM events WHERE id = ?"),
    eventItems: db.prepare(`SELECT ei.*,
        i.status AS item_status, i.qty AS item_qty, i.location AS item_location,
        i.held_by AS item_held_by, i.deleted_at AS item_deleted_at
      FROM event_items ei JOIN items i ON i.id = ei.item_id
      WHERE ei.event_id = ? ORDER BY ei.name COLLATE NOCASE, ei.id`),
    eventItem: db.prepare("SELECT * FROM event_items WHERE event_id = ? AND item_id = ?"),
    eventItemInsert: db.prepare(`INSERT INTO event_items
      (event_id, item_id, code, name, qty, state, original_location, original_status, original_held_by, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?)`),
    eventItemByCode: db.prepare("SELECT * FROM event_items WHERE event_id = ? AND code = ?"),
    openEventRow: db.prepare(`SELECT ei.*, e.name AS event_name, e.state AS event_state
      FROM event_items ei JOIN events e ON e.id = ei.event_id
      WHERE ei.item_id = ? AND ei.state IN ('reserved','out') LIMIT 1`),
    itemEventHistory: db.prepare(`SELECT ei.*, e.name AS event_name, e.state AS event_state,
        e.starts_at AS event_starts_at, e.ends_at AS event_ends_at
      FROM event_items ei JOIN events e ON e.id = ei.event_id
      WHERE ei.item_id = ? ORDER BY e.starts_at DESC, ei.id DESC LIMIT ?`),
    eventCounts: db.prepare(`SELECT
        sum(CASE WHEN state = 'reserved' THEN 1 ELSE 0 END) AS reserved,
        sum(CASE WHEN state = 'out' THEN 1 ELSE 0 END) AS out,
        sum(CASE WHEN state = 'returned' THEN 1 ELSE 0 END) AS returned,
        sum(CASE WHEN state = 'released' THEN 1 ELSE 0 END) AS released,
        sum(CASE WHEN state = 'lost' THEN 1 ELSE 0 END) AS lost,
        sum(CASE WHEN state = 'out' AND missing_at IS NOT NULL THEN 1 ELSE 0 END) AS missing
      FROM event_items WHERE event_id = ?`),
    // Planner (§8.17).
    planById: db.prepare("SELECT * FROM plans WHERE id = ?"),
    planList: db.prepare(`SELECT p.*,
        (SELECT count(*) FROM plan_items pi JOIN items i ON i.id = pi.item_id
          WHERE pi.plan_id = p.id AND i.deleted_at IS NULL) AS item_count,
        (SELECT count(*) FROM plan_boxes pb WHERE pb.plan_id = p.id) AS box_count
      FROM plans p ORDER BY p.updated_at DESC, p.id DESC`),
    planBoxes: db.prepare("SELECT id, plan_id, label, x, y, w, h FROM plan_boxes WHERE plan_id = ? ORDER BY id"),
    planItems: db.prepare(`SELECT pi.id, pi.plan_id, pi.item_id, pi.box_id, pi.x, pi.y,
        i.code, i.name, i.model, i.category, i.status, i.location, i.qty
      FROM plan_items pi JOIN items i ON i.id = pi.item_id
      WHERE pi.plan_id = ? AND i.deleted_at IS NULL ORDER BY pi.id`),
    planBox: db.prepare("SELECT * FROM plan_boxes WHERE id = ? AND plan_id = ?"),
    planItem: db.prepare("SELECT * FROM plan_items WHERE id = ? AND plan_id = ?"),
    planItemByItem: db.prepare("SELECT * FROM plan_items WHERE plan_id = ? AND item_id = ?"),
    planBoxItems: db.prepare("SELECT * FROM plan_items WHERE plan_id = ? AND box_id = ? ORDER BY id"),
    plansOfItem: db.prepare("SELECT DISTINCT plan_id FROM plan_items WHERE item_id = ?"),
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
      if (openEventOf(id)) throw new Conflict("item_in_event");
      const planIds = stmt.plansOfItem.all(id).map((r) => r.plan_id);
      db.prepare("UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
      stmt.deleteCode.run(before.code);
      if (planIds.length) {
        db.prepare("DELETE FROM plan_items WHERE item_id = ?").run(id);
        const bump = db.prepare("UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?");
        for (const planId of planIds) bump.run(now, planId);
      }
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
      if (openEventOf(before.id)) throw new Conflict("item_in_event");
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
      if (openEventOf(item.id)) throw new Conflict("item_in_event");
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

  // ------------------------------------------------------------- events §8.14a

  const EVENT_STATES = ["planned", "active", "closed", "cancelled"];

  /** The one open event hold on an item, if any (reserved or out). */
  const openEventOf = (itemId) => stmt.openEventRow.get(itemId) || null;

  const eventById = (id) => stmt.eventById.get(Number(id)) || null;

  /** Item rows of one event, with the item's current status and location. */
  const eventItems = (eventId) => stmt.eventItems.all(Number(eventId));

  const eventItemOf = (eventId, itemId) => stmt.eventItem.get(Number(eventId), Number(itemId)) || null;

  /** Counts for the detail/scan pages; absent states come back as zero. */
  function eventCounts(eventId) {
    const row = stmt.eventCounts.get(Number(eventId)) || {};
    const out = {};
    for (const k of ["reserved", "out", "returned", "released", "lost", "missing"]) out[k] = Number(row[k] || 0);
    return out;
  }

  /** Event history of one item, newest first. */
  const eventsOfItem = (itemId, limit = 20) => stmt.itemEventHistory.all(itemId, limit);

  function cleanEventFields(fields) {
    const name = String(fields.name ?? "").trim().slice(0, 200);
    if (!name) throw new Conflict("name_required");
    const starts = parseDateTime(fields.startsAt ?? fields.starts_at);
    const ends = parseDateTime(fields.endsAt ?? fields.ends_at);
    if (!Number.isFinite(starts) || !Number.isFinite(ends) || ends <= starts) throw new Conflict("range");
    return {
      name,
      place: String(fields.place ?? "").trim().slice(0, 200),
      starts_at: new Date(starts).toISOString(),
      ends_at: new Date(ends).toISOString(),
      notes: String(fields.notes ?? "").slice(0, 4000),
    };
  }

  /** Create a planned event. Dates are informational; nothing starts by clock. */
  function createEvent({ name, place = "", startsAt, endsAt, notes = "", actor }) {
    const f = cleanEventFields({ name, place, startsAt, endsAt, notes });
    const now = nowIso();
    const r = stmt.insertEvent.run(f.name, f.place, f.starts_at, f.ends_at, f.notes, String(actor), now, now);
    return stmt.eventById.get(Number(r.lastInsertRowid));
  }

  /** Edit a planned event only; active metadata is frozen (§6.3 r11). */
  function updateEvent(id, fields, actor) {
    const before = stmt.eventById.get(Number(id));
    if (!before) throw new Conflict("not_found");
    if (before.state !== "planned") throw new Conflict("not_planned");
    const f = cleanEventFields({
      name: fields.name ?? before.name,
      place: fields.place ?? before.place,
      startsAt: fields.startsAt ?? fields.starts_at ?? before.starts_at,
      endsAt: fields.endsAt ?? fields.ends_at ?? before.ends_at,
      notes: fields.notes ?? before.notes,
    });
    const now = nowIso();
    db.prepare(`UPDATE events SET name = ?, place = ?, starts_at = ?, ends_at = ?, notes = ?, updated_at = ?
      WHERE id = ? AND state = 'planned'`).run(f.name, f.place, f.starts_at, f.ends_at, f.notes, now, before.id);
    return stmt.eventById.get(before.id);
  }

  function startEvent(id, actor) {
    const now = nowIso();
    const before = stmt.eventById.get(Number(id));
    if (!before) throw new Conflict("not_found");
    if (before.state !== "planned") throw new Conflict("not_planned");
    db.prepare(`UPDATE events SET state = 'active', started_at = ?, started_by = ?, updated_at = ?
      WHERE id = ? AND state = 'planned'`).run(now, String(actor), now, before.id);
    return stmt.eventById.get(before.id);
  }

  function releaseReserved(eventId, actor, now) {
    db.prepare(`UPDATE event_items SET state = 'released', released_at = ?, released_by = ?, updated_at = ?
      WHERE event_id = ? AND state = 'reserved'`).run(now, String(actor), now, eventId);
  }

  function closeEvent(id, actor) {
    const now = nowIso();
    return tx(() => {
      const before = stmt.eventById.get(Number(id));
      if (!before) throw new Conflict("not_found");
      if (before.state !== "active") throw new Conflict("not_active");
      const out = stmt.eventCounts.get(before.id).out || 0;
      if (out) throw new Conflict("event_has_out_items");
      releaseReserved(before.id, actor, now);
      db.prepare(`UPDATE events SET state = 'closed', closed_at = ?, closed_by = ?, updated_at = ?
        WHERE id = ? AND state = 'active'`).run(now, String(actor), now, before.id);
      return stmt.eventById.get(before.id);
    });
  }

  function cancelEvent(id, actor) {
    const now = nowIso();
    return tx(() => {
      const before = stmt.eventById.get(Number(id));
      if (!before) throw new Conflict("not_found");
      if (before.state !== "planned" && before.state !== "active") throw new Conflict("not_open");
      const out = stmt.eventCounts.get(before.id).out || 0;
      if (out) throw new Conflict("event_has_out_items");
      releaseReserved(before.id, actor, now);
      db.prepare(`UPDATE events SET state = 'cancelled', cancelled_at = ?, cancelled_by = ?, updated_at = ?
        WHERE id = ? AND state IN ('planned','active')`).run(now, String(actor), now, before.id);
      return stmt.eventById.get(before.id);
    });
  }

  /**
   * Reserve one whole item for an event (§8.14a). The item must be free: live,
   * available, no open loan and no other open event hold. The row snapshots where
   * it came from so return can put it back.
   */
  function addEventItem(eventId, itemId, qty, actor) {
    const n = Number(qty);
    const now = nowIso();
    return tx(() => {
      const event = stmt.eventById.get(Number(eventId));
      if (!event) throw new Conflict("not_found");
      if (event.state !== "planned" && event.state !== "active") throw new Conflict("not_open");
      const item = stmt.byId.get(Number(itemId));
      if (!item) throw new Conflict("not_found");
      if (item.deleted_at) throw new Conflict("deleted");
      if (!Number.isInteger(n) || n < 1 || n > 100000) throw new Conflict("qty_range");
      if (n > item.qty) throw new Conflict("qty_range");
      if (stmt.countOpen.get(item.id).n) throw new Conflict("item_busy");
      if (stmt.openEventRow.get(item.id)) throw new Conflict("item_busy");
      if (item.status !== "available") throw new Conflict("item_not_available");
      stmt.eventItemInsert.run(
        event.id,
        item.id,
        item.code,
        item.name,
        n,
        item.location,
        item.status,
        item.held_by,
        String(actor),
        now,
        now,
      );
      return stmt.eventItem.get(event.id, item.id);
    });
  }

  /** Remove a reservation that never left the lab. */
  function removeEventItem(eventId, itemId, actor) {
    return tx(() => {
      const event = stmt.eventById.get(Number(eventId));
      if (!event) throw new Conflict("not_found");
      if (event.state !== "planned" && event.state !== "active") throw new Conflict("not_open");
      const row = stmt.eventItem.get(event.id, Number(itemId));
      if (!row) throw new Conflict("not_in_event");
      if (row.state !== "reserved") throw new Conflict("not_reserved");
      db.prepare("DELETE FROM event_items WHERE id = ?").run(row.id);
      return row;
    });
  }

  /** Take the full reserved quantity out of the lab in one transaction. */
  function outEventItem(eventId, itemId, actor) {
    const now = nowIso();
    return tx(() => {
      const event = stmt.eventById.get(Number(eventId));
      if (!event) throw new Conflict("not_found");
      if (event.state !== "active") throw new Conflict("not_active");
      const row = stmt.eventItem.get(event.id, Number(itemId));
      if (!row) throw new Conflict("not_in_event");
      if (row.state === "out") return { row, already: true };
      if (row.state !== "reserved") throw new Conflict("not_reserved");
      const item = stmt.byId.get(row.item_id);
      if (!item || item.deleted_at) throw new Conflict("not_found");
      if (item.status !== "available") throw new Conflict("item_not_available");
      if (item.qty < row.qty) throw new Conflict("no_qty");
      db.prepare(`UPDATE items SET qty = qty - ?, status = 'in_use', held_by = ?, updated_at = ?
        WHERE id = ?`).run(row.qty, event.name, now, item.id);
      db.prepare(`UPDATE event_items SET state = 'out', checked_out_at = ?, checked_out_by = ?, updated_at = ?
        WHERE id = ?`).run(now, String(actor), now, row.id);
      audit(item.code, "event_out", actor, null, { event_id: event.id, event_name: event.name, qty: row.qty }, now);
      return { row: stmt.eventItem.get(event.id, item.id), already: false };
    });
  }

  /** Presence check: stamp the row and clear a missing flag. */
  function checkEventItem(eventId, itemId, actor) {
    const now = nowIso();
    return tx(() => {
      const event = stmt.eventById.get(Number(eventId));
      if (!event) throw new Conflict("not_found");
      if (event.state !== "active") throw new Conflict("not_active");
      const row = stmt.eventItem.get(event.id, Number(itemId));
      if (!row) throw new Conflict("not_in_event");
      if (row.state !== "out") throw new Conflict("not_out");
      const found = Boolean(row.missing_at);
      db.prepare(`UPDATE event_items SET last_checked_at = ?, last_checked_by = ?, missing_at = NULL,
        missing_by = NULL, updated_at = ? WHERE id = ?`).run(now, String(actor), now, row.id);
      if (found) audit(row.code, "event_found", actor, { missing_at: row.missing_at }, { event_id: event.id, event_name: event.name }, now);
      return { row: stmt.eventItem.get(event.id, row.item_id), found };
    });
  }

  /** Toggle the missing flag without changing the item or the hold state. */
  function markEventItemMissing(eventId, itemId, missing, actor) {
    const now = nowIso();
    return tx(() => {
      const event = stmt.eventById.get(Number(eventId));
      if (!event) throw new Conflict("not_found");
      if (event.state !== "active") throw new Conflict("not_active");
      const row = stmt.eventItem.get(event.id, Number(itemId));
      if (!row) throw new Conflict("not_in_event");
      if (row.state !== "out") throw new Conflict("not_out");
      const wanted = Boolean(missing);
      if (Boolean(row.missing_at) === wanted) return row;
      db.prepare("UPDATE event_items SET missing_at = ?, missing_by = ?, updated_at = ? WHERE id = ?").run(
        wanted ? now : null,
        wanted ? String(actor) : null,
        now,
        row.id,
      );
      audit(
        row.code,
        wanted ? "event_missing" : "event_found",
        actor,
        { missing_at: row.missing_at },
        { event_id: event.id, event_name: event.name },
        now,
      );
      return stmt.eventItem.get(event.id, row.item_id);
    });
  }

  /** Put one out item back, restoring its snapshot where it is still safe. */
  function returnEventItem(eventId, itemId, actor, channel = "web") {
    if (channel !== "web" && channel !== "api") throw new Conflict("bad_channel");
    const now = nowIso();
    return tx(() => {
      const event = stmt.eventById.get(Number(eventId));
      if (!event) throw new Conflict("not_found");
      if (event.state !== "active") throw new Conflict("not_active");
      const row = stmt.eventItem.get(event.id, Number(itemId));
      if (!row) throw new Conflict("not_in_event");
      if (row.state === "returned") return { row, already: true };
      if (row.state !== "out") throw new Conflict("not_out");
      const item = stmt.byId.get(row.item_id);
      const clearedMissing = Boolean(row.missing_at);
      if (item) {
        db.prepare(`UPDATE items SET qty = min(100000, qty + ?), location = ?,
          status = CASE WHEN status = 'in_use' THEN ? ELSE status END,
          held_by = CASE WHEN held_by = ? THEN ? ELSE held_by END,
          updated_at = ? WHERE id = ?`).run(
          row.qty,
          row.original_location,
          row.original_status,
          event.name,
          row.original_held_by,
          now,
          item.id,
        );
        audit(item.code, "event_return", actor, { qty: item.qty }, {
          event_id: event.id,
          event_name: event.name,
          qty: row.qty,
          location: row.original_location,
          cleared_missing: clearedMissing,
        }, now);
      }
      db.prepare(`UPDATE event_items SET state = 'returned', returned_at = ?, returned_by = ?,
        return_channel = ?, missing_at = NULL, missing_by = NULL, updated_at = ? WHERE id = ?`).run(
        now,
        String(actor),
        channel,
        now,
        row.id,
      );
      return { row: stmt.eventItem.get(event.id, row.item_id), already: false };
    });
  }

  /** Write off an out item; the units stay gone and the item becomes missing. */
  function lostEventItem(eventId, itemId, actor) {
    const now = nowIso();
    return tx(() => {
      const event = stmt.eventById.get(Number(eventId));
      if (!event) throw new Conflict("not_found");
      if (event.state !== "active") throw new Conflict("not_active");
      const row = stmt.eventItem.get(event.id, Number(itemId));
      if (!row) throw new Conflict("not_in_event");
      if (row.state !== "out") throw new Conflict("not_out");
      const item = stmt.byId.get(row.item_id);
      db.prepare(`UPDATE event_items SET state = 'lost', lost_at = ?, lost_by = ?, updated_at = ?
        WHERE id = ?`).run(now, String(actor), now, row.id);
      if (item) {
        db.prepare(`UPDATE items SET status = 'missing',
          held_by = CASE WHEN held_by = ? THEN '' ELSE held_by END, updated_at = ? WHERE id = ?`).run(
          event.name,
          now,
          item.id,
        );
        audit(item.code, "event_lost", actor, { qty: item.qty }, { event_id: event.id, event_name: event.name, qty: row.qty }, now);
      }
      return stmt.eventItem.get(event.id, row.item_id);
    });
  }

  /** Start a new presence-check round. */
  function startEventCheck(eventId, actor) {
    const now = nowIso();
    const event = stmt.eventById.get(Number(eventId));
    if (!event) throw new Conflict("not_found");
    if (event.state !== "active") throw new Conflict("not_active");
    db.prepare("UPDATE events SET check_started_at = ?, updated_at = ? WHERE id = ?").run(now, now, event.id);
    return stmt.eventById.get(event.id);
  }

  /** Event list (§8.14a), newest start first; `q` matches name or place. */
  function listEvents(opts = {}) {
    const where = [];
    const args = [];
    if (opts.state && opts.state !== "all") {
      if (!EVENT_STATES.includes(opts.state)) throw new Conflict("bad_state");
      where.push("e.state = ?");
      args.push(opts.state);
    }
    const q = String(opts.q ?? "").trim().slice(0, 100);
    if (q) {
      const pat = `%${escapeLike(q)}%`;
      where.push("(e.name LIKE ? ESCAPE '\\' OR e.place LIKE ? ESCAPE '\\')");
      args.push(pat, pat);
    }
    const filter = where.length ? `FROM events e WHERE ${where.join(" AND ")}` : "FROM events e";
    if (opts.count) return db.prepare(`SELECT count(*) AS n ${filter}`).get(...args).n;
    return db.prepare(`SELECT e.*,
        (SELECT count(*) FROM event_items ei WHERE ei.event_id = e.id) AS item_count,
        (SELECT count(*) FROM event_items ei WHERE ei.event_id = e.id AND ei.state = 'out') AS out_count,
        (SELECT count(*) FROM event_items ei WHERE ei.event_id = e.id AND ei.state = 'out' AND ei.missing_at IS NOT NULL) AS missing_count
      ${filter} ORDER BY e.starts_at DESC, e.id DESC LIMIT ? OFFSET ?`).all(...args, opts.limit || 50, opts.offset || 0);
  }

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

  /** Remember the last plan a member opened (`/planner` returns to it). */
  function setLastPlan(sub, planId) {
    const key = String(sub ?? "").trim();
    if (!key) return;
    const plan = stmt.planById.get(Number(planId));
    if (!plan) return;
    stmt.setLastPlan.run(plan.id, key);
  }

  const lastPlanId = (sub) => {
    const key = String(sub ?? "").trim();
    if (!key) return null;
    const member = stmt.memberBySub.get(key);
    return member && member.last_plan_id ? member.last_plan_id : null;
  };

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

  // Planner (§8.17): plans hold boxes and item cards. Every mutation checks the
  // plan revision and bumps it in the same transaction; state is returned whole.
  const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const coord = (v, fallback) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? n : fallback;
  };
  const cleanLabel = (v, fallback) => {
    const s = String(v ?? "").trim().slice(0, 120);
    return s || fallback;
  };
  function clampCard(x, y, box) {
    const P = PLANNER;
    if (!box) {
      return {
        x: clampNum(x, 0, P.W - P.CARD_W),
        y: clampNum(y, 0, P.H - P.CARD_H),
      };
    }
    const minX = box.x + P.BOX_PAD;
    const maxX = Math.max(minX, box.x + box.w - P.BOX_PAD - P.CARD_W);
    const minY = box.y + P.BOX_HEADER_H;
    const maxY = Math.max(minY, box.y + box.h - P.BOX_PAD - P.CARD_H);
    return { x: clampNum(x, minX, maxX), y: clampNum(y, minY, maxY) };
  }
  function planState(planId) {
    const plan = stmt.planById.get(planId);
    if (!plan) return null;
    return {
      ...plan,
      boxes: stmt.planBoxes.all(planId),
      items: stmt.planItems.all(planId),
    };
  }
  const listPlans = () => stmt.planList.all();
  function createPlan(name) {
    const now = nowIso();
    const clean = cleanLabel(name, "Untitled plan");
    const info = db
      .prepare("INSERT INTO plans (name, revision, created_at, updated_at) VALUES (?, 1, ?, ?)")
      .run(clean, now, now);
    return planState(Number(info.lastInsertRowid));
  }
  function plannerMutate(planId, revision, action, input = {}) {
    return tx(() => {
      const plan = stmt.planById.get(planId);
      if (!plan) throw new Conflict("plan_deleted");
      if (Number(revision) !== plan.revision) throw new Conflict("stale_revision");
      const now = nowIso();
      const P = PLANNER;
      const boxOf = (id) => {
        const box = stmt.planBox.get(Number(id), planId);
        if (!box) throw new Conflict("box_not_found");
        return box;
      };
      const itemRowOf = (id) => {
        const row = stmt.planItem.get(Number(id), planId);
        if (!row) throw new Conflict("item_not_found");
        return row;
      };

      if (action === "add_box") {
        const w = clampNum(coord(input.w, P.BOX_DEFAULT_W), P.BOX_MIN_W, P.W);
        const h = clampNum(coord(input.h, P.BOX_DEFAULT_H), P.BOX_MIN_H, P.H);
        const x = clampNum(coord(input.x, 80), 0, P.W - w);
        const y = clampNum(coord(input.y, 80), 0, P.H - h);
        db.prepare("INSERT INTO plan_boxes (plan_id, label, x, y, w, h) VALUES (?, ?, ?, ?, ?, ?)")
          .run(planId, cleanLabel(input.label, "Box"), x, y, w, h);
      } else if (action === "rename_box") {
        const box = boxOf(input.box_id);
        const label = String(input.label ?? "").trim().slice(0, 120);
        if (!label) throw new Conflict("box_label_required");
        db.prepare("UPDATE plan_boxes SET label = ? WHERE id = ? AND plan_id = ?").run(label, box.id, planId);
      } else if (action === "delete_box") {
        const box = boxOf(input.box_id);
        db.prepare("UPDATE plan_items SET box_id = NULL WHERE plan_id = ? AND box_id = ?").run(planId, box.id);
        db.prepare("DELETE FROM plan_boxes WHERE id = ? AND plan_id = ?").run(box.id, planId);
      } else if (action === "move_box") {
        const box = boxOf(input.box_id);
        const x = clampNum(coord(input.x, box.x), 0, P.W - box.w);
        const y = clampNum(coord(input.y, box.y), 0, P.H - box.h);
        const dx = x - box.x;
        const dy = y - box.y;
        db.prepare("UPDATE plan_boxes SET x = ?, y = ? WHERE id = ? AND plan_id = ?").run(x, y, box.id, planId);
        if (dx || dy) {
          db.prepare("UPDATE plan_items SET x = x + ?, y = y + ? WHERE plan_id = ? AND box_id = ?")
            .run(dx, dy, planId, box.id);
        }
      } else if (action === "resize_box") {
        const box = boxOf(input.box_id);
        let minW = P.BOX_MIN_W;
        let minH = P.BOX_MIN_H;
        for (const child of stmt.planBoxItems.all(planId, box.id)) {
          minW = Math.max(minW, child.x + P.CARD_W + P.BOX_PAD - box.x);
          minH = Math.max(minH, child.y + P.CARD_H + P.BOX_PAD - box.y);
        }
        const maxW = P.W - box.x;
        const maxH = P.H - box.y;
        const w = clampNum(coord(input.w, box.w), Math.min(minW, maxW), maxW);
        const h = clampNum(coord(input.h, box.h), Math.min(minH, maxH), maxH);
        db.prepare("UPDATE plan_boxes SET w = ?, h = ? WHERE id = ? AND plan_id = ?").run(w, h, box.id, planId);
      } else if (action === "add_item") {
        const item = stmt.byId.get(Number(input.item_id));
        if (!item || item.deleted_at) throw new Conflict("item_deleted");
        if (stmt.planItemByItem.get(planId, item.id)) throw new Conflict("already_in_plan");
        const box = input.box_id ? boxOf(input.box_id) : null;
        const pos = clampCard(coord(input.x, 80), coord(input.y, 80), box);
        db.prepare("INSERT INTO plan_items (plan_id, item_id, box_id, x, y) VALUES (?, ?, ?, ?, ?)")
          .run(planId, item.id, box ? box.id : null, pos.x, pos.y);
      } else if (action === "move_item") {
        const row = itemRowOf(input.plan_item_id);
        const box = input.box_id ? boxOf(input.box_id) : null;
        const pos = clampCard(coord(input.x, row.x), coord(input.y, row.y), box);
        db.prepare("UPDATE plan_items SET box_id = ?, x = ?, y = ? WHERE id = ? AND plan_id = ?")
          .run(box ? box.id : null, pos.x, pos.y, row.id, planId);
      } else if (action === "remove_item") {
        const row = itemRowOf(input.plan_item_id);
        db.prepare("DELETE FROM plan_items WHERE id = ? AND plan_id = ?").run(row.id, planId);
      } else if (action === "rename_plan") {
        const name = String(input.name ?? "").trim().slice(0, 120);
        if (!name) throw new Conflict("name_required");
        db.prepare("UPDATE plans SET name = ? WHERE id = ?").run(name, planId);
      } else if (action === "delete_plan") {
        db.prepare("UPDATE members SET last_plan_id = NULL WHERE last_plan_id = ?").run(planId);
        db.prepare("DELETE FROM plan_items WHERE plan_id = ?").run(planId);
        db.prepare("DELETE FROM plan_boxes WHERE plan_id = ?").run(planId);
        db.prepare("DELETE FROM plans WHERE id = ?").run(planId);
        return null;
      } else {
        throw new Conflict("unknown_action");
      }
      db.prepare("UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?").run(now, planId);
      return planState(planId);
    });
  }
  const plannerPlan = (id) => planState(Number(id));
  const plannerPlans = () => listPlans();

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
    setLastPlan,
    lastPlanId,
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
    // Events (§8.14a).
    listEvents,
    eventById,
    eventItems,
    eventItemOf,
    eventCounts,
    createEvent,
    updateEvent,
    startEvent,
    closeEvent,
    cancelEvent,
    addEventItem,
    removeEventItem,
    outEventItem,
    checkEventItem,
    markEventItemMissing,
    returnEventItem,
    lostEventItem,
    startEventCheck,
    eventsOfItem,
    openEventOf,
    // Planner (§8.17).
    plannerPlans,
    plannerPlan,
    createPlan,
    plannerMutate,
  };
}

export function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}
function assertStatus(v) {
  if (!STATUSES.includes(v)) throw new RangeError(`bad status ${v}`);
}
export { STATUSES, QTY_MODES, EDITABLE, LEASE_CHANNELS, AUDIT_ACTIONS };
