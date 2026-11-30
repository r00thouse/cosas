// 006_api_tokens — API tokens for other apps (SPEC.md §8.13). A token is a random
// secret shown once at creation; only its SHA-256 hash and a short prefix for lookup
// are stored. `scope` is 'read' (GET only) or 'write' (GET + mutations).
export const version = 6;

export function up(db) {
  db.exec(`
CREATE TABLE api_tokens (
  id           INTEGER PRIMARY KEY,
  name         TEXT    NOT NULL,              -- human label, e.g. "home automation"
  prefix       TEXT    NOT NULL UNIQUE,       -- first chars of the token, for lookup + display
  hash         TEXT    NOT NULL,              -- hex SHA-256 of the whole token
  scope        TEXT    NOT NULL DEFAULT 'read'
                       CHECK (scope IN ('read','write')),
  created_by   TEXT    NOT NULL,              -- session.sub of the admin who made it
  created_at   TEXT    NOT NULL,
  last_used_at TEXT,                          -- ISO-8601 UTC, NULL until first call
  revoked_at   TEXT                           -- soft revoke: the row stays for the audit
);
`);
}
