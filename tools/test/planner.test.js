// Planner storage and mutation rules (SPEC.md §8.17).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../db/index.js";
import { createStore, Conflict, PLANNER } from "../../store.js";

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "cosas-planner-"));
  const db = openDb(join(dir, "p.db"));
  const store = createStore(db);
  return { db, store, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

let seq = 0;
function addItem(store, name = "Item") {
  seq += 1;
  const code = `2h${String(seq).padStart(14, "0")}`;
  return store.register(code, seq, {
    name, category: "monitor", model: "", serial: "", location: "Shelf A",
    status: "available", held_by: "", thanks_to: "", for_sale: 0, leaseable: 1,
    qty_mode: "count", qty: 1, notes: "",
  }, "admin");
}

function reason(fn) {
  try { fn(); } catch (e) {
    assert.ok(e instanceof Conflict, "planner refusals are Conflicts");
    return e.message;
  }
  return null;
}

test("a plan creates, autosaves with revision checks and deletes", () => {
  const { store, done } = fresh();
  try {
    const plan = store.createPlan("");
    assert.equal(plan.name, "Untitled plan");
    assert.equal(plan.revision, 1);
    assert.deepEqual(plan.boxes, []);
    assert.deepEqual(plan.items, []);
    const listed = store.plannerPlans();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].item_count, 0);

    const renamed = store.plannerMutate(plan.id, 1, "rename_plan", { name: "  Lab  " });
    assert.equal(renamed.name, "Lab");
    assert.equal(renamed.revision, 2);
    assert.equal(reason(() => store.plannerMutate(plan.id, 1, "rename_plan", { name: "Old" })), "stale_revision");
    assert.equal(store.plannerPlan(plan.id).name, "Lab", "a stale save never overwrites");

    assert.equal(store.plannerMutate(plan.id, 2, "delete_plan"), null);
    assert.equal(store.plannerPlan(plan.id), null);
    assert.equal(reason(() => store.plannerMutate(plan.id, 3, "rename_plan", { name: "x" })), "plan_deleted");
  } finally { done(); }
});

test("members remember their last opened plan and deletion clears it", () => {
  const { store, done } = fresh();
  try {
    store.upsertMember({ sub: "member-1", displayName: "Uno" });
    const first = store.createPlan("Uno");
    const second = store.createPlan("Dos");
    store.setLastPlan("member-1", first.id);
    assert.equal(store.lastPlanId("member-1"), first.id);
    store.setLastPlan("member-1", second.id);
    assert.equal(store.lastPlanId("member-1"), second.id);
    assert.equal(store.lastPlanId("missing"), null);
    store.setLastPlan("member-1", 99999);
    assert.equal(store.lastPlanId("member-1"), second.id, "unknown plans do not replace the pointer");
    store.plannerMutate(second.id, second.revision, "delete_plan");
    assert.equal(store.lastPlanId("member-1"), null, "deleting the plan clears the pointer");
  } finally { done(); }
});

test("boxes clamp to the board and carry their cards when moved", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store, "Laptop");
    let plan = store.createPlan("Workshop");
    plan = store.plannerMutate(plan.id, plan.revision, "add_box", { label: "Shelf", x: 100, y: 120 });
    const box = plan.boxes[0];
    assert.equal(box.w, PLANNER.BOX_DEFAULT_W);
    assert.equal(box.label, "Shelf");

    plan = store.plannerMutate(plan.id, plan.revision, "add_item", {
      item_id: item.id, box_id: box.id, x: 0, y: 0,
    });
    const card = plan.items[0];
    assert.equal(card.box_id, box.id);
    assert.equal(card.x, box.x + PLANNER.BOX_PAD);
    assert.equal(card.y, box.y + PLANNER.BOX_HEADER_H);
    assert.equal(card.name, "Laptop");
    assert.equal(reason(() => store.plannerMutate(plan.id, plan.revision, "add_item", {
      item_id: item.id, x: 0, y: 0,
    })), "already_in_plan");

    plan = store.plannerMutate(plan.id, plan.revision, "move_box", { box_id: box.id, x: 99999, y: -50 });
    assert.equal(plan.boxes[0].x, PLANNER.W - box.w);
    assert.equal(plan.boxes[0].y, 0);
    assert.equal(plan.items[0].x, plan.boxes[0].x + PLANNER.BOX_PAD, "card follows the box");
    assert.equal(plan.items[0].y, 0 + PLANNER.BOX_HEADER_H);

    // Cannot shrink the box below the card it holds.
    plan = store.plannerMutate(plan.id, plan.revision, "resize_box", { box_id: box.id, w: 10, h: 10 });
    assert.equal(plan.boxes[0].w, Math.max(PLANNER.BOX_MIN_W, PLANNER.BOX_PAD + PLANNER.CARD_W + PLANNER.BOX_PAD));
    assert.equal(plan.boxes[0].h, Math.max(PLANNER.BOX_MIN_H, PLANNER.BOX_HEADER_H + PLANNER.CARD_H + PLANNER.BOX_PAD));

    // Removing the box unpacks the card but leaves it inside the board.
    plan = store.plannerMutate(plan.id, plan.revision, "delete_box", { box_id: box.id });
    assert.equal(plan.boxes.length, 0);
    assert.equal(plan.items[0].box_id, null);
  } finally { done(); }
});

test("cards move into and out of boxes with clamping; deleting an item removes its card", () => {
  const { store, done } = fresh();
  try {
    const item = addItem(store);
    const other = addItem(store, "Other");
    let plan = store.createPlan("Board");
    plan = store.plannerMutate(plan.id, plan.revision, "add_box", { label: "Bin", x: 0, y: 0 });
    const box = plan.boxes[0];
    plan = store.plannerMutate(plan.id, plan.revision, "add_item", { item_id: item.id, x: -999, y: 9999 });
    assert.equal(plan.items[0].x, 0);
    assert.equal(plan.items[0].y, PLANNER.H - PLANNER.CARD_H);

    plan = store.plannerMutate(plan.id, plan.revision, "move_item", {
      plan_item_id: plan.items[0].id, box_id: box.id, x: 9999, y: 9999,
    });
    assert.equal(plan.items[0].box_id, box.id);
    assert.equal(plan.items[0].x, box.x + box.w - PLANNER.BOX_PAD - PLANNER.CARD_W);
    assert.equal(plan.items[0].y, box.y + box.h - PLANNER.BOX_PAD - PLANNER.CARD_H);

    plan = store.plannerMutate(plan.id, plan.revision, "add_item", { item_id: other.id, x: 500, y: 500 });
    const second = plan.items.find((it) => it.item_id === other.id);
    plan = store.plannerMutate(plan.id, plan.revision, "remove_item", { plan_item_id: second.id });
    assert.equal(plan.items.length, 1);

    const revBefore = plan.revision;
    store.softDelete(item.id, item.code, "admin");
    const after = store.plannerPlan(plan.id);
    assert.equal(after.items.length, 0, "deleting the catalog item removes its card");
    assert.equal(after.revision, revBefore + 1, "affected plans become stale");
  } finally { done(); }
});
