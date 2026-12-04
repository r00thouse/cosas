// Events (SPEC.md §8.14a): an exclusive whole-item hold, a QR checklist, and a
// return that restores the shelf snapshot. These checks pin the store transaction,
// not the HTTP layer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/index.js";
import { createStore, Conflict } from "../../store.js";

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "cosas-events-"));
  const db = openDb(join(dir, "e.db"));
  const store = createStore(db);
  return { db, store, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

let seq = 0;
function addItem(store, over = {}) {
  seq += 1;
  const code = `2h${String(seq).padStart(14, "0")}`;
  return store.register(code, seq, {
    name: `Item ${seq}`,
    category: "monitor",
    model: "",
    serial: "",
    location: "Shelf A",
    status: "available",
    held_by: "",
    thanks_to: "",
    for_sale: 0,
    leaseable: 1,
    qty_mode: "count",
    qty: 3,
    notes: "",
    ...over,
  }, "admin");
}

function makeEvent(store, over = {}) {
  return store.createEvent({
    name: "Feria",
    place: "Hall",
    startsAt: "2026-05-01T09:00:00.000Z",
    endsAt: "2026-05-02T18:00:00.000Z",
    notes: "",
    actor: "admin",
    ...over,
  });
}

function reason(fn) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof Conflict, "store refusals are Conflicts");
    return e.message;
  }
  return null;
}

test("an event reserves the whole item, takes it out and restores its place", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const event = makeEvent(store);
    assert.equal(event.state, "planned");

    const row = store.addEventItem(event.id, item.id, 2, "admin");
    assert.equal(row.state, "reserved");
    assert.equal(row.qty, 2);
    assert.equal(row.original_location, "Shelf A");
    assert.equal(row.original_status, "available");
    assert.equal(row.original_held_by, "");
    assert.equal(store.openEventOf(item.id).event_name, "Feria");
    assert.equal(store.eventCounts(event.id).reserved, 1);

    // A reservation blocks the whole item, even though two of three units remain.
    assert.equal(reason(() => store.startLease(item.id, { qty: 1, borrower: "Ana", hours: 1, actor: "a", channel: "web" })), "item_in_event");
    assert.equal(reason(() => store.softDelete(item.id, item.code, "admin")), "item_in_event");
    assert.equal(reason(() => store.addEventItem(event.id, item.id, 1, "admin")), "item_busy");
    assert.equal(store.itemForScan(item.code).qty, 3, "reserving does not move stock");

    store.startEvent(event.id, "admin");
    const out = store.outEventItem(event.id, item.id, "admin");
    assert.equal(out.already, false);
    let now = store.itemForScan(item.code);
    assert.equal(now.qty, 1);
    assert.equal(now.status, "in_use");
    assert.equal(now.held_by, "Feria");
    assert.equal(store.eventCounts(event.id).out, 1);

    const again = store.outEventItem(event.id, item.id, "admin");
    assert.equal(again.already, true);
    assert.equal(store.itemForScan(item.code).qty, 1, "a repeated out is a no-op");

    store.startEventCheck(event.id, "admin");
    assert.ok(store.eventById(event.id).check_started_at);
    const missing = store.markEventItemMissing(event.id, item.id, true, "admin");
    assert.ok(missing.missing_at);
    assert.equal(store.eventCounts(event.id).missing, 1);
    const checked = store.checkEventItem(event.id, item.id, "admin");
    assert.equal(checked.found, true, "checking a missing item clears the flag and audits event_found");
    assert.equal(store.eventCounts(event.id).missing, 0);

    const ret = store.returnEventItem(event.id, item.id, "admin");
    assert.equal(ret.already, false);
    now = store.itemForScan(item.code);
    assert.equal(now.qty, 3, "the reserved quantity is back on the shelf");
    assert.equal(now.location, "Shelf A");
    assert.equal(now.status, "available");
    assert.equal(now.held_by, "");
    assert.equal(store.eventCounts(event.id).returned, 1);

    const againReturn = store.returnEventItem(event.id, item.id, "admin");
    assert.equal(againReturn.already, true);

    const closed = store.closeEvent(event.id, "admin");
    assert.equal(closed.state, "closed");
    assert.equal(store.openEventOf(item.id), null);

    const actions = store.auditOfItem(item.id, 20).map((a) => a.action);
    assert.ok(actions.includes("event_out"));
    assert.ok(actions.includes("event_missing"));
    assert.ok(actions.includes("event_found"));
    assert.ok(actions.includes("event_return"));
  } finally {
    done();
  }
});

test("close is blocked while an item is out; lost writes it off and lets the event close", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store, { qty: 2 });
    const event = makeEvent(store);
    store.addEventItem(event.id, item.id, 2, "admin");
    store.startEvent(event.id, "admin");
    store.outEventItem(event.id, item.id, "admin");

    assert.equal(reason(() => store.closeEvent(event.id, "admin")), "event_has_out_items");
    const lost = store.lostEventItem(event.id, item.id, "admin");
    assert.equal(lost.state, "lost");
    assert.equal(store.itemForScan(item.code).qty, 0, "lost units stay gone");
    assert.equal(store.itemForScan(item.code).status, "missing");
    assert.equal(store.eventCounts(event.id).lost, 1);
    assert.equal(store.closeEvent(event.id, "admin").state, "closed");
    assert.ok(store.auditOfItem(item.id, 20).some((a) => a.action === "event_lost"));
  } finally {
    done();
  }
});

test("cancelling releases reservations, and a return keeps a manual status change", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store, { qty: 2 });
    const event = makeEvent(store);
    store.addEventItem(event.id, item.id, 1, "admin");
    store.startEvent(event.id, "admin");
    store.outEventItem(event.id, item.id, "admin");
    store.setStatus(item.id, item.code, "broken", "admin");
    store.returnEventItem(event.id, item.id, "admin");
    const now = store.itemForScan(item.code);
    assert.equal(now.status, "broken", "a manual status survives the return");
    assert.equal(now.location, "Shelf A", "the location snapshot is restored");

    const other = addItem(store);
    const second = makeEvent(store, { name: "Charla" });
    store.addEventItem(second.id, other.id, 1, "admin");
    const cancelled = store.cancelEvent(second.id, "admin");
    assert.equal(cancelled.state, "cancelled");
    assert.equal(store.eventItems(second.id)[0].state, "released");
    assert.equal(store.openEventOf(other.id), null);
  } finally {
    done();
  }
});

test("an open loan blocks an event hold, and the list counts what matters", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const event = makeEvent(store);
    store.startLease(item.id, { qty: 1, borrower: "Ana", hours: 1, actor: "a", channel: "web" });
    assert.equal(reason(() => store.addEventItem(event.id, item.id, 1, "admin")), "item_busy");

    const other = addItem(store);
    store.addEventItem(event.id, other.id, 1, "admin");
    assert.equal(store.listEvents({ state: "all" }).length, 1);
    assert.equal(store.listEvents({ q: "hall" }).length, 1);
    assert.equal(store.listEvents({ q: "nope" }).length, 0);
    assert.equal(store.listEvents({ count: true }), 1);
    assert.equal(store.listEvents({ state: "all" })[0].item_count, 1);

    store.startEvent(event.id, "admin");
    store.outEventItem(event.id, other.id, "admin");
    store.markEventItemMissing(event.id, other.id, true, "admin");
    const listed = store.listEvents({ state: "active" })[0];
    assert.equal(listed.out_count, 1);
    assert.equal(listed.missing_count, 1);
    assert.equal(store.eventsOfItem(other.id, 10)[0].event_name, "Feria");
  } finally {
    done();
  }
});
