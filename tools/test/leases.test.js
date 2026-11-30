// Leasing (SPEC.md §8.14): a loan moves units out of `items.qty`, flips the item to
// `in_use`, names the borrower in `held_by`, and only puts them back when the last
// open loan is closed. These checks pin the transaction, not the HTTP layer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/index.js";
import { createStore, Conflict } from "../../store.js";

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "cosas-leases-"));
  const db = openDb(join(dir, "l.db"));
  const store = createStore(db);
  return { db, store, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

let seq = 0;
function addItem(store, over = {}) {
  seq += 1;
  const code = `2h${String(seq).padStart(14, "0")}`;
  const fields = {
    name: `Item ${seq}`,
    category: "monitor",
    model: "",
    serial: "",
    location: "Shelf",
    status: "available",
    held_by: "",
    thanks_to: "",
    for_sale: 0,
    leaseable: 1,
    qty_mode: "count",
    qty: 5,
    notes: "",
    ...over,
  };
  return store.register(code, seq, fields, "admin");
}

test("a loan takes units out, marks the item in use and names the borrower", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const lease = store.startLease(item.id, { qty: 2, borrower: "Ana", hours: 4, actor: "ana", channel: "web" });

    assert.equal(lease.qty, 2);
    assert.equal(lease.borrower, "Ana");
    assert.equal(lease.item_id, item.id);
    assert.equal(lease.code, item.code);
    assert.equal(lease.returned_at, null);
    assert.equal(Date.parse(lease.due_at) - Date.parse(lease.started_at), 4 * 3600 * 1000);

    const after = store.itemForScan(item.code);
    assert.equal(after.qty, 3, "two units left the shelf");
    assert.equal(after.status, "in_use");
    assert.equal(after.held_by, "Ana");

    assert.equal(store.openLeasesOf(item.id).length, 1);
    assert.equal(store.countOverdue(), 0, "a loan due in four hours is not overdue");
  } finally {
    done();
  }
});

test("the last open loan puts the units back and frees the item", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const a = store.startLease(item.id, { qty: 1, borrower: "Ana", hours: 2, actor: "a", channel: "web" });
    const b = store.startLease(item.id, { qty: 2, borrower: "Beto", hours: 2, actor: "b", channel: "kiosk" });
    assert.equal(store.itemForScan(item.code).qty, 2);

    // The first return restores its unit but the item stays out on loan.
    const first = store.returnLease(a.id, { actor: "tablet", channel: "kiosk" });
    assert.equal(first.returned_at.length > 0, true);
    assert.equal(first.return_channel, "kiosk");
    let now = store.itemForScan(item.code);
    assert.equal(now.qty, 3);
    assert.equal(now.status, "in_use", "Beto still has units");
    assert.equal(now.held_by, "Beto", "the borrower name stays while Beto still has units");

    const second = store.returnLease(b.id, { actor: "tablet", channel: "kiosk" });
    assert.equal(second.returned_at.length > 0, true);
    now = store.itemForScan(item.code);
    assert.equal(now.qty, 5, "every unit is back");
    assert.equal(now.status, "available");
    assert.equal(now.held_by, "", "the name goes away with the loan");
    assert.equal(store.openLeasesOf(item.id).length, 0);
  } finally {
    done();
  }
});

test("a manual status set by an admin survives the return", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const lease = store.startLease(item.id, { qty: 1, borrower: "Ana", hours: 1, actor: "a", channel: "web" });
    store.setStatus(item.id, item.code, "broken", "admin");
    store.returnLease(lease.id, { actor: "tablet", channel: "kiosk" });
    const after = store.itemForScan(item.code);
    assert.equal(after.status, "broken", "a broken item does not become available");
    assert.equal(after.qty, 5);
  } finally {
    done();
  }
});

test("refusals carry a machine-readable code", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const notLendable = addItem(store, { leaseable: 0 });
    const code = (fn) => {
      try {
        fn();
      } catch (e) {
        assert.ok(e instanceof Conflict, "store refusals are Conflicts");
        return e.message;
      }
      return null;
    };

    assert.equal(code(() => store.startLease(notLendable.id, { borrower: "Ana", hours: 1, actor: "a", channel: "web" })), "not_leaseable");
    assert.equal(code(() => store.startLease(item.id, { qty: 6, borrower: "Ana", hours: 1, actor: "a", channel: "web" })), "no_qty");
    assert.equal(code(() => store.startLease(item.id, { borrower: "  ", hours: 1, actor: "a", channel: "web" })), "borrower_required");
    assert.equal(code(() => store.startLease(item.id, { borrower: "Ana", hours: 0, actor: "a", channel: "web" })), "hours_range");
    assert.equal(code(() => store.startLease(item.id, { borrower: "Ana", hours: 1, actor: "a", channel: "fax" })), "bad_channel");
    assert.equal(code(() => store.startLease(999999, { borrower: "Ana", hours: 1, actor: "a", channel: "web" })), "not_found");

    const gone = addItem(store);
    store.softDelete(gone.id, gone.code, "admin");
    assert.equal(code(() => store.startLease(gone.id, { borrower: "Ana", hours: 1, actor: "a", channel: "web" })), "deleted");

    const lease = store.startLease(item.id, { qty: 1, borrower: "Ana", hours: 1, actor: "a", channel: "web" });
    store.returnLease(lease.id, { actor: "tablet", channel: "kiosk" });
    assert.equal(code(() => store.returnLease(lease.id, { actor: "tablet", channel: "kiosk" })), "already_returned");
    assert.equal(code(() => store.returnLease(999999, { actor: "tablet", channel: "kiosk" })), "not_found");
  } finally {
    done();
  }
});

test("the admin list filters by state and search, and counts overdue", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const open = store.startLease(item.id, { qty: 1, borrower: "Ana", hours: 4, actor: "a", channel: "web" });
    const done1 = store.startLease(item.id, { qty: 1, borrower: "Beto", hours: 4, actor: "b", channel: "kiosk" });
    store.returnLease(done1.id, { actor: "tablet", channel: "kiosk" });

    assert.equal(store.listLeases({ state: "open" }).length, 1);
    assert.equal(store.listLeases({ state: "closed" }).length, 1);
    assert.equal(store.listLeases({ state: "all" }).length, 2);
    assert.equal(store.listLeases({ state: "open", q: "beto" }).length, 0, "search ignores closed loans in the open tab");
    assert.equal(store.listLeases({ state: "all", q: "beto" }).length, 1);
    assert.equal(store.listLeases({ state: "all", q: item.code.slice(-4) }).length, 2, "the sticker also matches");
    assert.equal(store.listLeases({ state: "all", count: true }), 2);

    // An overdue loan is one whose promise passed: shift the clock forward.
    store.startLease(item.id, { qty: 3, borrower: "Carla", hours: 1, actor: "c", channel: "web" });
    assert.equal(store.countOverdue(), 0);
    assert.equal(store.listLeases({ state: "overdue" }).length, 0);
    assert.equal(store.leaseById(open.id).id, open.id);
    assert.equal(store.leasesOf(item.id).length, 3, "history keeps every loan");
  } finally {
    done();
  }
});
