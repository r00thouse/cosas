# hacklab-cosas

Barebones inventory for a hacklab / hackerspace.

**Status: implemented.** [`SPEC.md`](SPEC.md) is the contract; the code follows it.

## Summary

- Node 24, one SQLite file, **two npm dependencies** (QR encode/decode only), no
  framework, no ORM, no bundler, no build step.
- Login via Kanidm (OIDC, confidential client with secret, PKCE S256, ES256).
- Admins manage inventory; signed-in members can start loans and run event checklists.
- QR stickers are generated freely and pre-printed; a code is bound to an item when
  it is first scanned and registered.
- Add from a phone: `/add` opens the camera, scans a printed sticker, and drops you on
  the register form. Typing the code is always available.
- Up to 8 photos per item (files next to the database or in an S3-compatible bucket,
  only names in the DB), with an optional crop step after picking one, drag-free
  reordering (the first is the main photo), and an optional main-photo thumbnail in
  the list.
- Responsive from a 390 px phone up, installable as a PWA, works offline for the shell.
- Two languages: en, es.
- Dates are stored as UTC and shown in `America/La_Paz` (UTC−4); event
  `datetime-local` values are interpreted there.
- A JSON API at `/api/v1` with admin-created tokens (`read`, `write`, or `kiosk` for
  the loan tablet); `GET /items/<code>` works without a token for the public item
  fields. Plus the [API guide](API.md) and an OpenAPI description served by the app
  itself.
- Lending: an admin marks an item *can be lent*; anyone signed in can start a loan from
  their phone, and only the tablet (a `kiosk` token) or an admin marks it returned.
  `/leases` is the admin loan book, with overdue loans badged.
- Events: an admin reserves items for an event, then anyone signed in scans them out,
  checks them off, and returns them. The event page tracks missing items, and returns
  put each item back in the location it came from.
- Audit: every change is recorded, and `/audit` (admin) lists each one with the
  item's current state and the old → new values; the item page shows its own history.
- `docker compose` deployment behind the operator's existing nginx (TLS terminated
  there; the app speaks plain HTTP).

## Quick start (dev)

```bash
./dev.sh doctor      # node 24, curl, setsid, free ports, repo files
./dev.sh             # start app (:8080) and the mock Kanidm IdP (:9010) — no build
./dev.sh test        # HTTP smoke test of the running stack
./dev.sh down        # stop; ./dev.sh reset starts again from an empty database
```

`./dev.sh` is the whole platform in one command and needs **Node 24 plus curl, no
Docker**: it starts `node --watch server.js` and `node tools/mock-idp/server.js`,
writes the dev environment to `.dev/env` (gitignored, dev secrets only) and the logs
to `.dev/`, waits until both answer, and prints the URLs. Server-side edits reload on
save; `public/*` is served from disk. Data lives in `./dev-data/`. Docker is only for
building the deploy image.

How to test it, layer by layer, is in [`TESTING.md`](TESTING.md).

## Layout

| Path | What |
|---|---|
| [`API.md`](API.md) | Integration guide for the JSON API: tokens, curl and Python examples, error table, conventions |
| [`openapi.json`](openapi.json) | OpenAPI 3 description of `/api/v1` |
| [`SPEC.md`](SPEC.md) | The complete spec: routes, schema, OIDC, codes/QR, i18n, ops, acceptance checklist, build order, decision log |
| [`TESTING.md`](TESTING.md) | Manual test guide for the local platform |
| [`dev.sh`](dev.sh) | Powers on / off / resets / smoke-tests the local platform (plain node, no build) |
| [`compose.yaml`](compose.yaml) | Production-shaped: app only, published on all interfaces (firewall it), `${DB_DIR}`/`${PHOTO_HOST_DIR}` bind mounts, knobs from `.env` |
| [`.env.example`](.env.example) | Operator configuration reference |
| `server.js`, `store.js`, `api.js`, `tokens.js`, `oidc.js`, `code.js`, `codes.js`, `time.js`, `views.js`, `i18n.js`, `html.js`, `security.js`, `config.js`, `qrcode.js`, `multipart.js`, `photos.js`, `storage.js`, `s3.js`, `assets.js` | The app: no framework, no build step (three front-end deps: QR encode, QR decode, cropper). `storage.js` switches between `PHOTO_DIR` and S3; `s3.js` is a zero-dependency SigV4 client |
| `db/migrations/` | Schema migrations, applied at boot (`001_init` … `011_events`) |
| `public/` | CSS, browser scripts (`app.js`, `scan.js`), `sw.js`, manifest, icons |
| `package.json`, `package-lock.json` | Runtime deps: `qrcode-generator` (server-side sticker SVG) and `jsqr` (camera decoding, served at `/vendor/jsQR.js`) |
| `tools/mock-idp/` | Dev-only stand-in for Kanidm (PKCE + ES256, same shape) |
| `tools/gen-codes.js`, `tools/gen-icons.js` | Sticker codes and PWA icons from the CLI (both zero-dep) |
| `tools/migrate-storage.js` | Move item photos between disk and S3 (`npm run migrate-storage -- --to s3`) |
| `tools/test/` | Unit (`code`, `upload`, `qr`, `tokens`, `leases`, `events`, `audit`) and end-to-end tests (`npm test`, `npm run test:e2e`) |

## Production

`docker compose up -d --build` with a real `.env`, behind the operator's nginx. Pick the
public hostname and store `CODE_SECRET` **before printing stickers** — both are baked
into every printed QR (SPEC.md §9.3b).

The published port listens on every interface so nginx can live elsewhere; firewall
it to the proxy host and keep `TRUST_PROXY=1` only when a proxy really sets
`X-Forwarded-For`.

`.env` is authoritative: `PORT`, `DB_PATH`, `PHOTO_DIR`, `TRUST_PROXY`, `DB_DIR` and
`PHOTO_HOST_DIR` are interpolated by `compose.yaml` (`${NAME:-default}`), so editing the
file is enough — no compose edits, no `-e` flags. `S3_*` values are read by the app
from the same file (`env_file`), so they need no compose interpolation either.

Photos can stay on disk (`PHOTO_DIR`, the default) or go to any S3-compatible bucket
by setting `S3_BUCKET` plus `S3_ENDPOINT`/keys. The bucket is private by default; the
app still serves `/photo/...` itself. Set `S3_PUBLIC_URL` only when the bucket is
public (Garage's web endpoint, a bucket website, or a CDN): photos then get direct
public URLs and bypass the app's auth and cache. To move an existing install, stop
the app and run `npm run migrate-storage -- --to s3 --verify --delete-source`;
`--to disk` moves the other way, and `--dry-run` only reports. See `.env.example`
for the variables, including the Garage split between the S3 API endpoint and the
public web endpoint.

All state lives inside this directory, in the two bind mounts `./data` (database) and
`./photos` (item images), plus `.env` — unless photos live in S3, in which case the
bucket is the second copy and `./photos` may be empty. Nothing is written elsewhere —
no named Docker volumes, no home directories — so `tar` of the checkout (minus
`node_modules/`) is a complete backup, and restoring it is "copy it back, `docker
compose up -d --build`". Both directories must be writable by uid 1000 (the image's
`node` user): `mkdir -p data photos && sudo chown 1000:1000 data photos`. Skip that and
the app exits with `db.open_failed` plus that exact hint in `docker compose logs`. Hot
copy of just the database: `sqlite3 data/cosas.db ".backup 'data/backup-$(date +%F).db'"`.
