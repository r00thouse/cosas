// Members (SPEC.md §8.15): the directory written by the login path, the 30-day
// "can borrow" window, and the member link on a loan. Store level only, no HTTP.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/index.js";
import { createStore, Conflict } from "../../store.js";
import { memberCanBorrow } from "../../api.js";

const DAY = 24 * 3600 * 1000;
const AGO = (days) => new Date(Date.now() - days * DAY).toISOString();

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "cosas-members-"));
  const db = openDb(join(dir, "m.db"));
  const store = createStore(db);
  return { db, store, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

let seq = 0;
function addItem(store, over = {}) {
  seq += 1;
  const code = `2h${String(seq).padStart(14, "0")}`;
  return store.register(
    code,
    seq,
    { name: `Item ${seq}`, category: "tool", model: "", serial: "", location: "Shelf", status: "available",
      held_by: "", thanks_to: "", for_sale: 0, leaseable: 1, qty_mode: "count", qty: 5, notes: "", ...over },
    "admin",
  );
}

test("a login upserts one member and refreshes it on the next login", () => {
  const { store, done } = fresh();
  try {
    const t1 = AGO(1);
    const t2 = AGO(0);
    const first = store.upsertMember({ sub: "sub-1", username: "ana", displayName: "Ana Pérez", now: t1 });
    assert.equal(first.sub, "sub-1");
    assert.equal(first.username, "ana");
    assert.equal(first.display_name, "Ana Pérez");
    assert.equal(first.last_login_at, t1);

    const again = store.upsertMember({ sub: "sub-1", username: "ana2", displayName: "Ana María Pérez", now: t2 });
    assert.equal(again.id, first.id, "the sub is the identity, not the name");
    assert.equal(again.username, "ana2");
    assert.equal(again.display_name, "Ana María Pérez", "the newest name wins");
    assert.equal(again.created_at, first.created_at, "created_at does not move");
    assert.notEqual(again.updated_at, first.updated_at);
    assert.equal(store.listMembers({}).length, 1);
  } finally {
    done();
  }
});

test("a member without a display name falls back to the username, and the name is capped", () => {
  const { store, done } = fresh();
  try {
    assert.throws(() => store.upsertMember({ sub: "s", displayName: "   " }), (e) => e instanceof Conflict && e.message === "display_name_required");
    assert.throws(() => store.upsertMember({ sub: "", displayName: "X" }), (e) => e instanceof Conflict && e.message === "sub_required");
    const long = store.upsertMember({ sub: "s2", username: "bob", displayName: "x".repeat(300) });
    assert.equal(long.display_name.length, 100);
    assert.equal(store.memberBySub("s2").id, long.id);
    assert.equal(store.memberById(long.id).display_name, long.display_name);
    assert.equal(store.memberById(999999), null);
  } finally {
    done();
  }
});

test("the 30-day window: 29 days borrow, exactly 30 and 31 do not", () => {
  const now = Date.parse("2026-06-30T12:00:00.000Z");
  assert.equal(memberCanBorrow(new Date(now - 29 * DAY).toISOString(), now), true);
  assert.equal(memberCanBorrow(new Date(now - 30 * DAY).toISOString(), now), false, "exactly 30 days is already out");
  assert.equal(memberCanBorrow(new Date(now - 31 * DAY).toISOString(), now), false);
  assert.equal(memberCanBorrow(new Date(now + 3600_000).toISOString(), now), true, "a clock skew into the future still borrows");
  assert.equal(canBorrowDays(29), true);
  assert.equal(canBorrowDays(30), false);
  assert.equal(canBorrowDays(31), false);
});
const canBorrowDays = (days) => memberCanBorrow(AGO(days));

test("the member list searches names and usernames, ignores case, and sorts by name", () => {
  const { store, done } = fresh();
  try {
    store.upsertMember({ sub: "a", username: "zoe", displayName: "Álvaro Ruiz" });
    store.upsertMember({ sub: "b", username: "beto", displayName: "beatriz luna" });
    store.upsertMember({ sub: "c", username: "carla", displayName: "Carla Soto" });

    assert.deepEqual(store.listMembers({}).map((m) => m.username), ["beto", "carla", "zoe"], "COLLATE NOCASE by display name");
    assert.deepEqual(store.listMembers({ q: "CARLA" }).map((m) => m.username), ["carla"], "substring over the name, any case");
    assert.deepEqual(store.listMembers({ q: "bet" }).map((m) => m.username), ["beto"], "and over the username");
    assert.deepEqual(store.listMembers({ q: "o" }).map((m) => m.username), ["beto", "carla", "zoe"], "matches the name (Soto) or the username (zoe)");
    assert.equal(store.listMembers({ q: "nobody" }).length, 0);
    assert.equal(store.listMembers({ count: true }), 3);
    assert.equal(store.listMembers({ q: "o", count: true }), 3);
    // LIKE metacharacters are literals, not wildcards.
    assert.equal(store.listMembers({ q: "%" }).length, 0);
    assert.deepEqual(store.listMembers({ limit: 1, offset: 1 }).map((m) => m.username), ["carla"], "page two");
  } finally {
    done();
  }
});

test("a loan keeps the member link, and the borrower name is denormalised", () => {
  const { store, done } = fresh();
  try {
    const member = store.upsertMember({ sub: "s", username: "ana", displayName: "Ana Pérez", now: AGO(0) });
    const item = addItem(store);
    const lease = store.startLease(item.id, { borrower: member.display_name, memberId: member.id, hours: 2, actor: "token:1", channel: "kiosk" });
    assert.equal(lease.member_id, member.id);
    assert.equal(lease.borrower, "Ana Pérez");
    assert.equal(store.itemForScan(item.code).held_by, "Ana Pérez");

    // A later rename does not rewrite history: the loan keeps the name it recorded.
    store.upsertMember({ sub: "s", username: "ana", displayName: "Ana M. Pérez", now: AGO(0) });
    assert.equal(store.leaseById(lease.id).borrower, "Ana Pérez");
    assert.equal(store.leaseById(lease.id).member_id, member.id);

    // A loan without a member stays valid; that is every web and phone loan.
    const walkIn = store.startLease(item.id, { borrower: "Walk-in", hours: 1, actor: "a", channel: "web" });
    assert.equal(walkIn.member_id, null);
    store.returnLease(walkIn.id, { actor: "a", channel: "web" });
    assert.equal(store.leaseById(walkIn.id).member_id, null);
    store.returnLease(lease.id, { actor: "token:1", channel: "kiosk" });
    assert.equal(store.leaseById(lease.id).member_id, member.id, "closing a loan does not forget who borrowed");
  } finally {
    done();
  }
});
