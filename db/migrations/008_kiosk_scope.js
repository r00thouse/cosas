// 008_kiosk_scope — the `kiosk` token scope (SPEC.md §8.14).
//
// A tablet at the hackerspace holds one of these: it can start and close loans, and
// nothing else, so a tablet left on a desk cannot edit or delete inventory. SQLite
// cannot widen a CHECK in place, so the table is rebuilt; the rebuild is mechanical
// and keeps every row, id and revocation timestamp.
export const version = 8;

export function up(db) {
  db.exec(`
CREATE TABLE api_tokens_next (
  id           INTEGER PRIMARY KEY,
  name         TEXT    NOT NULL,
  prefix       TEXT    NOT NULL UNIQUE,
  hash         TEXT    NOT NULL,
  scope        TEXT    NOT NULL DEFAULT 'read'
                       CHECK (scope IN ('read','write','kiosk')),
  created_by   TEXT    NOT NULL,
  created_at   TEXT    NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);
INSERT INTO api_tokens_next (id, name, prefix, hash, scope, created_by, created_at, last_used_at, revoked_at)
  SELECT id, name, prefix, hash, scope, created_by, created_at, last_used_at, revoked_at FROM api_tokens;
DROP TABLE api_tokens;
ALTER TABLE api_tokens_next RENAME TO api_tokens;
`);
}
