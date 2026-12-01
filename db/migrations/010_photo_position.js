// 010_photo_position — the first photo is the item's main photo (§8.8). Until now
// the grid followed `id`; an explicit position lets the item panel put any photo
// first. Existing rows keep their current order: backfill per item, by id.
export const version = 10;

export function up(db) {
  db.exec("ALTER TABLE item_photos ADD COLUMN position INTEGER NOT NULL DEFAULT 0");
  const rows = db.prepare("SELECT id, item_id FROM item_photos ORDER BY item_id, id").all();
  const update = db.prepare("UPDATE item_photos SET position = ? WHERE id = ?");
  let itemId = null;
  let position = 0;
  for (const row of rows) {
    if (row.item_id !== itemId) {
      itemId = row.item_id;
      position = 0;
    }
    position += 1;
    update.run(position, row.id);
  }
  db.exec("CREATE INDEX item_photos_position ON item_photos (item_id, position, id)");
}
