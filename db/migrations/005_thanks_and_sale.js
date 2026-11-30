// 005_thanks_and_sale — the two extra item fields (SPEC.md §6.2): who we have to
// thank for the object, and whether it is on offer. Both default to "not set", so
// an existing database upgrades in place without rewriting a row.
export const version = 5;

export function up(db) {
  db.exec(`ALTER TABLE items ADD COLUMN thanks_to TEXT NOT NULL DEFAULT ''`);
  db.exec(`ALTER TABLE items ADD COLUMN for_sale INTEGER NOT NULL DEFAULT 0 CHECK (for_sale IN (0,1))`);
}
