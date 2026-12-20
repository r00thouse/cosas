// Planner plans: a freeform board of boxes and item cards (SPEC.md §8.17).
// Positions are in board units; the browser multiplies them by its pan/zoom.
export const version = 12;

export function up(db) {
  db.exec(`
    CREATE TABLE plans (
      id         INTEGER PRIMARY KEY,
      name       TEXT    NOT NULL,
      revision   INTEGER NOT NULL DEFAULT 1,
      created_at TEXT    NOT NULL,
      updated_at TEXT    NOT NULL
    );
    CREATE INDEX idx_plans_updated ON plans(updated_at DESC, id DESC);

    CREATE TABLE plan_boxes (
      id      INTEGER PRIMARY KEY,
      plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
      label   TEXT    NOT NULL,
      x       INTEGER NOT NULL,
      y       INTEGER NOT NULL,
      w       INTEGER NOT NULL,
      h       INTEGER NOT NULL
    );
    CREATE INDEX idx_plan_boxes_plan ON plan_boxes(plan_id, id);

    CREATE TABLE plan_items (
      id      INTEGER PRIMARY KEY,
      plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES items(id),
      box_id  INTEGER REFERENCES plan_boxes(id) ON DELETE SET NULL,
      x       INTEGER NOT NULL,
      y       INTEGER NOT NULL
    );
    CREATE INDEX idx_plan_items_plan ON plan_items(plan_id, id);
    CREATE INDEX idx_plan_items_item ON plan_items(item_id);
    CREATE UNIQUE INDEX idx_plan_items_unique ON plan_items(plan_id, item_id);
  `);
}
