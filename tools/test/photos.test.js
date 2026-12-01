// Photo ordering (SPEC.md §8.8): the first photo is the main one, so moving a
// photo is a reorder of every position on that item — and it leaves an audit row.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/index.js";
import { createStore } from "../../store.js";

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "cosas-photos-"));
  const db = openDb(join(dir, "p.db"));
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
    location: "Shelf",
    status: "available",
    held_by: "",
    thanks_to: "",
    for_sale: 0,
    leaseable: 0,
    qty_mode: "count",
    qty: 1,
    notes: "",
    ...over,
  }, "admin");
}

test("new photos append and the first one is the main photo", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    store.addPhoto(item.id, item.code, "1-a.jpg", "admin");
    store.addPhoto(item.id, item.code, "1-b.jpg", "admin");
    store.addPhoto(item.id, item.code, "1-c.jpg", "admin");

    assert.deepEqual(store.photosOf(item.id).map((p) => [p.name, p.position]), [
      ["1-a.jpg", 1],
      ["1-b.jpg", 2],
      ["1-c.jpg", 3],
    ]);
    assert.deepEqual(store.photoHeads().get(item.id), { id: store.photosOf(item.id)[0].id, name: "1-a.jpg" });
    assert.deepEqual(store.photoNamesByItem().get(item.id), ["1-a.jpg", "1-b.jpg", "1-c.jpg"]);
  } finally {
    done();
  }
});

test("moving rewrites the order and records both positions in the audit", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    for (const name of ["1-a.jpg", "1-b.jpg", "1-c.jpg"]) store.addPhoto(item.id, item.code, name, "admin");
    const [a, b, c] = store.photosOf(item.id);

    assert.equal(store.movePhoto(item.id, b.id, item.code, "left", "ana").moved, true);
    assert.deepEqual(store.photosOf(item.id).map((p) => p.name), ["1-b.jpg", "1-a.jpg", "1-c.jpg"]);
    assert.deepEqual(store.photosOf(item.id).map((p) => p.position), [1, 2, 3]);

    const moved = store.movePhoto(item.id, c.id, item.code, "main", "ana");
    assert.deepEqual({ from: moved.from, to: moved.to, moved: moved.moved }, { from: 2, to: 0, moved: true });
    assert.deepEqual(store.photosOf(item.id).map((p) => p.name), ["1-c.jpg", "1-b.jpg", "1-a.jpg"]);
    assert.deepEqual(store.photosOf(item.id).map((p) => p.position), [1, 2, 3]);
    assert.equal(store.photoHeads().get(item.id).name, "1-c.jpg");

    const audits = store.listAudit({ action: "photo_move" });
    assert.equal(audits.length, 2);
    assert.deepEqual(JSON.parse(audits[0].before), { name: "1-c.jpg", position: 3 });
    assert.deepEqual(JSON.parse(audits[0].after), { name: "1-c.jpg", position: 1 });
    assert.deepEqual(JSON.parse(audits[1].before), { name: "1-b.jpg", position: 2 });
    assert.deepEqual(JSON.parse(audits[1].after), { name: "1-b.jpg", position: 1 });
  } finally {
    done();
  }
});

test("edge moves are no-ops and another item's photo is refused", () => {
  const { store, done } = fresh();
  try {
    const one = addItem(store);
    const two = addItem(store);
    store.addPhoto(one.id, one.code, "1-a.jpg", "admin");
    store.addPhoto(one.id, one.code, "1-b.jpg", "admin");
    const [a, b] = store.photosOf(one.id);
    store.addPhoto(two.id, two.code, "2-a.jpg", "admin");
    const other = store.photosOf(two.id)[0];

    assert.deepEqual(store.movePhoto(one.id, a.id, one.code, "left", "ana"), { photo: a, from: 0, to: 0, moved: false });
    assert.deepEqual(store.movePhoto(one.id, b.id, one.code, "right", "ana"), { photo: b, from: 1, to: 1, moved: false });
    assert.equal(store.movePhoto(one.id, other.id, one.code, "main", "ana"), null, "photo belongs to the other item");
    assert.equal(store.listAudit({ action: "photo_move" }).length, 0, "no-ops and refusals audit nothing");

    store.removePhoto(one.id, b.id, one.code, "ana");
    store.addPhoto(one.id, one.code, "1-b2.jpg", "ana");
    assert.deepEqual(store.photosOf(one.id).map((p) => p.name), ["1-a.jpg", "1-b2.jpg"], "a new photo is still last");
  } finally {
    done();
  }
});
