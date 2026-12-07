# cosas API v1

The inventory has a JSON API at `/api/v1`. It is the same store the web app uses:
anything you write here shows up on the item page and in the CSV export, and vice
versa. This page is also served by the app itself at `GET /api/v1/docs`, and the
machine-readable description is at `GET /api/v1/openapi.json`.

- Base URL: `https://<your-host>/api/v1`
- Auth: `Authorization: Bearer cosas_…` for API tokens, or a Kanidm access token
  from the r00thouse app. `GET /items/:code` needs no credential and answers the
  public item shape.
- Bodies and answers: JSON (`application/json`), except photo bytes and the CSV.
- Errors: always JSON, always `{"error": {"code", "message", "fields?"}}`.

---

## 1. Getting a token

Only an admin can create tokens, in the **web app**, not over the API:

1. Sign in and open **API tokens** in the header menu (`/admin/tokens`).
2. Name it after the client ("label printer", "website", "home assistant").
3. Pick a scope:
   - **Read only** — `GET` everything. Any write is `403`.
   - **Read and write** — everything an admin can do, including deleting items.
   - **Tablet (loans only)** — the kiosk scope: start and close loans, nothing
     else. It cannot edit, delete or register items, and it cannot list the loan
     book. This is what a public tablet in the space runs on (see [Loans](#loans)).
4. Press **Create token** and copy the value. It is shown once; the server keeps
   only a prefix and a SHA-256 hash, so a database copy cannot be replayed.

```
cosas_ynMhbUYxZXVy92AxrezTsqYGjK9Cm80XAQJGbaV04UA
```

Revoking is immediate: the next request with that token is a `401`.

Do not put a token in a URL, a git repository or client-side JavaScript. Send it
in the `Authorization` header only.

### Personal login from the r00thouse app

The Android app signs people in with Kanidm and sends the resulting **access
token** as `Authorization: Bearer …`. It is not a `cosas_` token: the app has no
client secret, and Cosas verifies the token by introspection at the Kanidm
endpoint discovered from `OIDC_APP_ISSUER`/`OIDC_DISCOVERY_URL`.

The app client is public and must use PKCE. It requests `openid profile
cosas_read`; members of the configured admin group also receive `cosas_admin` as
a supplemental scope. Cosas maps those scopes, never a default:

| Kanidm scope | Cosas principal |
| --- | --- |
| `cosas_admin` | `role=admin`, `scope=write` |
| `cosas_read` | `role=member`, `scope=read` |
| neither | `401` |

A personal token is short-lived (15 minutes). The app refreshes it with the
rotating refresh token. A `read` principal can browse but cannot lend; use a
`kiosk` API token for a shared tablet. Tokens are accepted on the same endpoints
as a `cosas_` token, except `/tokens`, which stays browser-session-only. If the
identity provider cannot be reached, the API answers `503 idp_unavailable`
rather than guessing.

---

## 2. Quickstart

```bash
export COSAS=https://inventory.example.org/api/v1
export COSAS_TOKEN=cosas_…

curl -s "$COSAS/me" -H "Authorization: Bearer $COSAS_TOKEN"
# {"kind":"token","id":3,"name":"website","scope":"read","role":"member"}
# A personal Kanidm token adds sub and expires_at:
# {"kind":"oidc","id":"…","sub":"…","name":"ana","scope":"read","role":"member","expires_at":"…"}
```

```bash
# What is in the lab right now?
curl -s "$COSAS/items?per_page=5" -H "Authorization: Bearer $COSAS_TOKEN"

# Find the PSUs
curl -s "$COSAS/items?q=psu&status=available" -H "Authorization: Bearer $COSAS_TOKEN"

# Take one out of stock
curl -s -X POST "$COSAS/items/2h000000nf6h9ssf/qty" \
  -H "Authorization: Bearer $COSAS_TOKEN" \
  -H "content-type: application/json" \
  -d '{"delta":-1}'
```

A list answer:

```json
{
  "items": [
    {
      "id": 42,
      "code": "2h000000nf6h9ssf",
      "code_pretty": "2H00-0000-NF6H-9SSF",
      "sticker_url": "https://inventory.example.org/r/2h000000nf6h9ssf",
      "name": "PSU ATX 500 W",
      "category": "psu",
      "model": "CX500",
      "serial": "",
      "location": "shelf b",
      "status": "available",
      "held_by": "",
      "thanks_to": "",
      "for_sale": false,
      "leaseable": false,
      "qty_mode": "count",
      "qty": 3,
      "notes": "",
      "photo_count": 1,
      "main_photo_url": "https://inventory.example.org/api/v1/items/2h000000nf6h9ssf/photos/7",
      "photos": [
        {
          "id": 7,
          "url": "https://inventory.example.org/api/v1/items/2h000000nf6h9ssf/photos/7",
          "created_at": "2026-03-02T18:11:04.221Z"
        }
      ],
      "deleted": false,
      "deleted_at": null,
      "created_at": "2026-03-02T18:11:04.221Z",
      "updated_at": "2026-04-19T09:02:55.104Z"
    }
  ],
  "page": 1,
  "per_page": 5,
  "total": 137,
  "pages": 28
}
```

---

## 3. Conventions

| Thing | Rule |
| --- | --- |
| Item `code` | 16 chars from Crockford base32 (`0-9 A-Z` minus `I L O U`). Case-insensitive; `2h000000nf6h9ssf` and `2H000000NF6H9SSF` are the same item. |
| `code_pretty` | The same code in `XXXX-XXXX-XXXX-XXXX`, for printing and logs. |
| `sticker_url` | Where a scan lands: `<origin>/r/<lowercase code>`. |
| `main_photo_url` | URL for the item's first photo, or `null` when it has none. Normally an API URL that needs the same token as the photo bytes; when the server sets `S3_PUBLIC_URL`, it is the direct public object URL and needs no token. |
| `photos` | Every photo in display order as `{id, url, created_at}`, main photo first. Authenticated item responses only; `url` normally needs the same token as the photo bytes, but is a direct public URL when `S3_PUBLIC_URL` is set. |
| `status` | `available`, `in_use`, `broken`, `missing`. |
| `qty_mode` | `count` (a number of things) or `bin` (a bin, `qty` is the count inside). |
| `for_sale` | Boolean. `true` also publishes the item in the anonymous shop window on `/`. |
| `leaseable` | Boolean. `true` lets a signed-in person lend it and a tablet take it back (see [Loans](#loans)). |
| `deleted` | Soft delete. Deleted items answer `410`, not `404`, and can be restored. |
| Timestamps | ISO 8601 UTC strings, e.g. `2026-04-19T09:02:55.104Z`. |
| Limits | `name` ≤ 200, `category` ≤ 100, `model`/`serial`/`location`/`held_by`/`thanks_to` ≤ 200, `notes` ≤ 4000, `qty` 0..100000. |

Empty strings are valid for the optional text fields. Send `""` to clear one.

### Unknown vs gone

A sticker code can be in three states, and the API mirrors the page:

| State | Answer |
| --- | --- |
| Unknown code (bad checksum, never issued) | `404 not_found` |
| Code was revoked by a rebind | `410 gone` |
| Item was deleted | `410 gone` |
| Live item | `200` |

`POST /items/:code/restore` is the one endpoint that accepts a deleted item.

---

## 4. Endpoints

Writes need a `write` token. `POST /tokens` and `DELETE /tokens/:id` need an
admin **browser session**; a token is always refused there.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/` | Index: versions, links, endpoint map, `capabilities`. No token needed. |
| `GET` | `/health` | Liveness probe. No token needed. |
| `GET` | `/docs` | This document, as Markdown. No token needed. |
| `GET` | `/openapi.json` | OpenAPI 3 description. No token needed. |
| `GET` | `/me` | Who the credential is. |
| `GET` | `/items` | List and filter. |
| `POST` | `/items` | Register an item. |
| `GET` | `/items/:code` | One item. No token needed; see [GET /items/:code](#get-itemscode). |
| `PATCH`, `PUT` | `/items/:code` | Edit fields (partial; `PUT` behaves the same). |
| `DELETE` | `/items/:code` | Soft-delete. |
| `POST` | `/items/:code/status` | Change status only. |
| `POST` | `/items/:code/qty` | Set or bump the quantity. |
| `POST` | `/items/:code/rebind` | Give the item a fresh sticker code. |
| `POST` | `/items/:code/restore` | Un-delete. |
| `GET` | `/items/:code/leases` | Open loans and history for one item. |
| `POST` | `/items/:code/leases` | Start a loan. |
| `GET` | `/leases` | The loan book (admin session). |
| `POST` | `/leases/:id/return` | Close a loan. |
| `GET` | `/members` | The people who log in (`kiosk`, `write`, personal admin or admin session). |
| `GET` | `/events` | List events. |
| `POST` | `/events` | Create a planned event. |
| `GET` | `/events/:id` | One event with its item holds. |
| `PATCH`, `PUT` | `/events/:id` | Edit a planned event. |
| `POST` | `/events/:id/start` | Make the event active. |
| `POST` | `/events/:id/close` | Close it after every hold is back or written off. |
| `POST` | `/events/:id/cancel` | Cancel a planned or active event. |
| `POST` | `/events/:id/check/start` | Begin a new presence-check round. |
| `POST` | `/events/:id/items` | Reserve an item for the event. |
| `DELETE` | `/events/:id/items/:code` | Remove a reservation. |
| `POST` | `/events/:id/items/:code/out` | Check the item out to the event. |
| `POST` | `/events/:id/items/:code/check` | Record a presence check. |
| `POST` | `/events/:id/items/:code/missing` | Flag or clear a missing item. |
| `POST` | `/events/:id/items/:code/return` | Bring the item back. |
| `POST` | `/events/:id/items/:code/lost` | Write the item off. |
| `GET` | `/items/:code/photos` | List photos. |
| `POST` | `/items/:code/photos` | Upload one or more photos. |
| `GET` | `/items/:code/photos/:id` | Photo bytes. |
| `DELETE` | `/items/:code/photos/:id` | Remove a photo. |
| `POST` | `/bulk` | Apply the same fields to many items. |
| `GET` | `/codes?n=` | Mint unused sticker codes. |
| `GET` | `/export.csv` | The full inventory as CSV. |
| `GET` | `/tokens` | List tokens (admin session). |
| `POST` | `/tokens` | Create a token (admin session). |
| `DELETE` | `/tokens/:id` | Revoke a token (admin session). |

The index at `GET /` also carries a `capabilities` array — `members`,
`member-leases`, `kiosk-open-leases`, `setup-qr`, `main-photo`, `item-photos`,
`public-item`, `events` — so a client can tell whether this server supports a
feature before it uses it.

### GET /items

Query parameters, all optional and combinable:

| Param | Meaning |
| --- | --- |
| `q` | Free text over name, model, serial, category, location, held_by, notes. |
| `category` | Exact category. |
| `status` | One of the four statuses. |
| `for_sale` | `1` to keep only items marked for sale. |
| `page` | 1-based. Default `1`. |
| `per_page` | 1..200. Default `50`. |

Always live items only, newest change first (`updated_at DESC`).

### GET /items/:code

One item by sticker code. **No token is needed**: the code is a capability to read
that item's public view, exactly like opening `/r/<code>` in a browser. Without a
credential the answer is the public shape only:

```json
{
  "item": {
    "code": "2h000000nf6h9ssf",
    "code_pretty": "2H00-0000-NF6H-9SSF",
    "sticker_url": "https://inventory.example.org/r/2h000000nf6h9ssf",
    "name": "PSU ATX 500 W",
    "category": "psu",
    "status": "available",
    "location": "shelf b",
    "qty": 3,
    "for_sale": false
  }
}
```

Serial, model, `held_by`, `thanks_to`, notes, photos and timestamps stay hidden.
Send a valid `read` or `write` token and the same URL answers the full `Item`
object from the list example above; a session cookie works too. A *bad* token is
still `401`, and the 404/410 split is unchanged.

### POST /items

```json
{"name": "Oscilloscope", "category": "test", "location": "bench 2", "qty": 1}
```

`code` is optional: omit it and the server mints a fresh sticker. Pass one when
you are registering against a sticker that is already printed. `409 conflict`
means the code is in use. The `Location` header of a `201` is the new item.

### PATCH /items/:code

Send only the fields you want to change. `name` and `category` may not become
empty. `qty` here is an absolute value; prefer `/qty` for increments because it
is atomic.

### POST /items/:code/qty

Exactly one of `qty` (absolute, `0..100000`) or `delta` (non-zero integer,
`±100000`). Sending both, or neither, is `422`.

```json
{"delta": -1}
```

The server clamps the result to `0..100000`, so a double scan at zero is not an
error.

### POST /items/:code/rebind

Retires the current sticker and answers `{"item": {...}, "old_code": "…"}`. The
old code is remembered, so scanning it later gives `410 gone` instead of
`404`. Use this when a sticker is damaged, not to "fix" a typo.

### POST /bulk

```json
{"ids": [42, 43, 44], "fields": {"location": "shelf c", "for_sale": true}}
```

Allowed fields: `status`, `category`, `location`, `held_by`, `thanks_to`,
`for_sale`. Up to 500 ids. Answers `{"updated": 3, "fields": ["location", "for_sale"]}`.
Unlike the web form, an explicit `""` clears a text field.

### GET /codes?n=

Returns `n` freshly generated codes that are not in use yet (1..500):

```json
{"codes": [{"code": "2h000000nf6h9ssf", "code_pretty": "2H00-0000-NF6H-9SSF", "sticker_url": "https://…/r/2h000000nf6h9ssf"}]}
```

Codes are minted offline-verifiable (an HMAC), so they do not need a row in the
database until an item claims them. This endpoint needs a `write` token because it
spends the code space.

### Photos

Photos are JPEG, PNG or WebP, at most 8 MB each and 8 per item.

Upload as JSON with a data URL:

```json
{"photo": "data:image/jpeg;base64,/9j/4AAQ…"}
```

or as multipart with the field `photo` repeated for several files:

```bash
curl -s -X POST "$COSAS/items/$CODE/photos" \
  -H "Authorization: Bearer $COSAS_TOKEN" \
  -F photo=@bench.jpg -F photo=@label.jpg
```

Both answer `201 {"photos": [{id, url, created_at}], "item": {...}}`. The `url`
points at the API path for the bytes, unless the server sets `S3_PUBLIC_URL`, in
which case it is a direct public object URL:

```bash
curl -s "$COSAS/items/$CODE/photos/$ID" -H "Authorization: Bearer $COSAS_TOKEN" -o photo.jpg
```

`GET /items/:code/photos` returns display order, so its first entry is the main photo.
The item's first photo in display order is its **main photo**: `main_photo_url` is that
photo's URL, or `null` when there are none. Every authenticated item response —
detail, list, create, edit, loan and photo upload — also carries the full `photos`
array in that same order, so a client can fetch every URL in one request. Reordering
in the web app changes the order without changing the item code.

### Loans

Items with `"leaseable": true` can be lent. A loan is its own row: it records who
took the item, how many units, when it is due, and who closed it. Lending also
drops `qty` by that amount, sets `status` to `in_use` and `held_by` to the
borrower's name; closing the last open loan puts the units back and returns the
item to `available`.

```json
{"borrower": "Sara", "hours": 4, "qty": 1, "notes": ""}
```

`borrower` is required (≤ 100 chars) unless the caller is an admin browser
session, where it defaults to the signed-in name. `hours` defaults to `24` and
must satisfy `0 < hours ≤ 8760`. `qty` defaults to `1` and must not exceed the
units on the shelf. The answer is `201` with the loan and the updated item, and a
`Location` header pointing at the loan:

A tablet should send `member_id` instead of `borrower` (see **Members**): the loan
then records the member's display name and their id. A `kiosk` token **must** use
`member_id`; sending both is `422`. The loan JSON carries `"member_id"`, `null`
for a typed name.

```json
{
  "lease": {
    "id": 12, "item_id": 42, "code": "2h000000nf6h9ssf",
    "code_pretty": "2H00-0000-NF6H-9SSF", "qty": 1, "borrower": "Sara",
    "channel": "kiosk", "started_at": "2026-04-19T09:02:55.104Z",
    "due_at": "2026-04-19T13:02:55.104Z", "returned_at": null,
    "returned_by": null, "return_channel": null, "notes": "", "member_id": null,
    "overdue": false
  },
  "item": {"code": "2h000000nf6h9ssf", "qty": 2, "status": "in_use"}
}
```

The item treats `qty` as what is on the shelf. If you lend the last unit, the
item shows `qty: 0` and the loan form on the page is replaced by a "nothing left"
hint.

| Verb | Path | Who | Does |
| --- | --- | --- | --- |
| `POST` | `/items/:code/leases` | `kiosk`, `write`, admin session | Start a loan (`member_id`, or `borrower` for `write`/session). |
| `POST` | `/leases/:id/return` | `kiosk`, `write`, admin session | Close a loan: `{"lease": {…}, "item": {…}}`. |
| `GET` | `/items/:code/leases` | `write`, admin session | `{"open": [loan], "history": [loan]}` (50 newest). |
| `GET` | `/items/:code/leases` | `kiosk` | `{"open": [loan]}` only — no history key. |
| `GET` | `/leases` | admin session | `?state=open\|overdue\|closed\|all`, `q=`, `page`, `per_page`. Answers `{leases, page, per_page, total, pages, overdue}`. |

A **read** token can see the loan fields on items but cannot start or close one:
that is `403`. A `kiosk` token can start and close loans and read the open loans of
the item in front of it; it is refused on `GET /leases` and on every other write.

Returning is idempotent in intent but not in effect: the second `POST` to the same
loan answers `409` with "That loan was already closed.", so a tablet that retries
after a timeout gets a clear answer rather than a double credit. Unknown ids are
`404`.

A loan whose `due_at` has passed keeps `"overdue": true` and stays open; nothing
expires it automatically. In the web app overdue loans are badged, and the header
links to `/leases` with the count.

### Members

The people who have logged in to this server at least once. A login upserts one
row: the OIDC subject (never exposed), the `preferred_username`, a display name
and the last login time. A member may borrow while the last login is younger than
30 days — after that the tablet refuses with `409 member_inactive` and they have
to sign in again.

`GET /members?q=&page=&per_page=` (a `kiosk` or `write` token, or an admin
session; a `read` token is `403`):

```json
{
  "members": [
    {"id": 7, "display_name": "Ana Pérez", "username": "ana",
     "can_borrow": true, "last_login_at": "2026-11-30T10:00:00.000Z"}
  ],
  "page": 1, "per_page": 50, "total": 1, "pages": 1
}
```

`q` is a case-insensitive substring of the display name or username (≤ 100
chars), `page` is 1-based, `per_page` is 1..200 (default 50), sorted by display
name. There is no `sub`, email or group in the answer.

Starting a loan for a member:

```bash
curl -s -X POST "$COSAS/items/$CODE/leases" \
  -H "Authorization: Bearer $KIOSK_TOKEN" -H "content-type: application/json" \
  -d '{"member_id": 7, "hours": 4, "qty": 1}'
```

| What you sent | Answer |
| --- | --- |
| `member_id` and `borrower` together | `422` `{fields: {"borrower": "xor member_id"}}` |
| a kiosk token without `member_id` | `422` `{fields: {"member_id": "required for kiosk"}}` |
| an id that does not exist | `422` `{fields: {"member_id": "unknown"}}` |
| a member whose last login is ≥ 30 days old | `409` `member_inactive` |

`write` tokens and admin sessions may still send a typed `borrower`: the web app
does, and those loans have `"member_id": null`.

### Events

An event holds items while a fair, workshop or loan to a stand is running. The
event is its own record and every item on it is an `event_item` hold. A hold
snapshots where the item lived and what state it had, so returning it puts the
shelf back the way it was. A hold is exclusive for the whole item even when only
some units are reserved.

An event moves `planned → active → closed`, or `planned|active → cancelled`.
Dates are informational: the event starts and closes when an admin says so.
Metadata is frozen once the event is active; items can still be added or removed.

```json
{
  "event": {
    "id": 8, "name": "Feria del barrio", "place": "Plaza",
    "starts_at": "2026-06-01T09:00:00.000Z", "ends_at": "2026-06-02T18:00:00.000Z",
    "notes": "Puesto de la asociación", "state": "active",
    "check_started_at": "2026-06-01T10:00:00.000Z",
    "created_by": "ana", "created_at": "2026-05-20T10:00:00.000Z",
    "updated_at": "2026-06-01T09:00:00.000Z",
    "started_at": "2026-06-01T09:00:00.000Z", "started_by": "ana",
    "closed_at": null, "closed_by": null,
    "cancelled_at": null, "cancelled_by": null,
    "counts": {"reserved": 0, "out": 2, "returned": 1, "released": 0, "lost": 0, "missing": 0}
  }
}
```

`GET /events/:id` adds `items`, an array of holds:

```json
{
  "code": "2h000000nf6h9ssf", "name": "Proyector", "qty": 1,
  "state": "out", "original_location": "Shelf E",
  "original_status": "available", "original_held_by": "",
  "missing": false, "checked_out_at": "2026-06-01T09:10:00.000Z",
  "last_checked_at": "2026-06-01T10:05:00.000Z",
  "returned_at": null, "lost_at": null,
  "item_status": "in_use", "item_qty": 0, "item_location": "Shelf E",
  "item_held_by": "Feria del barrio", "deleted": false
}
```

The item fields are the live item, included as a convenience. `qty` on the hold is
how many units the event took; `item_qty` is what is on the shelf now.

All event timestamps are ISO 8601 UTC. A `starts_at`/`ends_at` value without an
offset is interpreted as `America/La_Paz` wall time (UTC−4); include an offset to
be explicit.

| Verb | Path | Who | Does |
| --- | --- | --- | --- |
| `GET` | `/events` | any token or admin session | `?state=planned\|active\|closed\|cancelled\|all`, `q=`, `page`, `per_page`. Answers `{events, page, per_page, total, pages}` without `items`. |
| `POST` | `/events` | `write` | Create a planned event: `{name, place, starts_at, ends_at, notes}`. `201` with `Location: /api/v1/events/{id}`. |
| `GET` | `/events/:id` | any token or admin session | One event with `items`. |
| `PATCH`, `PUT` | `/events/:id` | `write` | Edit any of the four fields while planned. Partial for `PATCH`. |
| `POST` | `/events/:id/start` | `write` | Freeze metadata and make the event active. |
| `POST` | `/events/:id/close` | `write` | Close it. Refused while any hold is `out`. |
| `POST` | `/events/:id/cancel` | `write` | Cancel it. Refused while any hold is `out`; reservations are released. |
| `POST` | `/events/:id/check/start` | `write` | Start a new presence-check round. The event's `check_started_at` moves to now. |
| `POST` | `/events/:id/items` | `write` | Reserve `{code, qty}` (qty defaults to 1). `201` with `{event_item, counts}`. |
| `DELETE` | `/events/:id/items/:code` | `write` | Remove a `reserved` hold. `204`. |
| `POST` | `/events/:id/items/:code/out` | `write` | Take the reserved units out: `qty` drops, the item becomes `in_use`, `held_by` is the event name. |
| `POST` | `/events/:id/items/:code/check` | `write` | Record that the item is present. Clears a missing flag. |
| `POST` | `/events/:id/items/:code/missing` | `write` | `{"missing": true\|false}`. A flag only; the item stays out. |
| `POST` | `/events/:id/items/:code/return` | `write` | Put the units back, restore the original location, and restore status/held_by when they still belong to the event. |
| `POST` | `/events/:id/items/:code/lost` | `write` | Write the item off: the hold becomes `lost`, the item becomes `missing`, and the units are not credited back. |

Out and return are idempotent: a second call answers `200` with
`"already": true` and changes nothing. A check that clears a missing flag answers
`"found": true`. A normal check is not written to the audit log; out, return,
missing/found and lost are.

Reserve refuses an item that is deleted, not `available`, on loan, or already on
another open event. A close or cancel with any `out` hold is `409` with
`{"error":{"code":"conflict","reason":"event_has_out_items"}}`. The other event
reasons are `item_busy`, `item_not_available`, `event_not_active`,
`event_not_planned`, `event_not_open`, `not_in_event`, `not_reserved`, `not_out`
and `no_qty`.

A `kiosk` token is refused on the whole event subtree: events are admin data, not
a tablet lend. A `read` token can list and read events but cannot mutate one.

### GET /export.csv

The same 15 columns as the web export, UTF-8, CRLF, quoted cells, newest last:

```
code,name,category,model,serial,location,status,held_by,thanks_to,for_sale,qty,notes,photos,created_at,updated_at
```

---

## 5. Errors

```json
{
  "error": {
    "code": "validation",
    "message": "Some fields are missing or invalid.",
    "fields": {"qty": "integer 0..100000"}
  }
}
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `bad_request` | The body is not a JSON object. |
| 401 | `unauthorized` | Missing, unknown or revoked token. |
| 403 | `forbidden` | A `read` token or read-only personal principal tried to write, a `kiosk` token tried anything but a loan or touched events, or a token tried to manage tokens. |
| 404 | `not_found` | No such code, item, photo or endpoint. |
| 405 | `method_not_allowed` | The path exists but not for that verb. |
| 409 | `conflict` | The sticker is already in use, a restore collided, a loan cannot be started/closed, or an event action was refused. Event refusals carry `error.reason` (`event_has_out_items`, `item_busy`, `not_in_event`, …). |
| 410 | `gone` | The item is deleted or the sticker was retired. |
| 413 | `too_large` | Body over 12 MB, or a photo over 8 MB. |
| 422 | `validation` | A field is missing, out of range or the wrong type. `fields` names it. |
| 429 | `rate_limited` | More than 240 requests a minute for this token/IP. Retry after `Retry-After` seconds. |
| 500 | `internal` | A bug. It is logged with a request id on the server. |
| 503 | `idp_unavailable` | A personal token could not be checked because Kanidm is unreachable. Retry later. |

Retrying: `429` and `5xx` are safe to retry with backoff. `409` and `422` are
not — fix the payload first.

---

## 6. Agents: a compact contract

If you are an automated client, this is the whole shape you need.

```python
import json, urllib.request

BASE = "https://inventory.example.org/api/v1"
TOKEN = "cosas_…"

def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + TOKEN)
    if data: req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.load(r) if "json" in r.headers.get("content-type", "") else r.read()
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

# Find it, then decrement it.
status, page = call("GET", "/items?q=arduino&status=available")
item = page["items"][0]
status, out = call("POST", f"/items/{item['code']}/qty", {"delta": -1})
```

Rules of thumb:

1. Start with `GET /me` to confirm the token and its scope.
2. Use `code`, not `id`, in URLs. `id` is a database detail and is only stable for
   the life of the row.
3. A `410` means "this sticker used to be something, it is not any more". Do not
   retry and do not treat it as a network error.
4. Read `error.fields` before resubmitting a `422`.
5. Poll `GET /items?page=1` rather than the CSV if you only need changes; CSV is
   for a full snapshot and is a single request over the whole table.
6. Do not create a new item to change one: `PATCH` the existing code. Rebinding
   (`/rebind`) is for damaged stickers only.
7. Loans are not quantity edits. Use `POST /items/:code/leases` and
   `POST /leases/:id/return` so the loan book and `held_by` stay correct; a bare
   `/qty {"delta": -1}` is an inventory adjustment, not a lend.
8. `GET /items/:code` works without a token for the public fields. A client that
   only has a sticker code (a shelf display, a phone scan) can still name the item;
   send a token when it needs serial, model, notes or photos.

### Idempotency

There is no `Idempotency-Key` header. The safe patterns are:

- `POST /status`, `PATCH` and `/qty` with `{"qty": n}` are naturally idempotent.
- For `{"delta": ±1}`, a retried request applied twice will double count. If that
  matters, send the absolute `qty` you observed instead.
- A retried `POST …/leases` creates a second loan. Give the tablet a local guard
  (disable the button until the answer arrives) or reconcile with
  `GET /items/:code/leases`. Closing a loan *is* safe to retry: the second call
  answers `409` and nothing is credited twice.

---

## 7. A tablet that only lends

The recommended shape for a fixed tablet in the space:

1. Admin creates a **Tablet (loans only)** token. The one-time page shows a
   `cosas://setup?v=1&url=…&token=…&kiosk=1` QR — scan it on the tablet once; it
   carries the API base and the token. Do not screenshot or share it, and never
   put the token in a URL served to visitors.
2. The tablet is the only client that closes loans. A phone can start one; only
   the tablet (or an admin in the web app) can mark it returned.
3. The tablet does not log anyone in: it lists `GET /members`, the person picks
   themselves, and the loan is started with their `member_id`.

```bash
# who can borrow?
curl -s "$COSAS/members?q=ana" -H "Authorization: Bearer $KIOSK_TOKEN"

# lend
curl -s -X POST "$COSAS/items/$CODE/leases" \
  -H "Authorization: Bearer $KIOSK_TOKEN" -H "content-type: application/json" \
  -d '{"member_id":7,"hours":4,"qty":1}'

# what is out on this item? (open loans only)
curl -s "$COSAS/items/$CODE/leases" -H "Authorization: Bearer $KIOSK_TOKEN"

# take it back: the id comes from the answer above, or from a local list
curl -s -X POST "$COSAS/leases/12/return" \
  -H "Authorization: Bearer $KIOSK_TOKEN" -H "content-type: application/json" -d '{}'
```

A kiosk token cannot read the loan book, edit items or mint new stickers. If the
tablet is stolen, revoking the token in `/admin/tokens` stops it at the next
request, and an admin can close the open loans from `/leases`.

---

## 8. CORS

The API is same-origin by default. If a browser app on another origin must call
it, the operator sets `API_CORS_ORIGINS` (comma-separated, or `*`) in the
environment. Preflight `OPTIONS` is answered without a token; the actual request
still needs one.

Tokens are bearer credentials: an origin allowed by CORS can read any token the
browser was given. Keep the list narrow, and prefer a server-side integration.

---

## 9. Webhooks and limits

There are no webhooks: poll `GET /items` (it is ordered by `updated_at`) or run a
scheduled `GET /export.csv`. The API is intentionally small — if you need
something it does not do, the CSV export and the SQLite file are the escape
hatches, not a new endpoint written from the client side.
