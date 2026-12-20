// 013_planner_last — remember the last planner plan each member opened so
// `/planner` can return them to it. The FK clears the pointer when a plan is
// deleted, letting `/planner` fall back to the empty starting board.
export const version = 13;

export function up(db) {
  db.exec("ALTER TABLE members ADD COLUMN last_plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL");
  db.exec("CREATE INDEX idx_members_last_plan ON members(last_plan_id)");
}
