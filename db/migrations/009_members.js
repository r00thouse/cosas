// 009_members — a directory of the people who have signed in to Cosas.
//
// The kiosk tablet needs to answer "who is this?" without a free-text name: a typed
// name could bypass the "signed in during the last 30 days" rule and was a typo
// factory. A row is written by the OIDC login path (`server.js` → `handleCallback`),
// so the table is exactly the set of people who have authenticated at least once.
//
// `sub` is the stable OIDC subject and the upsert key; it is never exposed over the
// API. `member_id` on `leases` is nullable on purpose: loans made from the web app,
// from a phone, or before this migration have no member and keep working.
export const version = 9;

export function up(db) {
  db.exec(`
CREATE TABLE members (
  id            INTEGER PRIMARY KEY,
  sub           TEXT NOT NULL UNIQUE,       -- OIDC subject, stable
  username      TEXT NOT NULL DEFAULT '',   -- preferred_username
  display_name  TEXT NOT NULL,              -- full name, fallback username/sub
  last_login_at TEXT NOT NULL,              -- ISO 8601 UTC
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_members_name ON members(display_name COLLATE NOCASE);
`);
  db.exec(`ALTER TABLE leases ADD COLUMN member_id INTEGER REFERENCES members(id)`);
  db.exec(`CREATE INDEX idx_leases_member ON leases(member_id)`);
}
