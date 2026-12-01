// Audit (SPEC.md §8.16): the store keeps one row per change, the read side
// follows a retired sticker back to its item, and the templates show the old →
// new value plus the item's current state.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/index.js";
import { createStore } from "../../store.js";
import { makeT } from "../../i18n.js";
import { auditPage } from "../../views.js";

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "cosas-audit-"));
  const db = openDb(join(dir, "a.db"));
  const store = createStore(db);
  return { db, store, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const fields = (over = {}) => ({
  name: "Audit drill",
  category: "tool",
  model: "",
  serial: "",
  location: "Shelf A",
  status: "available",
  held_by: "",
  thanks_to: "",
  for_sale: 0,
  leaseable: 0,
  qty_mode: "count",
  qty: 1,
  notes: "",
  ...over,
});

test("the audit read side resolves items, keeps snapshots and filters by action", () => {
  const { store, done } = fresh();
  try {
    const item = store.register("2haudit000000001", 1, fields(), "admin");
    store.update(item.id, item.code, fields({ name: "Audit drill v2", location: "Shelf B" }), "admin");
    store.setStatus(item.id, item.code, "broken", "admin");
    store.bumpQty(item.id, item.code, 1, "admin");

    const total = store.listAudit({ q: "Audit drill", count: true });
    assert.equal(total, 4, "register, edit, status and qty");

    const status = store.listAudit({ q: "Audit drill", action: "status" });
    assert.equal(status.length, 1);
    assert.equal(JSON.parse(status[0].before).status, "available", "the old value is kept");
    assert.equal(JSON.parse(status[0].after).status, "broken");
    assert.equal(status[0].item_status, "broken", "the row carries the item's current state");
    assert.equal(status[0].item_name, "Audit drill v2");

    const qty = store.listAudit({ q: "Audit drill", action: "qty" });
    assert.equal(JSON.parse(qty[0].before).qty, 1);
    assert.equal(JSON.parse(qty[0].after).qty, 2);
    assert.equal(JSON.parse(qty[0].after).delta, 1);

    const newest = store.listAudit({ q: "Audit drill", limit: 10 });
    assert.equal(newest[0].action, "qty", "newest first");

    // A rebind retires the old sticker; the old audit rows still belong to the item.
    const before = store.itemForScan(item.code);
    store.rebind(before, "2haudit000000002", "admin");
    const history = store.auditOfItem(item.id, 20);
    assert.equal(history.length, 5, "the rebind joins the old rows");
    assert.ok(history.every((r) => r.code === item.code || r.code === "2haudit000000002"));
    assert.ok(history.some((r) => r.action === "rebind"));
    const mapped = store.listAudit({ q: "Audit drill", limit: 20 });
    assert.ok(mapped.every((r) => r.item_id === item.id), "every row maps to the same item");
    assert.ok(mapped.every((r) => r.item_code === "2haudit000000002"), "and shows the current code");
  } finally {
    done();
  }
});

test("the audit template shows old → new values and the current/deleted state", () => {
  const c = { t: makeT("es"), lang: "es", admin: true, member: true, session: { name: "ana", role: "admin" }, csrf: "x", asset: (p) => p };
  const row = {
    id: 1,
    code: "2HAUDIT000000001",
    action: "update",
    actor: "sub-ana",
    actor_name: "Ana",
    before: JSON.stringify({ status: "available", qty: 1, location: "Shelf A" }),
    after: JSON.stringify({ status: "broken", qty: 4, location: "Shelf B" }),
    at: "2026-11-30T10:00:00.000Z",
    item_id: 7,
    item_name: "Taladro",
    item_code: "2HAUDIT000000001",
    item_status: "broken",
    item_qty: 4,
    item_location: "Shelf B",
    item_deleted_at: null,
  };
  const html = String(auditPage({ ...c, auditRows: [row], auditQuery: "Taladro", auditAction: "", auditPage: 1, auditPages: 1 }));
  assert.match(html, /class="list audit"/);
  assert.match(html, /class="badge broken"/, "the current state is a badge");
  assert.match(html, /class="badge available"/, "the old state stays visible");
  assert.match(html, /1<\/span> <span aria-hidden="true">→<\/span> <span class="audit-new">4/);
  assert.match(html, /Shelf A/);
  assert.match(html, /Shelf B/);
  assert.match(html, /Ana/);
  assert.match(html, /Editada/);

  const deleted = String(auditPage({
    ...c,
    auditRows: [{ ...row, item_deleted_at: "2026-11-30T11:00:00.000Z" }],
    auditQuery: "",
    auditAction: "delete",
    auditPage: 1,
    auditPages: 1,
  }));
  assert.match(deleted, /class="badge bad">eliminada<\/span>/);
});
