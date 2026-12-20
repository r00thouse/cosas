// Migration safety (SPEC.md §6.2): an existing database must upgrade in place. The
// one that matters is 004, which moves `items.photo` into `item_photos` and drops the
// column — getting it wrong silently loses every image the lab has taken.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../../db/index.js";
import * as m1 from "../../db/migrations/001_init.js";
import * as m2 from "../../db/migrations/002_code_history.js";
import * as m3 from "../../db/migrations/003_photo.js";
import * as m4 from "../../db/migrations/004_item_photos.js";
import * as m5 from "../../db/migrations/005_thanks_and_sale.js";
import * as m6 from "../../db/migrations/006_api_tokens.js";
import * as m7 from "../../db/migrations/007_leases.js";
import * as m8 from "../../db/migrations/008_kiosk_scope.js";
import * as m9 from "../../db/migrations/009_members.js";
import * as m10 from "../../db/migrations/010_photo_position.js";
import * as m11 from "../../db/migrations/011_events.js";
import * as m12 from "../../db/migrations/012_planner.js";
import * as m13 from "../../db/migrations/013_planner_last.js";

test("004 moves items.photo into item_photos without losing a row", () => {
  const dir = mkdtempSync(join(tmpdir(), "cosas-migrate-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    for (const m of [m1, m2, m3]) m.up(old);
    old.exec("PRAGMA user_version = 3");
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, photo, created_at, updated_at)
              VALUES ('2h00000000000001', 1, 'Viejo', 'monitor', 'available', 'count', 1, '', '7-0123456789ab.jpg', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, photo, created_at, updated_at)
              VALUES ('2h00000000000002', 2, 'Sin foto', 'monitor', 'available', 'count', 1, '', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.close();

    const db = openDb(path);
    const cols = db.prepare("PRAGMA table_info(items)").all().map((c) => c.name);
    assert.ok(!cols.includes("photo"), "the old column is gone");
    const photos = db.prepare("SELECT item_id, name FROM item_photos").all();
    assert.deepEqual(
      photos.map((p) => ({ ...p })),
      [{ item_id: 1, name: "7-0123456789ab.jpg" }],
      "the photo row moved and the empty one stayed empty",
    );
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("005 adds thanks_to and for_sale to an existing database with safe defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "cosas-migrate-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    for (const m of [m1, m2, m3, m4]) m.up(old);
    old.exec("PRAGMA user_version = 4");
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, created_at, updated_at)
              VALUES ('2h00000000000001', 1, 'Viejo', 'monitor', 'available', 'count', 1, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.close();

    const db = openDb(path);
    const cols = db.prepare("PRAGMA table_info(items)").all().map((c) => c.name);
    assert.ok(cols.includes("thanks_to"), "the new text column exists");
    assert.ok(cols.includes("for_sale"), "the new flag exists");
    const row = db.prepare("SELECT thanks_to, for_sale FROM items WHERE code = ?").get("2h00000000000001");
    assert.equal(row.thanks_to, "", "existing rows have no one to thank");
    assert.equal(row.for_sale, 0, "existing rows are not on offer");
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("010 gives existing photos a 1-based position without changing their order", () => {
  const dir = mkdtempSync(join(tmpdir(), "cosas-migrate-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    for (const m of [m1, m2, m3, m4, m5, m6, m7, m8, m9]) m.up(old);
    old.exec("PRAGMA user_version = 9");
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, created_at, updated_at)
              VALUES ('2h00000000000001', 1, 'Viejo', 'monitor', 'available', 'count', 1, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, created_at, updated_at)
              VALUES ('2h00000000000002', 2, 'Otro', 'monitor', 'available', 'count', 1, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.exec(`INSERT INTO item_photos (id, item_id, name, created_at) VALUES
              (10, 1, '1-aaaaaaaaaaaa.jpg', '2026-01-01T00:00:00.000Z'),
              (11, 1, '1-bbbbbbbbbbbb.jpg', '2026-01-02T00:00:00.000Z'),
              (20, 2, '2-cccccccccccc.jpg', '2026-01-03T00:00:00.000Z')`);
    old.close();

    const db = openDb(path);
    const photos = db.prepare("SELECT id, item_id, position FROM item_photos ORDER BY item_id, position").all();
    assert.deepEqual(
      photos.map((p) => ({ ...p })),
      [
        { id: 10, item_id: 1, position: 1 },
        { id: 11, item_id: 1, position: 2 },
        { id: 20, item_id: 2, position: 1 },
      ],
      "each item starts at 1 and keeps its old insertion order",
    );
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("006 adds an empty api_tokens table without touching items", () => {
  const dir = mkdtempSync(join(tmpdir(), "cosas-migrate-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    for (const m of [m1, m2, m3, m4]) m.up(old);
    old.exec("PRAGMA user_version = 4");
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, created_at, updated_at)
              VALUES ('2h00000000000001', 1, 'Viejo', 'monitor', 'available', 'count', 1, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.close();

    const db = openDb(path);
    const cols = db.prepare("PRAGMA table_info(api_tokens)").all().map((c) => c.name);
    assert.deepEqual(
      cols,
      ["id", "name", "prefix", "hash", "scope", "created_by", "created_at", "last_used_at", "revoked_at"],
      "tokens are their own table; items are untouched",
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM api_tokens").get().n, 0, "no tokens are invented");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 1, "existing items survive");
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("011 adds events and event_items without touching existing items", () => {
  const dir = mkdtempSync(join(tmpdir(), "cosas-migrate-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    for (const m of [m1, m2, m3, m4, m5, m6, m7, m8, m9, m10]) m.up(old);
    old.exec("PRAGMA user_version = 10");
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, created_at, updated_at)
              VALUES ('2h00000000000001', 1, 'Viejo', 'monitor', 'available', 'count', 1, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.close();

    const db = openDb(path);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    assert.deepEqual(
      db.prepare("PRAGMA table_info(events)").all().map((c) => c.name),
      ["id", "name", "place", "starts_at", "ends_at", "notes", "state", "check_started_at",
        "created_by", "created_at", "updated_at", "started_at", "started_by", "closed_at",
        "closed_by", "cancelled_at", "cancelled_by"],
    );
    assert.ok(db.prepare("PRAGMA table_info(event_items)").all().some((c) => c.name === "original_location"));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 1, "existing items survive");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 0, "no events are invented");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("012 adds planner tables without touching existing items", () => {
  const dir = mkdtempSync(join(tmpdir(), "cosas-migrate-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    for (const m of [m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11]) m.up(old);
    old.exec("PRAGMA user_version = 11");
    old.exec(`INSERT INTO items (code, code_seq, name, category, status, qty_mode, qty, notes, created_at, updated_at)
              VALUES ('2h00000000000001', 1, 'Viejo', 'monitor', 'available', 'count', 1, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.close();

    const db = openDb(path);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    assert.ok(db.prepare("PRAGMA table_info(plans)").all().some((c) => c.name === "revision"));
    assert.ok(db.prepare("PRAGMA table_info(plan_boxes)").all().some((c) => c.name === "label"));
    assert.ok(db.prepare("PRAGMA table_info(plan_items)").all().some((c) => c.name === "box_id"));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 1, "existing items survive");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plans").get().n, 0, "no plans are invented");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("013 remembers a member's last plan and clears it when the plan is deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "cosas-migrate-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    for (const m of [m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11, m12]) m.up(old);
    old.exec("PRAGMA user_version = 12");
    old.exec(`INSERT INTO members (id, sub, username, display_name, last_login_at, created_at, updated_at)
              VALUES (1, 'sub-1', 'uno', 'Uno', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.exec(`INSERT INTO plans (id, name, revision, created_at, updated_at)
              VALUES (5, 'Taller', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    old.close();

    const db = openDb(path);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    assert.ok(db.prepare("PRAGMA table_info(members)").all().some((c) => c.name === "last_plan_id"));
    const member = db.prepare("SELECT * FROM members WHERE sub = 'sub-1'").get();
    assert.equal(member.display_name, "Uno", "existing member survives");
    assert.equal(member.last_plan_id, null, "no plan was invented");
    db.prepare("UPDATE members SET last_plan_id = 5 WHERE sub = 'sub-1'").run();
    db.prepare("DELETE FROM plans WHERE id = 5").run();
    assert.equal(db.prepare("SELECT last_plan_id FROM members WHERE sub = 'sub-1'").get().last_plan_id, null, "deleting the plan clears the pointer");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
