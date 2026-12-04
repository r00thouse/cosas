// Events and their exclusive item holds (SPEC.md §8.14a). An event is not a loan:
// it has no borrower or due time, and it snapshots where each item came from so a
// return can put it back. `items.qty` still means units on the shelf.
export const version = 11;

export function up(db) {
  db.exec(`
    CREATE TABLE events (
      id               INTEGER PRIMARY KEY,
      name             TEXT    NOT NULL,
      place            TEXT    NOT NULL DEFAULT '',
      starts_at        TEXT    NOT NULL,
      ends_at          TEXT    NOT NULL,
      notes            TEXT    NOT NULL DEFAULT '',
      state            TEXT    NOT NULL DEFAULT 'planned'
                       CHECK (state IN ('planned','active','closed','cancelled')),
      check_started_at TEXT,
      created_by       TEXT    NOT NULL,
      created_at       TEXT    NOT NULL,
      updated_at       TEXT    NOT NULL,
      started_at       TEXT,
      started_by       TEXT,
      closed_at        TEXT,
      closed_by        TEXT,
      cancelled_at     TEXT,
      cancelled_by     TEXT
    );
    CREATE INDEX idx_events_when  ON events(starts_at DESC, id DESC);
    CREATE INDEX idx_events_state ON events(state, starts_at DESC, id DESC);

    CREATE TABLE event_items (
      id                INTEGER PRIMARY KEY,
      event_id          INTEGER NOT NULL REFERENCES events(id),
      item_id           INTEGER NOT NULL REFERENCES items(id),
      code              TEXT    NOT NULL,
      name              TEXT    NOT NULL,
      qty               INTEGER NOT NULL CHECK (qty > 0 AND qty <= 100000),
      state             TEXT    NOT NULL DEFAULT 'reserved'
                        CHECK (state IN ('reserved','out','returned','released','lost')),
      original_location TEXT    NOT NULL DEFAULT '',
      original_status   TEXT    NOT NULL,
      original_held_by  TEXT    NOT NULL DEFAULT '',
      missing_at        TEXT,
      missing_by        TEXT,
      checked_out_at    TEXT,
      checked_out_by    TEXT,
      last_checked_at   TEXT,
      last_checked_by   TEXT,
      returned_at       TEXT,
      returned_by       TEXT,
      return_channel    TEXT CHECK (return_channel IN ('web','api')),
      released_at       TEXT,
      released_by       TEXT,
      lost_at           TEXT,
      lost_by           TEXT,
      created_by        TEXT    NOT NULL,
      created_at        TEXT    NOT NULL,
      updated_at        TEXT    NOT NULL
    );
    CREATE INDEX idx_event_items_event ON event_items(event_id, state);
    CREATE INDEX idx_event_items_item  ON event_items(item_id, state);
    CREATE UNIQUE INDEX idx_event_items_open
      ON event_items(item_id) WHERE state IN ('reserved','out');
  `);
}
