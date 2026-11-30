// 007_leases — lending objects out (SPEC.md §8.14). Two pieces:
//
// * `items.leaseable` is the admin's "this may leave the hackerspace" flag. It
//   defaults to 0, so an existing database keeps every item in-house until someone
//   ticks the box.
// * `leases` is append-only history: a row per loan, never rewritten except to set
//   `returned_at` / `returned_by` / `return_channel` once. The open rows are what
//   the UI and the API read; a row with `returned_at` is history.
//
// `qty` is how many units of the item went out, so five cables on one sticker can
// be lent three at a time. `code` keeps the sticker the loan was made with, even
// after a rebind, because the audit is about the object, not the sticker.
export const version = 7;

export function up(db) {
  db.exec(`ALTER TABLE items ADD COLUMN leaseable INTEGER NOT NULL DEFAULT 0 CHECK (leaseable IN (0,1))`);
  db.exec(`
CREATE TABLE leases (
  id             INTEGER PRIMARY KEY,
  item_id        INTEGER NOT NULL REFERENCES items(id),
  code           TEXT    NOT NULL,              -- sticker at the time of the loan
  qty            INTEGER NOT NULL DEFAULT 1
                         CHECK (qty > 0),
  borrower       TEXT    NOT NULL,              -- who took it, as typed or signed in
  actor          TEXT    NOT NULL,              -- session.sub, or token:<id>
  channel        TEXT    NOT NULL
                         CHECK (channel IN ('web','kiosk','api')),
  token_id       INTEGER REFERENCES api_tokens(id),
  started_at     TEXT    NOT NULL,
  due_at         TEXT    NOT NULL,
  returned_at    TEXT,                          -- NULL while the loan is open
  returned_by    TEXT,
  return_channel TEXT CHECK (return_channel IN ('web','kiosk','api')),
  notes          TEXT    NOT NULL DEFAULT ''
);
`);
  // Open loans of one item are looked up on every item page and every scan.
  db.exec(`CREATE INDEX idx_leases_open ON leases(item_id) WHERE returned_at IS NULL`);
  // The leases page reads the newest first, open or closed.
  db.exec(`CREATE INDEX idx_leases_started ON leases(started_at DESC, id DESC)`);
}
