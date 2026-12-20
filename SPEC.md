# hacklab-cosas — Inventory system spec

Version: 1.0 (draft for review) · Status: ready to implement · Languages: en, es

A barebones inventory for a hacklab / hackerspace. The defining constraint of the
whole project is that it stays small: one Node process, one SQLite file, no
frameworks, no ORM, no CSS toolchain, no i18n library. Everything below is written
so that an implementer can build it without making design decisions of their own.

---

## 1. Goals

1. Track physical gear: monitors, laptops, desktops, HDDs/SSDs, RAM, GPUs, PSUs,
   SBCs, phones, tablets, routers, switches, keyboards, mice, 3D printers,
   microcontrollers.
2. Every item is reachable by **sticker**: print a batch of QR codes *before*
   knowing what they will be stuck on, stick them on gear, scan to register.
3. Short, unguessable URLs that fit on a sticker. No sequential IDs in URLs.
4. Only **hacklab members** can log in, via **Kanidm** (OIDC). Every logged-in user
   is an admin *for now*; role separation is a Kanidm-side change later.
5. Two languages, English and Spanish.
6. Deploy with `docker compose` behind an existing nginx that terminates TLS.

## 2. Non-goals (explicitly deferred, not "later maybe" features)

- Item movement history, loans, "who has it when", due dates.
- Barcode / serial-number scanning. (Reading *our own* QR stickers from a phone is in
  scope, §8.9.)
- Galleries, image editing, EXIF cleanup or server-side thumbnails (several photos per
  item *are* in scope, §8.8, up to 8; no other file uploads).
- Email notifications.
- CSV/JSON *import* (export is in, see §8 route 17).
- Webhooks and push notifications. (A read/write JSON API with tokens is *in*
  scope as of v1.1, §8.12; the tokens are created by an admin in the web app.)
- Label-sheet PDF generation, printer-specific templates. (The print page is
  generic: one QR per code, HTML + `@media print`.)
- Small parts (capacitors, resistors, screws), hand electrical tools, furniture.
- Multi-tenancy, multiple sites, multiple databases.
- Any "user profile" pages, avatars, display-name editing in-app.
- A "revoked codes" list or history UI. `forgotten_codes` exists only so a revoked
  sticker keeps its 410 page (§6.3); it is never listed anywhere.
- Second factor / step-up auth beyond what Kanidm enforces.

## 3. Runtime contract (the rules the code must obey)

| Rule | Value |
|---|---|
| Runtime | Node.js ≥ 24 (uses built-in `node:sqlite`) |
| Browser baseline | **Chromium 83** (Chrome/Edge 83, Android WebView 83): no optional chaining or nullish coalescing in browser JS, and no `color-mix()`, `:has()`, `aspect-ratio`, `inset` shorthand, `dvh` units or flexbox `gap` in CSS. `tools/test/browser.test.js` fails on those; use margins/extra wrapper hairlines instead. |
| Dependencies | **Three** browser-side components, nothing else: `qrcode-generator` (render stickers), `jsqr` (read them from the camera), `cropperjs` (the optional crop step, §8.8). All three are vendored from `node_modules/` and served as plain `<script>`/`<link>` for a page under `/vendor/`; pinned in `package-lock.json`. No framework, no bundler, no transpile step, no dev-dependency toolchain. |
| Source layout | Flat files in the repo root: `server.js`, `oidc.js`, `code.js`, `store.js`, `i18n.js`, `html.js`; plus `db/migrations/`, `public/`, `tools/`. No bundler, no transpile step. See §13 for build order. |
| DB | Single SQLite file, `DB_PATH`, synchronous access via `DatabaseSync`. |
| Concurrency | Exactly one process. No horizontal scaling, never. |
| HTTP | Plain HTTP, `0.0.0.0:8080`. TLS is terminated by the operator's nginx. |
| Rendering | Server-rendered HTML strings. One `html` tagged-template helper. |
| CSS | One static `public/app.css` (~150 lines), no build step. |
| JS in the browser | One static `public/app.js`, only for: language switcher, `+1`/`−1` qty buttons (fetch), copy-to-clipboard, photo downscaling/cropping and the leave-guard that keeps a staged photo from being lost (§8.8), and the service worker. Pages work without it. |
| i18n | One `i18n.js` object of key→{en,es}. No library. Copy conventions in §9.3 are binding. |
| Migrations | `db/migrations/NNN_name.js` (exports `up(db)`) applied in numeric order under `PRAGMA user_version`; the runner wraps each in BEGIN/COMMIT (§6.2). No migration library. |

Not allowed anywhere: Express/Koa/Fastify, React/Vue, Tailwind/Bootstrap, an ORM,
`better-sqlite3`/`node-sqlite3`, `i18next`, `csurf`, `helmet`, a JSON-Web-Token
library (see §5.3 for the ~40-line replacement).

---

## 4. Roles and authentication

### 4.1 Who is who

| Actor | Can |
|---|---|
| Anonymous (no session) | Open `/r/<code>`. If bound: see the **public** item view (§8.3). If unbound: see a "log in to claim" screen. |
| Member whose role is `admin` | Everything, including creating, editing, starting and closing events (§8.14a). |
| Member whose role is `member` (reader) | Reads everything. Writes return 403 with two exceptions: starting a loan from their own phone (§8.14) and handling an event checklist: scan out, check, return, mark missing, or start a check round (§8.14a). Lending and event handling are not editing. |
| Kanidm user not in the app's group | Cannot log in at all (Kanidm refuses the authorization; the app surfaces `auth.denied`). |
| Group member without `roles` claim | Logs in as `admin` (v1 default, §5.3 step 6), whether or not the token carries a `groups` claim. |
| Member of the app group but not of `OIDC_ADMIN_GROUP` | Logs in as `member`: reads everything, every write returns 403 except the two `user` actions (start a loan, handle an event checklist). Only when `OIDC_ADMIN_GROUP` is set. |

There is no editor role: `admin` edits, `member` reads. The route table encodes
that with two auth values. `member` means **admin only**; `user` means any signed-in
role. The `user` routes are loan start (§8.14) and event handling (§8.14a): actions a
reader performs on their phone, not edits. Promoting a role is a Kanidm config
change, not app code.

### 4.2 Kanidm configuration (confidential web client + public app client)

```bash
kanidm group create inventory_users
kanidm group add-members inventory_users <alice> ...
kanidm person update <alice> --legalname "..." --mail "alice@hacklab.example"

# Confidential client. name = client_id used by the app.
kanidm system oauth2 create cosas "Hacklab Cosas" "https://cosas.<domain>"
kanidm system oauth2 add-redirect-url cosas "https://cosas.<domain>/oidc/callback"
kanidm system oauth2 update-scope-map cosas inventory_users openid profile
# Optional, only if you want a role claim now; not required in v1:
# kanidm system oauth2 update-claim-map cosas role inventory_users admin

# Optional: a real admin/reader split, decided in the app by OIDC_ADMIN_GROUP.
# Use the `groups_name` scope, not `groups`: Kanidm's `groups` scope puts uuids and
# spns ("cosas_admin@idm.example.com") in the claim, `groups_name` puts plain names.
# The app normalises all three shapes, but plain names are what `OIDC_ADMIN_GROUP`
# compares against, so a bare name keeps the config obvious.
kanidm group create cosas_admin
kanidm group add-members cosas_admin <alice>
kanidm system oauth2 update-scope-map cosas inventory_users openid profile groups_name
#   then set OIDC_ADMIN_GROUP=cosas_admin in .env
kanidm system oauth2 show-basic-secret cosas   # → OIDC_CLIENT_SECRET
```

Notes that come from Kanidm's documentation and matter here:

- The **discovery URL is per-client**:
  `https://idm.<domain>/oauth2/openid/cosas/.well-known/openid-configuration`.
  Set `OIDC_DISCOVERY_URL` to that exact URL (the app does not append anything).
- Kanidm requires **PKCE S256** and **ES256** ID tokens. The app implements both.
- Kanidm requires **HTTP Basic** client authentication on the token endpoint
  (`client_secret_basic`). The app sends `Authorization: Basic base64(urlencode(id):urlencode(secret))`.
- The redirect URI is an **exact-match allowlist**. There is exactly one:
  `https://cosas.<domain>/oidc/callback`. No localhost redirects, no alternates.
- Kanidm **will not** enforce HTTPS; it is a browser-side requirement. Production
  must therefore be served over HTTPS by the fronting nginx.

#### Personal app client (public, no secret)

The Android app (`r00thouse`) logs a person in directly and calls the API with the
resulting Kanidm **access token**. It cannot keep a secret, so it uses a separate
**public** client. Do not reuse the confidential `cosas` client: Kanidm scopes
issuer, JWKS and audience per client.

```bash
kanidm system oauth2 create-public r00thouse "Cuenta LaOtraRed" "https://cosas.<domain>"
kanidm system oauth2 add-redirect-url r00thouse "r00thouse://oidc/callback"
kanidm system oauth2 update-scope-map r00thouse inventory_users openid profile cosas_read

# Supplemental admin scope: members of cosas_admin get write even though the app
# only requests openid/profile/cosas_read. Supplemental scopes are added to the
# grant but are not part of the requested-subset check, so readers do not fail.
kanidm system oauth2 update-sup-scope-map r00thouse cosas_admins cosas_admin
```

- The redirect is a custom scheme; there is no loopback server in the app.
  `enable-localhost-redirects` is not used.
- The app sends no client secret. The token endpoint accepts `client_id` in the
  form for public clients.
- Cosas **introspects** the access token at
  `https://idm.<domain>/oauth2/token/introspect` (or
  `OIDC_APP_INTROSPECTION_URL`). It validates `active`, `client_id`, `aud`,
  `iss` (when `OIDC_APP_ISSUER` is set) and `exp`, then maps scopes:
  `cosas_admin` → `role=admin, scope=write`; `cosas_read` → `role=member,
  scope=read`; no match → `401`. There is deliberately no default-admin and no
  kiosk scope on this client.
- Access tokens live 15 minutes; refresh tokens rotate and live 16 hours. Cosas
  caches a successful introspection for at most 60 seconds.
- Kiosks keep using a `cosas_` kiosk token from the setup QR. OIDC login is for
  personal devices only.

### 4.3 OIDC flow (authorization code + PKCE, server-side)

```
GET /login
  state  = random 32 bytes → base32
  verifier = random 32 bytes → base64url (43 chars, RFC 7636 allowed charset)
  challenge = base64url(sha256(verifier))
  store in cookie `oidc_tx` = <base64url(JSON)>.<signature>   (same scheme as §4.4)
      payload = {state, verifier, next: validatedNext(request.next), exp: now+600}
  redirect to discovery.authorization_endpoint   # exact string from Kanidm's doc;
                                                 # do NOT hardcode /ui/oauth2
    ?response_type=code
    &client_id=<OIDC_CLIENT_ID>
    &redirect_uri=<PUBLIC_ORIGIN>/oidc/callback
    &scope=openid%20profile
    &state=<state>
    &code_challenge=<challenge>
    &code_challenge_method=S256

GET /oidc/callback?code=&state=
  verify cookie signature + expiry; verify state === tx.state (both ARE the state)
  if the IdP returned ?error= (user denied, etc.) → clear cookie, 403 auth.denied
  if the cookie is missing/invalid or code is missing → clear cookie, 400 auth.callback_error
  `next` is re-validated (§10.3) immediately before the redirect; never used raw
  POST token_endpoint
    Content-Type: application/x-www-form-urlencoded
    Authorization: Basic <id:secret>
    grant_type=authorization_code&code=&redirect_uri=&code_verifier=<verifier>
  → verify id_token (§5.3), read sub, preferred_username, role
  Set-Cookie: session = sign({sub, name, role, exp: now+8h}); clear `oidc_tx`
  302 → next (validated, §10.3) or `/`

POST /logout  (CSRF-protected)
  Set-Cookie: session=; Max-Age=0; 302 → /
```

No `/login` → `/logout` round trip hits Kanidm: logout is local (cookie deletion).
Kanidm's own session cookie is untouched; that is acceptable for v1.

### 4.4 Session cookie

- Name `session`. Value `<base64url(JSON)>.<base64url(HMAC-SHA256(secret, payload))>`
  where payload = `{sub, name, role, iat, exp}`.
- HMAC key: `SESSION_SECRET` (≥32 bytes). Rotating it logs everyone out.
- `Path=/; HttpOnly; SameSite=Lax`; add `Secure` **only if `PUBLIC_ORIGIN` starts
  with `https://`**. Same attributes on deletion.
- Lifetime 8 hours absolute. No sliding renewal, no refresh tokens stored.
- No session table. Logout = delete the cookie. There is no server-side revocation
  in v1 (documented consequence: a stolen cookie is valid ≤8 h). Expiry has no
  "session expired" screen: an expired cookie fails the same CSRF/auth checks as no
  cookie, so the next POST is 403 `err.csrf` (§5.1) and the next GET renders as an
  anonymous visitor with a login link.

### 4.5 The temporary `oidc_tx` cookie

Same signing scheme as §4.4, 10-minute lifetime, `Path=/; HttpOnly; SameSite=Lax`
(plus `Secure` under the §4.4 rule). It **must** be `Path=/`: it is set by the
browser on `GET /login`, so a narrower path would never be sent back. It is the *only* client-side
OAuth state; no server-side authorization-request table exists.

---

## 5. Security

### 5.1 CSRF

Every state-changing request is a **POST**. Every POST form contains
`<input type="hidden" name="_csrf" value="<csrf>">` where `csrf` is derived from
the session cookie signature:

```
cookie_signature = the ASCII base64url string that is the part of the `session`
                   cookie AFTER the first "." (the HMAC, not the payload)
csrf = base64url( HMAC-SHA256(SESSION_SECRET, "csrf:" + cookie_signature) )[0:22]
```

- Cookie-based sessions are `SameSite=Lax`, which already blocks cross-site POSTs
  from `<form>` submissions in current browsers. The `_csrf` token is defense in
  depth and *is* required (not optional) by this spec.
- Anonymous visitors have no `csrf`. They can only GET.
- **Pipeline order is fixed** (§13 step 4): rate limit → language → parse session →
  **CSRF check before the auth check** → route. So an anonymous or expired-session
  POST always gets **403 `err.csrf`** (never a login redirect), and an invalid
  `_csrf` is rejected before any handler runs.
- `/logout` accepts POST only.

### 5.2 Response headers (set on every response)

```
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Content-Security-Policy: default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; manifest-src 'self'; worker-src 'self'; media-src 'self' blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'
Cache-Control: no-store          (all HTML; on static assets use max-age=3600,
                                  or max-age=31536000, immutable when ?v= matches — §8.11)
```

The extra directives beyond the original allowlist are load-bearing for §8.9/§8.10:
`connect-src 'self' blob:` lets the qty `fetch()` call the app — and lets Cropper.js
read the picked file's own blob to honour EXIF orientation (§8.8) — `media-src 'self'
blob:` allows the camera stream, `img-src … blob:` lets `app.js` load the picked file
into an `<img>` before it downscales it to `photo_data`, and `manifest-src` /
`worker-src` let the PWA manifest and the service worker load. When
`S3_PUBLIC_URL` is set, its **origin** is appended to `img-src` (§8.8), so the
browser may load the direct public photo URLs; the rest of the policy is unchanged.

CSP forbids inline `<script>` and inline `style=` attributes. This is deliberate:
it keeps `public/app.js` and `app.css` honest and keeps templates free of
injection surface. **Exception:** the print page may use a `<style>` block only if
`style-src` is widened to `'unsafe-inline'` — do **not** widen it; put print rules
in `app.css` under `@media print`. **Same rule for scripts:** with no `'unsafe-inline'`
and no imports, page-specific JS lives in `public/app.js` that dispatches on
`document.body.dataset.page` (e.g. `"add"` for the scanner), and the scanner's
decoder is loaded as a plain `<script src="/vendor/jsQR.js" defer>` before it. The
QR *encoder* never runs in the browser: every sticker is server-rendered SVG (§7.5). Never emit an inline `<script>`
from a template.

### 5.3 ID token verification (~40 lines, in `oidc.js`)

1. Split the JWT; decode header and claim part (base64url → JSON). Reject if either fails.
2. Require `header.alg === 'ES256'`. Reject `none`, `HS256`, `RS256` (never negotiate).
3. Fetch `<issuer>/.well-known/jwks.json` (the issuer's own key endpoint from the
   discovery doc; cache 1 hour, single-flight refresh on `kid` miss), select the
   JWK with matching `kid`, require `kty:'EC'`, `crv:'P-256'`.
4. Verify the signature with `crypto.createPublicKey({key: jwk, format:'jwk'})` and
   `crypto.verify('sha256', Buffer.from(sigB64url), key)` (ES256 = JWS raw
   r‖s, which `crypto.verify` accepts).
5. Validate claims: `iss === discovery.issuer`, `aud === OIDC_CLIENT_ID`,
   `exp > now - 60`, optional `nbf`, optional `nonce` if we ever send one (we don't
   in v1 — the `state` cookie covers the callback).
6. `role`, first rule that matches:
   1. a `roles` claim (from a Kanidm claim map) decides both ways — contains `admin`
      → `admin`, otherwise `member`;
   2. else, if `OIDC_ADMIN_GROUP` is set, membership of that group in the `groups`
      claim → `admin`, otherwise `member`;
   3. else `admin` (v1: everyone who got in is an admin).

   `groups` alone is **not** treated as a role list: Kanidm sends the user's real
   groups (`inventory_users`, ...), so looking for the literal string `admin` among
   them silently demoted every real deployment to read-only while the dev mock
   (whose group happened to be called `admin`) kept working.

   Kanidm shapes the claim by scope: `groups_name` → bare names, `groups` → uuids
   *and* spns (`cosas_admin@idm.example.com`), `groups_spn` → spns only. The app
   normalises every entry to a lowercase bare name before comparing (dropping
   uuids), so all three scopes work; `groups_name` is the recommended one because
   then `OIDC_ADMIN_GROUP` is literally the group name.

### 5.4 `/r/<code>` protections

- The **sticker code is a capability but not an authorization**: reading a bound
  item requires nothing more than the code, writing requires a member session.
- Codes are HMAC-signed (§7), so random 404-probing of `/r/*` is cheap to reject:
  compute the HMAC first, and only then look in the DB (no DB hit for forged codes).
- Rate limit, in-memory, per client IP. When `TRUST_PROXY=0` the key is the socket
  address. When `TRUST_PROXY=1` the key is the **last** comma-separated entry of
  `X-Forwarded-For` (the right-most entry is the address our own nginx saw, since
  it appends to any client-supplied list — the left-most entries are
  client-controlled and must never be used), falling back to the socket
  address if the header is absent. The nginx block overwrites XFF outright, which
  is the stronger version of the same rule: send
  `proxy_set_header X-Forwarded-For $remote_addr;` (§10.2 shows the config). Limits: **30 requests / 60 s** for all `/r/*`
  GETs, **10 / 60 s** for `/r/*` POSTs, **30 / 60 s** for `/login` and
  `/oidc/callback`. On exceed: `429` with `Retry-After: 60` and a translated page.
  Implementation: one `Map<ip, {bucket, count, resetAt}>`, swept every 5 min. No
  Redis, no library.
- The public view deliberately hides serial, model, `held_by`, `thanks_to`, notes (§8.3).

### 5.5 Code enumeration (accepted risk)

A live code sits in a ≥ 2⁵⁰ space by construction (`MM`+`SSS`+`NNN`, §7.1), so
guessing one is infeasible. The 20-bit HMAC tag is what makes random 404-probing
cheap to reject (§5.4), not what makes guessing hard. The accepted residual risk is that an **admin's own** sticker photos
leak a code; that grants read of one item's public view, not write.

---

### 5.6 Escaping (mandatory)

- The `html` tagged template **escapes every interpolated value** (`& < > " '`).
- The only way to emit trusted markup is an explicit `raw(trustedString)` call.
  `raw()` may appear in: layout chrome, and `dangerously`-named spots only — grep for
  `raw(` as a review step; every occurrence must be justified in a comment.
- Attributes are always double-quoted. `href` values come only from `url(path)`
  (internal paths) or `PUBLIC_ORIGIN`; user-controlled URLs are never rendered.
- `data-*` attributes used by `public/app.js` are escaped the same way; the JS reads
  them with `dataset` and never uses `innerHTML`.
- Multi-line user text (`notes`) is rendered inside `<p>`/`<pre>` **text** nodes,
  never with `<br>` injection.

### 5.7 Profile and group claims from userinfo

Kanidm clients differ in where the profile claims arrive: some deployments put
`groups` in the id_token, others only in the userinfo response. After the id_token
verifies, `exchange()` does `GET <userinfo_endpoint>` with the access token and merges
the result: **id_token wins for the protocol fields** (`iss`, `aud`, `sub`, `exp`,
`iat`, `nbf`, `nonce`, `azp`), userinfo fills in `groups`, `name`,
`preferred_username`, `email`, `roles`. A missing endpoint, an expired token or a 5xx
logs `oidc.userinfo_failed` and continues with the id_token claims alone, so a broken
userinfo can never block a login.

Every successful login writes one diagnostic line, at `info`, so a role surprise is
visible without a debugger:

```json
{"level":"info","msg":"auth.login","sub":"…","name":"alice","userinfo":true,
 "claims":["aud","exp","groups","iss","name","sub"],"roles":null,
 "groups":["cosas_admin@idm.example.com"],"group_names":["cosas_admin"],
 "admin_group":"cosas_admin","role":"admin"}
```

`requested_scopes` and `granted_scopes` come from `OIDC_SCOPES` and from the token's
own `scopes` claim; when `OIDC_ADMIN_GROUP` is set but no groups arrived, the line also
carries a `hint`.

Read it as: `groups` is what the IdP actually sent, `group_names` is that after
normalisation (uuid dropped, `@domain` stripped, lowercased), `admin_group` is
`OIDC_ADMIN_GROUP` as configured, `role` is the decision. If `groups` is `null` or
`[]`, the scope map is wrong; if `admin_group` is `null`, the variable is unset; if
`group_names` does not contain it, compare the exact spelling.

## 6. Data model

### 6.1 Why there is no `codes` table

Per the design decision, codes are **generated freely** and the system only learns
a code when a sticker is applied, so there is no "unused code pool" and no `codes`
table. `item_codes` holds claimed codes (the current binding) and `forgotten_codes`
holds revoked ones, so a dead sticker can still explain itself (§6.3).

### 6.2 `db/migrations/001_init.js` (schema below)

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE items (
  id            INTEGER PRIMARY KEY,
  code          TEXT    NOT NULL UNIQUE,          -- canonical 16-char code, §7
  code_seq      INTEGER NOT NULL,                 -- the SSSSSS field, informational (§7.1)
  name          TEXT    NOT NULL DEFAULT '',      -- short human name, e.g. "Monitor LG 24"
  category      TEXT    NOT NULL DEFAULT '',      -- free text w/ autocomplete, §8.5
  model         TEXT    NOT NULL DEFAULT '',
  serial        TEXT    NOT NULL DEFAULT '',
  location      TEXT    NOT NULL DEFAULT '',      -- free text w/ autocomplete
  status        TEXT    NOT NULL DEFAULT 'available'
                        CHECK (status IN ('available','in_use','broken','missing')),
  held_by       TEXT    NOT NULL DEFAULT '',      -- free text (who has it), '' = nobody
  qty_mode      TEXT    NOT NULL DEFAULT 'count'
                        CHECK (qty_mode IN ('count','bin')),  -- see §8.3 qty rules
  qty           INTEGER NOT NULL DEFAULT 1 CHECK (qty >= 0 AND qty <= 100000),
  notes         TEXT    NOT NULL DEFAULT '',      -- may contain newlines
  thanks_to     TEXT    NOT NULL DEFAULT '',      -- free text: who provided/why we have it
  for_sale      INTEGER NOT NULL DEFAULT 0 CHECK (for_sale IN (0,1)),  -- on offer
  deleted_at    TEXT,                             -- ISO-8601 UTC or NULL
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);
CREATE INDEX idx_items_live      ON items (deleted_at);

-- one row per photo (§8.8): the object name lives here, never in `items`
CREATE TABLE item_photos (
  id         INTEGER PRIMARY KEY,
  item_id    INTEGER NOT NULL REFERENCES items(id),
  name       TEXT    NOT NULL UNIQUE,             -- file name / S3 key suffix
  position   INTEGER NOT NULL DEFAULT 0,          -- 1-based display order (§8.8)
  created_at TEXT    NOT NULL
);
CREATE INDEX item_photos_item ON item_photos (item_id, id);
CREATE INDEX item_photos_position ON item_photos (item_id, position, id);
CREATE INDEX idx_items_category  ON items (category);
CREATE INDEX idx_items_status    ON items (status);
CREATE INDEX idx_items_location  ON items (location);

CREATE TABLE item_codes (             -- claimed codes = the audit trail of bindings
  code       TEXT    PRIMARY KEY,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at TEXT    NOT NULL
);
CREATE INDEX idx_item_codes_item ON item_codes (item_id);

CREATE TABLE items_audit (            -- one row per change; the UI is §8.16
  id         INTEGER PRIMARY KEY,
  code       TEXT    NOT NULL,        -- code at the time of the event (may be gone)
  action     TEXT    NOT NULL,        -- 'register' | 'update' | 'bulk_update' | 'status' |
                                      -- 'qty' | 'photo_add' | 'photo_replace' | 'photo_remove' |
                                      -- 'delete' | 'restore' | 'rebind' | 'lease' | 'lease_return' |
                                      -- 'event_out' | 'event_return' | 'event_missing' |
                                      -- 'event_found' | 'event_lost'
  actor      TEXT    NOT NULL,        -- session.sub, or 'token:<id>' for the API
  before     TEXT,                    -- JSON snapshot, NULL when there was no old row
  after      TEXT,                    -- JSON snapshot, NULL for delete (soft)
  at         TEXT    NOT NULL
);

CREATE TABLE forgotten_codes (        -- freed sticker codes must not be reusable
  code       TEXT    PRIMARY KEY,
  reason     TEXT    NOT NULL,        -- always 'rebind'; deleting never forgets a code
  at         TEXT    NOT NULL
);
```

`002_code_history.js` adds one table, `code_history (code PRIMARY KEY, item_id, reason, at)`:
the code at the time of a rebind and the item it came from. It exists because
`items.code` is `UNIQUE` and item rows are never deleted (§6.3 r4): the retired
owner's row may keep a retired code string, so "which item did this sticker once belong to" is
history, not a column on `items`.

`006_api_tokens.js` adds the token table of §8.13, nothing else:

```sql
CREATE TABLE api_tokens (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  prefix     TEXT    NOT NULL UNIQUE,   -- first 13 chars of the token: the lookup key
  hash       TEXT    NOT NULL,          -- sha256 hex of the whole token
  scope      TEXT    NOT NULL DEFAULT 'read' CHECK (scope IN ('read','write')),
  created_by TEXT    NOT NULL,          -- session.sub of the admin who made it
  created_at TEXT    NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
```

The plaintext is never stored, so there is nothing to decrypt and a stolen database
yields no working credential (§8.13).

`007_leases.js` adds the lending column and the loan table (§8.14). A loan is a row
so the history outlives edits, and `items.qty` keeps meaning "units on the shelf":

```sql
ALTER TABLE items ADD COLUMN leaseable INTEGER NOT NULL DEFAULT 0
  CHECK (leaseable IN (0,1));

CREATE TABLE leases (
  id           INTEGER PRIMARY KEY,
  item_id      INTEGER NOT NULL REFERENCES items(id),
  code         TEXT    NOT NULL,           -- the sticker at the time of the loan
  qty          INTEGER NOT NULL DEFAULT 1 CHECK (qty > 0),
  borrower     TEXT    NOT NULL,           -- what the borrower typed, or the session name
  actor        TEXT    NOT NULL,           -- who recorded it: session.sub or token:<id>
  channel      TEXT    NOT NULL CHECK (channel IN ('web','kiosk','api')),
  token_id     INTEGER REFERENCES api_tokens(id),  -- the tablet token, when there is one
  started_at   TEXT    NOT NULL,
  due_at       TEXT    NOT NULL,
  returned_at  TEXT,
  returned_by  TEXT,
  return_channel TEXT CHECK (return_channel IN ('web','kiosk','api')),
  notes        TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX idx_leases_open ON leases(item_id) WHERE returned_at IS NULL;
CREATE INDEX idx_leases_started ON leases(started_at DESC, id DESC);
```

`leaseable` is part of `store.EDITABLE`, so it travels through the register form,
the edit form, `bulkUpdate`'s sibling fields and the API like any other column.
`008_kiosk_scope.js` rebuilds `api_tokens` only to widen its `scope` CHECK to
`('read','write','kiosk')`; SQLite cannot alter a constraint in place.

`009_members.js` adds the people who log in (§8.15) and links a loan to them:

```sql
CREATE TABLE members (
  id            INTEGER PRIMARY KEY,
  sub           TEXT NOT NULL UNIQUE,      -- the OIDC subject; never sent over the API
  username      TEXT NOT NULL DEFAULT '',  -- preferred_username, may be empty
  display_name  TEXT NOT NULL,             -- what the tablet shows and the loan records
  last_login_at TEXT NOT NULL,             -- refreshed on every login
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_members_name ON members(display_name COLLATE NOCASE);

ALTER TABLE leases ADD COLUMN member_id INTEGER REFERENCES members(id);
CREATE INDEX idx_leases_member ON leases(member_id);
```

`member_id` is nullable on purpose: a loan typed by hand on the web, an old row, or
the phone flow has no member, and adding the column must not invalidate them. The
borrower text stays denormalised on the row, so a renamed member does not rewrite
history; the id says *who* it was.

`011_events.js` adds the event and its item holds (§8.14a). An event is not a loan:
it has no borrower and no due time, and it snapshots where each item came from so
the return can put it back. `items.qty` still means "units on the shelf"; taking an
item out of the lab for an event decrements it exactly like a loan.

```sql
CREATE TABLE events (
  id               INTEGER PRIMARY KEY,
  name             TEXT    NOT NULL,
  place            TEXT    NOT NULL DEFAULT '',
  starts_at        TEXT    NOT NULL,        -- ISO-8601 UTC; informational, §8.14a
  ends_at          TEXT    NOT NULL,
  notes            TEXT    NOT NULL DEFAULT '',
  state            TEXT    NOT NULL DEFAULT 'planned'
                   CHECK (state IN ('planned','active','closed','cancelled')),
  check_started_at TEXT,                    -- the current checklist round, NULL = none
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
  code              TEXT    NOT NULL,       -- the sticker at the time it was added
  name              TEXT    NOT NULL,       -- the item name at that time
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
-- one open hold per item, across every event: reservation is exclusive (§8.14a)
CREATE UNIQUE INDEX idx_event_items_open
  ON event_items(item_id) WHERE state IN ('reserved','out');
```

The snapshots (`code`, `name`, `original_*`) are historical, like `leases.borrower`:
renaming the item or moving it does not rewrite an event that already happened.
`lost` is deliberately absent from the open-hold index: a written-off item must not
block the event from closing. It is terminal for that event, but the item row still
exists for a later manual recovery.

`003_photo.js` added a single `items.photo` column (§8.8); `004_item_photos.js`
replaces it with the `item_photos` table — it creates the table, copies every existing
file name into it, and drops the column, so an upgraded database keeps its images and
the order of the copied rows is the row id. `010_photo_position.js` adds the
`position` column, backfills every item's existing rows from 1 in their old id order,
and adds the `(item_id, position, id)` index, so an upgraded database opens with the
same photo order and supports reordering (§8.8). The bytes are never in the DB — only
object names are, and the same rows work for the disk and S3 backends.

`db/migrations/002_*.js` and up as needed. `db/migrations/index.js` imports each
module and exports `[{ version: 1, up }, …]` sorted by version (no directory
scanning, no file naming rules). The runner (pseudocode):

```js
const v = db.prepare('PRAGMA user_version').get().user_version;
for (const { version, up } of migrations) {   // from db/migrations/index.js
  if (version <= v) continue;
  db.exec('BEGIN');
  try { up(db); db.exec(`PRAGMA user_version = ${version}`); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }  // boot exits 1, container stays down
}
```

Migrations are **JS modules** (`db/migrations/001_init.js` exporting `up(db)`), not
`.sql` files: no SQL statement splitting, and the SQL inside `up()` is the same text
shown in §6.2 (written as `db.exec(\`...\`)`). `node:sqlite` (Node ≥ 22, in Node 24
no experimental flag needed) is the only DB API used: `new DatabaseSync(DB_PATH)`,
prepared statements via `db.prepare(...).run/get/all`. `PRAGMA journal_mode=WAL`,
`PRAGMA foreign_keys=ON` and `PRAGMA busy_timeout=5000` are set at boot.

### 6.3 Invariants (enforced in `store.js`)

1. `item_codes.code` **and** `forgotten_codes.code` are both unique; a code that is
   in `forgotten_codes` can never be claimed again (checked before every claim).
2. `items.code` equals the code claimed to it. **Rebind** an item in one
   `BEGIN`/`COMMIT` via `db.exec`: insert the new code into `item_codes`, move the old
   code to `forgotten_codes` (`reason='rebind'`), **delete** the old `item_codes` row,
   set `items.code = new`, and write `(old code, item id, 'rebind')` into
   `code_history`. History lives in `items_audit` too. The new code passes the
   rule-3 check first (a retired code is **never** accepted as a new code).
   Because the old code is forgotten, a re-scan of the retired sticker is **410
   `scan.revoked`**. A retired code that shows up again on a brand-new sticker
   (`freshCode` may pick any code, `start` is only a counter default, §7.5) is
   explained as `scan.reused`: printing does not consult the database. Claiming a
   *retired* code for a new item is refused (409 `err.code_taken`): the retired
   owner's row still holds it, and older items must remain explainable.
3. A *register* on a code that is already claimed → **409** `err.code_taken` page with
   a `[Revoke and print new sticker]` link (never a silently re-rendered form).
4. Delete = **soft delete only** (`deleted_at` set); the row and its code stay,
   and the code is NEVER moved to `forgotten_codes`. The **claim** (`item_codes`
   row) is dropped, so the code is free for registration again: a fresh item
   registered with that code takes over the old sticker (and shows `scan.reused`).
   Until that happens the deleted item's page is **410 "deleted"** (§8.6), which is
   the recovery path: a member can *restore* it there, and `restore` re-claims the
   code. `restore` on a code that a live item has claimed, or that is a retired
   sticker, since → **409** `err.code_taken` (nothing is overwritten). No archive
   UI. `store.js` keeps this in one BEGIN/COMMIT.
5. **A soft-deleted item accepts exactly one write: `restore`** (by item id, on
   its 410 page). Every other POST that resolves to a deleted item returns 410 and
   changes nothing (`rebind` looks the item up by id and refuses deleted items too).
6. `item_codes` and `forgotten_codes` are disjoint (a retired code is both removed
   from the claims and added to `forgotten_codes`). A code in `forgotten_codes` can
   never be claimed *again* (§6.3 r2: the retired sticker keeps explaining itself).
   The one predicate the code paths share:
   - `hasLiveClaim(code)` = an `item_codes` row joined to a non-deleted item.
   - `register` refuses when `hasLiveClaim(code)`; a retired code whose owner's row
     still holds it (rows are never deleted) is refused as well: 409 `err.code_taken`.
   - `rebind` refuses a new code when `hasLiveClaim(newCode)` or when the code is in
     `forgotten_codes`.
7. **Event lifecycle is manual and one-way.** `planned → active → closed`;
   `planned|active → cancelled`. Dates are informational: nothing starts or closes
   an event by clock. Only `active` accepts out/check/return/missing/lost. An event
   can be closed or cancelled only when it has no `out` row; close/cancel moves every
   remaining `reserved` row to `released`. `lost` does not block close.
8. **An event hold is exclusive for the whole item.** `event_items` has at most one
   row in `reserved` or `out` per `item_id` across all events (partial unique index,
   §6.2). While such a row exists, `startLease`, `softDelete` and `rebind` refuse the
   item, even when the hold qty is less than `items.qty`. Adding an item refuses a
   deleted item, an open lease, an existing open hold, `status != 'available'`, or
   `qty` outside 1…`items.qty`. Removing is allowed only while `reserved`.
9. **Out moves units; return puts them back.** Out requires `active` + `reserved`
   and an item still `status='available'` (otherwise `409 item_not_available`),
   takes the full reserved qty, decrements `items.qty` (if the shelf no longer has
   that qty it is `409 no_qty`), sets `status='in_use'` and
   `held_by = events.name`, and writes `event_out`. Return requires `active` + `out`,
   adds the qty back (clamped to 100000), restores `location = original_location`
   unconditionally, restores `status = original_status` only while the item is still
   `in_use`, restores `held_by = original_held_by` only while it still equals the
   event name, clears the missing flag, and writes `event_return`. Repeated out or
   return for the same row is a successful no-op, not a second movement.
10. **Lost is a write-off, not a return.** Lost requires `active` + `out`, sets the
    row to `lost`, sets the item to `status='missing'`, clears `held_by` when it is
    still the event name, leaves the qty decremented, and writes `event_lost`. It is
    terminal for that event. If the item reappears, an admin edits the item normally
    (status and qty); it can join a later event.
11. **Event metadata freezes at start.** Name, place, dates and notes are editable
    only while `planned`. Add/remove and the checklist stay available while `active`;
    close and cancel are terminal.

### 6.4 Timestamps

All timestamps are stored as `new Date().toISOString()` (UTC, ISO-8601, second
precision). Rendering is server-side, so there is no browser locale: use
`new Intl.DateTimeFormat(activeLang, { timeZone: "America/La_Paz" })` (the §9.1
language, `en` or `es`). La Paz is UTC−4 with no daylight saving. Web
`datetime-local` values are interpreted as La Paz wall time; API timestamps are ISO
8601 and are stored as UTC. Nothing is stored local.

---

## 7. Sticker code format

### 7.1 Layout

Canonical code, exactly **16 characters**, alphabet = Crockford base32
(`0-9 A-H J K M N P Q R S T V W X Y Z`, i.e. no `I`, `L`, `O`, `U`) so it is
case-insensitive and human-typeable.

```
MM RRRRRR RRRR HHHH      16 chars, Crockford base32
```

| Field | Chars | Bits | Meaning |
|---|---|---|---|
| `MM` | 2 | 10 | month index `(year-2020)*12 + (month-1)`, big-endian base32 (≈85 years) |
| `RRRRRR` | 6 | 30 | random bits, drawn per code (`crypto.randomInt(0, 2**30)`) |
| `RRRR` | 4 | 20 | random bits, drawn per code (`crypto.randomInt(0, 2**20)`) |
| `HHHH` | 4 | 20 | HMAC-SHA256 truncation, below |

- **Nothing is sequential.** The 50 random bits of `RRRRRR`+`RRRR` are drawn fresh
  for every code, on a sheet and for a new item alike. Two stickers printed in the
  same second have unrelated codes, so a sheet leaks neither its size nor its order,
  and there is no counter to keep in sync (§7.4).

- **Written canonical form on stickers:** `MMMM-MMMM-MMMM-MMMM` as printed text
  (dashes are cosmetic only, never part of the stored value), e.g.
  `2JHD-TGKQ-3N13-FQC3` (the characters are random; only the shape is fixed).
- **URL form:** `/r/<16 chars, no dashes>, accepted case-insensitively`.
- **Type-ahead tolerance:** `I`,`L`→`1`; `O`→`0`; `U`→`V`; strips dashes, spaces
  and lowercase. A code that normalizes to a different string but whose original
  HMAC matched is rejected (normalize *before* HMAC check).
- Effective entropy: forging a code for a **specific** sticker (e.g. to read the
  serial of the monitor you already suspect) costs ~2²⁰ online attempts, which the
  §5.4 rate limit turns into ~24 days per IP — and §5.4 rate-limits `/r/*` for
  exactly that reason. Forging *any* live item needs it to land in the set of
  codes that someone has actually printed: ~10⁴ stickers per decade out of a 2⁵⁰
  random space, i.e. ~2⁻³⁶. The HMAC is what makes `/r/*` reject 99.9999% of
  guesses without a DB lookup; it is not secret material.
- **Collision check on claim:** if `item_codes`/`forgotten_codes` already holds the
  code, refuse (should essentially never happen; time-based MM makes cross-month
  collisions possible in principle, so it is a real check).

### 7.2 Crockford base32 helpers

```
ALPHABET   = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"     # index = value, 0..31
decode(c)  = ALPHABET.indexOf(c) after normalization (I,L->1; O->0; uppercase)
encode(n, w) -> w chars, MSB first, value = floor(n / 32**(w-1-i)) % 32

# verification of a 20-bit tag field (used by /r/* and by code.js tests):
# base32 carries 32 values per char and 20 is not a multiple of 5, so 4 chars
# CANNOT encode 20 bits directly. Decode the 4 tag chars to a 20-bit value:
tagValue = ((((d0*32 + d1)*32 + d2)*32 + d3) % 2**20)
# and compare it with the same expression over the recomputed MAC's 4 chars
# (the MAC side is reduced with the identical final modulo, so both sides agree:
# encode() sees tagValue exactly, so its 4 chars decode back to tagValue).
# Constant-time compare: crypto.timingSafeEqual over the two values as 4-byte
# big-endian buffers.
```

Never compare tag *strings* (string compare is not constant-time and hides the
modulo mistake). One helper, used everywhere:

```js
fieldValue(chars, bits)  // base32-chars -> integer, then % 2**bits
                         // MM: (2,10)  SSSSSS: (6,30)  NNNN: (4,20)  HHHH: (4,20)
```

(For `decode` the *inverse* is `encode(n, w)`; a decoded value must first be
reduced with `% 2**10` / `% 2**30` before comparing with a known `(mm, seq)`.)

All fields are big-endian base32 of fixed width. `SSSSSS` = 6 chars = 30 bits,
max 1,073,741,823 codes per month; `MM` wraps at value 1023 (>85 years).

### 7.3 HMAC tag

```
key   = HMAC-SHA256(CODE_SECRET, "hacklab-cosas/code/v1")       # 32 bytes
msg   = ASCII("v1" + MM + SSSSSS + NNNN)                        # 12 chars
mac   = HMAC-SHA256(key, msg)                                   # 32 bytes
tag   = base32( (mac[0] << 12) | (mac[1] << 4) | (mac[2] >> 4) )  # top 20 bits
```

Concretely: build a 20-bit integer from the first three MAC bytes as shown, then
encode it as exactly 4 Crockford base32 chars, most-significant first.
Verification recomputes the tag and compares with `crypto.timingSafeEqual` over
the 20-bit value (compare bytes of the decoded integer, not strings, to avoid
unicode/length timing).

### 7.4 Generation

Two entry points, both using the same `code.js` module and the same `CODE_SECRET`:

1. **In-app**: `GET /codes` (member) → form "How many? [100] [Generate]" →
   `GET /codes?n=100` → the print page. Nothing is written to the DB.
2. **Offline CLI**: `node tools/gen-codes.js 100 [--url ORIGIN]`.
   Same output, for printing without touching the app.

**Randomness, not a counter.** Every code is `randomCode(secret, monthIndex)` =
`build(secret, month, randomInt(0, 2**30), randomInt(0, 2**20))`, i.e. 50 random
bits. There is no sequence number, no `codes.counter` file and nothing to keep in
sync between the app and the CLI. A sheet cannot be regenerated — and does not need
to be: codes that were printed but never scanned point at nothing, so nothing is
lost by simply printing another sheet.

Collisions are birthday-bounded: 100k codes over 2⁵⁰ bits collide with probability
≈ 4·10⁻⁶. `sheetCodes()` additionally de-duplicates within a single sheet (a repeat
would cost one extra draw, not a broken sticker).

### 7.5 QR content

`<PUBLIC_ORIGIN>/r/<code>` — e.g. `https://cosas.hacklab.example/r/2jhd-tgkq3n13fqc3`
  (lowercase, no dashes — the QR payload, §7.1). Codes are random, so the example is
  only a shape. `2H000000NF6H9SSF` is the `build(secret, 2026-10, seq 0, nonce 0xABCD1)`
  vector used by `tools/test/code.test.js`; it is an encoding check, not a sheet.

- Encoding uses the **`qrcode-generator`** npm package (MIT, no transitive deps),
  wrapped in `qrcode.js`: `qrMatrix(text, "M") -> { size, modules: boolean[][] }` and
  `matrixToSvg(matrix, opts)` which serialises one `<path>` of squares plus a white
  background; `opts` is `{px, quiet, dark, light, title, cls, bodyOnly, unit}` where
  `unit` multiplies every coordinate (the print sheet passes `24 / size` so the path
  is already in **millimetres** and needs no nested `<svg>` or transform — a scaled
  `<g>` was a real bug once: the QRs came out 10× too large). Nothing is encoded in
  the browser — every QR on screen and on paper is an inline server-rendered `<svg>`.
  - Error correction level **M**; quiet zone 4 modules; no logo, no colors.
  - Sticker = **50 × 25 mm**: QR 20 × 20 mm on the left; on the right the code as
    **two lines of 9 characters** (`MMMM-MMMM-` / `MMMM-MMMM`) at 6.5 pt monospace,
    with the bare `PUBLIC_ORIGIN` host below it at 5 pt. **44 stickers per A4 sheet
    (4 × 11)**, i.e. 275 mm of the 287 mm printable height. The printed grid is
    4 × **49.9 mm** = 199.6 mm, a hair under the 200 mm printable width, so no browser
    rounds the right-hand column off the page. The 19-character single line does
    **not** fit; never put it on one line. (Denser than a 60 × 30 mm / 21-up sheet:
    printing 100 stickers takes 3 pages instead of 5.)
- **The QR payload is the lowercase URL** `PUBLIC_ORIGIN/r/<code.lowercase()>` — no dashes,
  no trailing slash (URL form, §7.1). Encoders must not wrap or pad it.
- The **sticker HTML** is generated server-side on `/codes`; each sticker is an inline
  `<svg class="qr">` from `matrixToSvg(qrMatrix(url))`. No canvas, no JS: the sheet
  prints correctly even with scripting disabled. CSS handles pagination:
  `@media print { .sheet { display:grid; grid-template-columns: repeat(3, 1fr); } }`
  and `@page { margin: 5mm }`. No PDF library.
- `/codes/svg` renders the same sheet server-side as one standalone SVG through the
  same `matrixToSvg`/`sheetSvg` code, so the HTML stickers and the download can never
  disagree. There is no HTML fallback: `/codes/svg` is always `image/svg+xml`
  (acceptance item 6 checks it).
- **A sheet is generated once and then frozen on paper.** `sheetCodes(secret, origin, n, month)`
  draws `n` codes with `randomCode()` (§7.4), rejects duplicates inside the sheet, and
  returns `[{code, url, text}]`. Generating again gives different codes — deliberate:
  a printed sheet is the only copy that matters, and nothing in the flow needs to
  reproduce one (§7.4). The in-app generator, `/codes/svg` and the CLI all call this
  one function, so they can only agree on *shape*, never drift.

---

## 8. Pages and routes

Every route is listed with its method, auth requirement, and behavior. `302` means
a redirect. All HTML responses are `text/html; charset=utf-8`.

| # | Route | Auth | Behavior |
|---|---|---|---|
| 1 | `GET /` | anon | Item list: search + filters + 50/page. Anon sees only `for_sale = 1` rows and gets a "you are not logged in" notice with a login button; members and admins see the whole inventory. Anon rows show only the §8.3 public subset (name, category, status, location) and no actions; anon `q` searches name, category and location only. |
| 2 | `GET /login` | anon | Start OIDC (§4.3). Optional `?next=` (allowlisted to `/` and `/r/*`, §10.3). |
| 3 | `GET /oidc/callback` | anon | Finish OIDC, set session, redirect. |
| 4 | `POST /logout` | member | Clear session, 302 `/`. |
| 5 | `GET /lang/:lang` | anon | `en` or `es` → set `lang` cookie (1 year), 302 back to `Referer`-derived same-origin path or `/`. |
| 6 | `GET /r/:code` | anon→member | Scan landing; **one path, two modes** (§8.3). |
| 7 | `POST /r/:code/register` | member | Create an item bound to this code from the "new item" form. Any code already claimed/deleted/forgotten → 409/410 per §6.3; never overwrites. |
| 8 | `POST /r/:code/edit` | member | Update any editable field of the bound item. |
| 9 | `POST /r/:code/status` | member | Set `status` (action sheet buttons). |
| 10 | `POST /r/:code/qty` | member | Set absolute qty or `delta=±1`. With JS the ±1 buttons fetch this route and get `{qty}` (JSON) back; without JS they are plain form posts (§8.3). |
| 11 | `POST /r/:code/rebind` | member | Give the bound item a *new* code (reprint); `302 → /r/<new>`, which renders the new-sticker panel (QR + text + `[Download SVG]`). |
| 12 | `POST /r/:code/delete` | member | Soft delete (confirm on the page, no `confirm()`). |
| 13 | `POST /r/:code/restore` | member | Restore a soft-deleted item (via the 410 page). |
| 14 | `POST /items/new` | member | Generate one fresh random code and `302 → /r/<new>`, which renders the **register form** for it. Creates no row. |
| 14a | `POST /bulk` | member | Bulk edit (§8.4a): repeated `id` picks plus optional `status`, `category`, `location`, `held_by`, `thanks_to`, `for_sale`. Empty/absent inputs stay unchanged. No pick → `302 /?bulk=none`; no field → `302 /?bulk=fields`; success → `302 /?bulk=<count>`. |
| 15 | `GET /codes` | member | No `n` → the count form. With `n` → the print sheet (§8.7). `n` outside 1–500 → **422** `err.range`. |
| 16 | `GET /codes/svg?n=` | member | `image/svg+xml` download of the same sheet (print/archive). |
| 17 | `GET /export.csv` | member | All non-deleted items + `code, name, category, model, serial, location, status, held_by, thanks_to, for_sale, qty, notes, created_at, updated_at`. `text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="cosas-YYYY-MM-DD.csv"`. Values RFC 4180 quoted; UTF-8 BOM **not** emitted. |
| 18 | `GET /healthz` | anon | `200 text/plain "ok"` after `SELECT 1`. No DB detail, no version. |
| 19 | `GET /static/*` | anon | `public/` files, `max-age=3600`, correct `Content-Type`, path-traversal rejected. |
| 20 | `GET /add` | member | Phone add page (§8.9): the camera QR scanner plus a typed-code fallback. `?code=` is normalized and validated → `302 /r/<code>`; anything invalid → `422 scan.not_found` rendered on the same page. |
| 21 | `POST /r/:code/photo` | member | Attach the photos of one pick (§8.8): one or more `photo` file parts and/or repeated `photo_data` fields (downscaled data URLs). Every photo in the body is saved, up to the item's remaining slots. 413 `err.photo_too_big`, 422 `err.bad_photo`, 422 `err.photo_limit` when the body would take the item past 8 — then **nothing** of it is saved — 302 back to the item with `?flash=photo`. |
| 22 | `POST /r/:code/photo/:photo/delete` | member | Delete one photo and its file (§8.8). 404 for a photo id that is not this item's. 302 with `?flash=photo_removed`. |
| 22a | `POST /r/:code/photo/:photo/replace` | member | Replace the file behind one existing photo row, keeping its id and position (§8.8 recovery). Takes exactly one `photo` file part or `photo_data` field: 404 for a photo id that is not this item's, 422 `err.bad_photo` for no/invalid image, 422 `err.photo_replace_one` when more than one is sent. 302 with `?flash=photo_replaced`. |
| 22b | `GET /photo/:code/:photo` | member | The bytes of one photo with its real `Content-Type`, `cache-control: private, max-age=300`. 404 when that photo does not exist. |
| 22c | `POST /r/:code/photo/:photo/move` | member | Reorder one photo (§8.8): `dir=left` swaps it with the previous photo, `dir=right` with the next, `dir=main` puts it first (the list's main photo). A move beyond either edge is a 302 no-op, not an error; a foreign photo id is 404, an unknown `dir` is 422 `err.bad_move`. Successful moves audit `photo_move` with 1-based old → new position and 302 with `?flash=photo_moved`. |
| 23 | `GET /manifest.webmanifest` | anon | The PWA manifest (§8.10), `application/manifest+json`, `cache-control: no-cache`. |
| 24 | `GET /sw.js` | anon | The service worker (§8.10) at the origin root so its scope is `/`, `text/javascript; charset=utf-8`, `cache-control: no-cache`. |
| 25 | `POST /r/:code/lease` | **user** | Start a loan (§8.14). `borrower` (defaults to the session name), `hours` from a preset radio or `hours_custom`, `qty`. 302 `?flash=leased` or `?lease_err=<reason>`. One of the `user` routes where a non-admin role may write: lending is not editing. |
| 26 | `POST /lease/:id/return` | member | Close a loan (§8.14): sets `returned_at`/`returned_by`/`return_channel`, puts the units back. 302 back with `?flash=returned` or `?lease_err=<reason>`. Near-admin-only: the tablet uses the API with a `kiosk` token. |
| 27 | `GET /leases` | member | The loan book (§8.14): `state` ∈ open (default) / overdue / closed / all, `q` over borrower, sticker and item name, 50 per page. Filter tabs, a return button per open row, and an overdue count in the header link. |
| 28 | `GET /audit` | member | The audit log (§8.16): every `items_audit` row, newest first, 50 per page. `q` over sticker, current item name, actor and the JSON snapshots; `action` filters to one action. Each row shows when, the item (current name and code, linked), the item's **state now** (status badge, qty, location, or `deleted`), the action, the actor's display name and the old → new field values. |
| 29 | `GET /events` | user | Event list (§8.14a): `state` ∈ `planned` / `active` / `closed` / `cancelled` / `all` (default), `q` over name and place, 50 per page. Newest `starts_at` first. Shows name, when, place, state, item count and missing count. |
| 30 | `GET /events/new` | member | New-event form: name, place, `datetime-local` start and end, notes. |
| 31 | `POST /events` | member | Create a `planned` event. Validates name, date range, lengths. 302 `/events/<id>?flash=created`. |
| 32 | `GET /events/:id` | user | Event detail (§8.14a): metadata, counts, item table, checklist links, and the admin actions valid for its state. |
| 33 | `GET /events/:id/edit` | member | Edit form. Anything but `planned` → 409 `event.err.not_planned`; no silent re-render. |
| 34 | `POST /events/:id/edit` | member | Update name, place, dates and notes while `planned`; 302 detail with `?flash=updated`. |
| 35 | `POST /events/:id/start` | member | `planned → active`, stamps `started_at/by`, freezes metadata. 302 detail with `?flash=started`; wrong state → 409 `event.err.not_planned`. |
| 36 | `POST /events/:id/close` | member | `active → closed` when no item is `out`; every remaining `reserved` row becomes `released`. 302 with `?flash=closed`; any `out` → 409 `event.err.event_has_out_items`; not `active` → 409 `event.err.not_active`. |
| 37 | `POST /events/:id/cancel` | member | `planned|active → cancelled` when no item is `out`; releases `reserved` rows. 302 with `?flash=cancelled`; any `out` → 409 `event.err.event_has_out_items`; closed/cancelled → 409 `event.err.not_open`. |
| 38 | `POST /events/:id/check/start` | user | Start a checklist round: set `check_started_at = now` on an `active` event. 302 back with `?flash=check_started`; otherwise 409 `event.err.not_active`. |
| 39 | `POST /events/:id/items` | member | Add an item by `code` and `qty` (§8.14a). Snapshots location/status/held_by, state `reserved`. 302 detail with `?flash=item_added`; bad code 404, busy item 409, bad qty 422, closed/cancelled → 409 `event.err.not_open`. |
| 40 | `POST /events/:id/items/:code/remove` | member | Remove a `reserved` row. 302 with `?flash=item_removed`; any other state → 409 `event.err.not_reserved`; closed/cancelled → 409 `event.err.not_open`. |
| 41 | `POST /events/:id/items/:code/missing` | user | Toggle the missing flag on an `out` row (body `missing=1|0`), writing `event_missing` / `event_found`. 302 back, or `{missing,counts}` when `Accept: application/json`; not `active` → 409 `event.err.not_active`; not `out` → 409 `event.err.not_out`. |
| 42 | `GET /events/:id/scan` | user | Checklist page (§8.14a) for `mode=out|check|return`, active events only. Camera scanner plus typed-code fallback. Inactive event → 409 `event.err.not_active`; bad mode → 422 `event.err.scan_mode`. |
| 43 | `POST /events/:id/scan` | user | Handle one scanned/typed code in the selected mode. HTML form posts 302 back with `?flash=out|returned|checked|already`; `Accept: application/json` answers `{ok, code, state, already, counts, item}`. Repeated out/return is `200 already:true`; not `active` → 409 `event.err.not_active`. |
| 44 | `POST /events/:id/items/:code/lost` | member | Write off one `out` row as `lost` (§8.14a), setting the item to `missing`. 302 with `?flash=lost`; not `active` → 409 `event.err.not_active`; not `out` → 409 `event.err.not_out`. |

There is **no** `/i/<code>` (decision Q30: one path). `/api` is the JSON API
(§8.12) and its own tree below `/api/v1`; `/admin` holds the admin-only pages
(`/admin/tokens`, §8.13); `/i` is reserved and 404s. Unknown paths below
`/api/v1` answer a JSON 404, never HTML.

### 8.1 `/r/:code` — scan landing

```
rate limit (§5.4) → exceeded? 429
normalize code (§7.2) → recompute HMAC → invalid or length ≠ 16? 404 scan.not_found
  (no DB access for a forged code)
look up the item bound to the code (the stored form is canonical)
  → item exists, deleted_at set → 410 scan.deleted (§8.6)
  → item exists                 → item view (§8.3): public subset + (member) action sheet
  → no item, code in forgotten_codes → 410 scan.revoked (§8.6)
  → no item                     → (member) register form (§8.2); (anon) login prompt
```

Every `POST /r/:code/*` runs the same decision table **before** its handler (after
rate limit, CSRF and auth): invalid → 404; deleted → 410 (except `restore`); forgotten
or unbound → 410. POST handlers never fall back to re-rendering a stale page.

### 8.2 Register form (unbound code, member)

Fields exactly the columns of `items` minus `id, code*, code_seq, deleted_at,
created_at, updated_at`. Layout, mobile-first single column:

```
Code        0K3X-9P2T-7Q4B                 (read-only: 16 chars in 4-char groups)
Name        [____________________]  *
Category    [monitor        ▾]        datalist from SELECT DISTINCT category
Model       [____________________]
Serial      [____________________]
Location    [Shelf 3        ▾]        datalist from SELECT DISTINCT location
Status      (o) available ( ) in_use ( ) broken ( ) missing
Held by     [____________________]
Thanks to   [____________________]
For sale    [ ] available for sale
Qty         [ 1 ]  (+1 / −1 buttons)
Notes       [____________________]    textarea, 4 rows
              [ Register ]
```

- `name` and `category` are required (non-empty after trim); everything else optional.
- **No double-submit**: the POST returns a 302 to `GET /r/<code>`, which now shows
  the item. A concurrent second register of the same code hits §6.3 rule 3 → **409**
  `err.code_taken` page with a `[Revoke and print new sticker]` link; the entered
  values are not saved — never a silent overwrite.
- Validation errors re-render the same form with **422** and per-field
  `err.field_required` / `err.qty_range` messages, values preserved.

### 8.3 Item view / action sheet (bound code)

Public view (everyone): `name`, `category`, `status` (as a colored badge),
`location`, `qty` (only if ≠ 1) — and nothing else. Model, serial, `held_by` and
notes are **not** shown anonymously (§5.4). A list row for an anonymous visitor is
exactly that same subset plus the scan link (no model column).

**Member only** — rendered as a `<section>` after the public subset:

```
Model / Serial / Held by / Thanks to / Available for sale / Notes / Created / Updated   (definition list)
[ Edit fields ]   → inline form (same fields as §8.2)
[ Available ] [ In use ] [ Broken ] [ Missing ]  → POST /r/:code/status
Qty 12  [ −1 ] [ +1 ] [ Set… ]                     → POST /r/:code/qty
[ Print new sticker for this item ]                → POST /r/:code/rebind (confirm panel)
[ Delete item ]                                    → POST /r/:code/delete (confirm panel)
```

Sticker panel: after a `rebind` (or on demand for a bound item) this section also
shows the sticker for `items.code` — an inline QR `<svg>`, the hyphenated code, the
`PUBLIC_ORIGIN` host, and `[Download SVG]` (§7.5).

Quantity rules: `qty_mode` is `count` (a serialized thing, normally qty 1) or `bin`
(a container of identical parts). **Both modes render the same controls** (`[ −1 ]`,
`[ +1 ]`, an absolute `qty` input + `[ Set… ]`): a `count` item may still lose value
(e.g. a RAM module of a kit), and hiding the controls made the mode a trap. The mode
is a label (`form.qty_mode.*`) that documents intent, not a permission. `POST /r/:code/qty` takes **either** an absolute `qty` field **or**
`delta=±1`, never both and never neither:
`delta` → `qty = clamp(qty + delta, 0, 100000)`;
absolute `qty` outside 0…100000 → 422 `err.qty_range`;
both/neither → 422 `err.qty_range`. Toggling the mode is part of the edit form
(`form.qty_mode.*` keys).

**Admin only**: a bottom **Audit** panel lists the last 20 change
rows for this item, newest first — action, actor and the old → new values, with the
same rendering as `/audit` (§8.16). The rows follow `code_history`, so a rebind
keeps the history of the retired sticker on the item page.

**Signed-in only — event panel.** When the item has an open event row (`reserved`
or `out`), the item page shows an **Event** panel: event name (linked), state, qty,
and the original location. While that row exists the loan panel is replaced by
`event.item_held` — a reserved item cannot also be lent (§6.3 r8). `returned`,
`released` and `lost` rows are history and do not show here; the admin audit panel
keeps them.

### 8.4 Filtering / search on `GET /`

```
q         LIKE on name, model, serial, category, location, held_by, notes
            (anonymous visitors: LIKE on name, category, location only)
category  exact
status    exact
            [ Search ] [ clean ]
```

Always `deleted_at IS NULL`. Anonymous visitors additionally require
`for_sale = 1`: the public list is the shop window, with a notice that says they
are logged out and a button to `/login`. Signed-in members and admins see the
whole inventory. Case-insensitive via `LIKE … ESCAPE '\'` with `%`,
`_`, `\` escaped. Pagination `?page=N` (50 rows), footer with prev/next and
"1–50 of 213". Empty state: a translated hint plus, for members, a
"print stickers" link; anonymous visitors get "No items are for sale."
Sorting: `updated_at DESC`, fixed — no sort UI in v1.

**Photo integrity hint (§8.8), signed-in readers only.** Each row's name carries
a warning icon when the item has no photos at all (muted triangle, "No photos"),
or when some of its `item_photos` rows point at files that are not on disk
(red triangle, "Photo files missing (n of m)"). This is the state that lost the
prod photos: rows survive, bytes vanish, the item page just 404s the images.
Cost per page is one `photoNamesByItem()` query and one `readdir` of the photo
dir (`filesOnDisk()`), then a set lookup per row — never a `stat` per photo.
Anonymous visitors get the plain list: they cannot fix anything.

**Main photo in the list (optional).** Signed-in readers get a `[Show photos]` /
`[Hide photos]` toggle under the filters. The choice is remembered in the
`list_photos` cookie (`1`/`0`, one year, not `httpOnly` so the toggle is a plain
link) and can also be set explicitly with `?photos=1|0`, which wins for that request
and refreshes the cookie. The toggle link keeps `q`, `category` and `status`, but
drops `page` because the list's height changes. When on, the name cell starts with a
fixed **2.5 rem** square: the item's main photo (first by `position`) as a
`loading="lazy"` image, or a neutral picture placeholder when the item has no photo
or its file is gone. The fixed size (not `aspect-ratio`) keeps rows even on
Chromium 83, and because the image and the name share one `<a>`, the phone card's
stretched link still covers the whole row. Anonymous visitors never get the toggle
or a photo URL: `GET /photo` needs a session, so there is nothing to show them.

**For-sale mark.** A row whose item has `for_sale = 1` also carries a small
price-tag icon next to its name (`sale-icon`, labelled `item.for_sale`). It is a
plain column on the row already loaded, so it costs no extra query and shows on
the public list too.

### 8.4a Bulk edit

Admins see a checkbox beside every list row and a collapsed "Bulk edit" panel
under the table (`<details>`, inside the same `<form method="post" action="/bulk">`).
Tick rows, fill only the fields to change, submit:

```
status      select (blank = unchanged)   category    text + datalist
location    text + datalist              held_by     text
thanks_to   text                         for_sale    blank | 1 (mark) | 0 (clear)
```

Blank or missing fields are **left unchanged** — a bulk form never blanks a
column by accident. `POST /bulk` re-validates `status` against `STATUSES`, trims
and caps the text fields like `readItemFields()`, dedupes ids, caps the batch at
500 and updates only live rows. Each changed row bumps `updated_at` and writes
one `bulk_update` audit entry with the subset of fields applied. The list shows
the outcome from `?bulk=<count>` (or `none` / `fields`) as a status line.
Members (non-admins) and anonymous visitors get neither the checkboxes nor the
form; the route is admin-only like every other write.

### 8.5 Autocomplete values

- `category`: fixed seed list (decision Q26):
  `monitor, laptop, desktop, server, sbc, phone, tablet, hdd, ssd, ram, gpu, psu, keyboard, mouse, router, switch, 3d-printer, microcontroller`
  plus `SELECT DISTINCT category FROM items WHERE deleted_at IS NULL`
  → rendered as `<datalist id="categories">`. Never auto-created.
- `location`: `SELECT DISTINCT location FROM items WHERE location <> '' AND deleted_at IS NULL`.
  Not pre-seeded; free text is expected.
- `name`: `SELECT DISTINCT name FROM items WHERE name <> '' AND deleted_at IS NULL`
  capped at the first **500** names alphabetically (`store.distinct("name", 500)`).
  A hacklab buys the same monitor twelve times, so the list is genuinely useful; the
  cap only stops a form from embedding a huge `<datalist>`. Free text is still fine —
  a new name simply joins the list next time.

All three fields render twice, on purpose:

1. a `<datalist>` in the markup (kept for browsers without JS and for the native
   picker), and
2. `public/app.js` `wireCombo()` turns the input into a tappable combo box: the same
   options, filtered on every keystroke, prefix matches first, at most 8 rows,
   `ArrowUp/ArrowDown` to move, `Enter` to accept, `Escape` to dismiss, `mousedown`
   to pick with a thumb. The list is positioned inside a `.combo` wrapper that the
   template emits around the input, so it overlays the next field instead of pushing
   the form down.

Why both: the native datalist is unusable on some Android keyboards and Safari, and
the whole point of the field is that an operator with a sticker in one hand types
three letters and taps the right category. The input stays free text either way —
a new category is created by typing it (§8.5, no auto-creation).

### 8.6 410 and 409 pages

**410**, two variants, both rendered with the normal page shell:

| Cause | Key | Code shown | Member action |
|---|---|---|---|
| Soft-deleted item | `scan.deleted` | the code | `[ Restore item ]` → `POST /r/:code/restore` |
| Forgotten (revoked) code | `scan.revoked` | the code | `[ New item with a new code ]` → `POST /items/new` |

Anonymous visitors see the message and the code only. No POST writes anything on a
410 page except `restore`. **A POST on a deleted or forgotten code returns 410 as a
plain error page** (`err` shell, same status): the confirmation buttons of that
page's forms are not available to it. A code that is **signed but never bound** is not a 410:
it renders the register form (§8.2) for a member and the login prompt for an
anonymous visitor (§8.1).

**Reused code (200, not an error).** When `code_history` has a row for this code
written by a rebind of *another* item, the item page shows the hint
`scan.reused`: this sticker was printed for something else before. When the code
is a retired sticker, its 410 `scan.revoked` page says why (it was replaced).

**409** `err.code_taken` (only from `POST /r/:code/register` on an already-claimed
code): shows the existing item's name, a link to its page, and
`[ Revoke and print new sticker ]` → `POST /r/:code/rebind`, which retires the old
code and returns the item with a fresh sticker.

### 8.7 `/codes` print page

- Form: count only (default 100, 1–500) and `[ Generate sheet ]` (a GET to
  `/codes?n=`). There is no starting number: codes are random (§7.4).
- Layout: 50 × 25 mm stickers, 4 columns × 11 rows = **44 per A4 page** (the print
  grid is 4 × 49.9 mm = 199.6 mm wide; 11 × 25 = 275 mm tall). Each sticker: QR (`PUBLIC_ORIGIN/r/<code>`, 20 mm) on the
  left; on the right the code in the §7.1 form, **two lines of 9 characters**
  (`MMMM-MMMM-` / `MMMM-MMMM`, 6.5 pt monospace) and the **PUBLIC_ORIGIN host**
  below it at 5 pt. A full page of 44 prints on exactly one A4 page.
- `[ New sheet ]` re-runs the same count with a fresh set of random codes.
- `[ Print ]` uses `window.print()`; everything else hidden with `@media print`.
- `[ Download SVG ]` → `/codes/svg` (same content, `image/svg+xml`), for people
  who print from Inkscape/Illustrator — `views.sheetSvg()` reuses the same
  `matrixToSvg` geometry as the HTML stickers, so the two cannot drift.
- **Nothing is persisted** by generating a sheet, and nothing needs to be: the
  codes are random (§7.4), the QR payload *is* the code, and a code is valid because
  of its HMAC — never because of where it came from. A sheet you printed and lost is
  simply a sheet nobody scanned; print another.

### 8.8 Item photos

Photos are optional decoration on an item; the row is still the source of truth. An
item may carry up to **8** of them (`MAX_PHOTOS` in `photos.js`); the limit exists
so the panel stays a grid and the export stays small, not for storage reasons.

- **Storage.** Bytes live either on disk in `PHOTO_DIR` (default
  `dirname(DB_PATH)/photos`; `compose.yaml` overrides it to `/photos`, its own bind
  mount) or in an S3-compatible bucket when `S3_BUCKET` is set (§10.1). Both backends
  name objects `<item_id>-<12 hex>.<ext>`; disk files use mode `0600`, S3 objects use
  `S3_PREFIX` (default `photos/`). By default the bucket is private: the app still
  streams the bytes through `GET /photo/:code/:photo`, so no object URL or bucket
  policy is exposed. Setting `S3_PUBLIC_URL` (Garage's web endpoint, a bucket
  website, or a CDN) switches the templates and the API to direct public URLs built
  as `<S3_PUBLIC_URL>/<S3_PREFIX><name>`; that mode requires a public bucket and
  deliberately bypasses the app's auth and cache, so leave it unset for private
  photos. Garage exposes the S3 API and the public website on different ports/URLs:
  `S3_ENDPOINT` is the API side, `S3_PUBLIC_URL` the web side. The `item_photos`
  table stores only the name (`name TEXT NOT NULL UNIQUE`) and `position`, a 1-based
  display order within the item; every read is `ORDER BY position, id`, so the first
  row is the **main photo**. A new photo gets `MAX(position) + 1`, and a reorder
  rewrites the whole item's positions contiguously from 1. No image library, no
  thumbnails, no EXIF stripping — the server only sniffs magic bytes.
- **Accepted input.** `image/jpeg`, `image/png`, `image/webp`, detected from the
  bytes (never from the filename or the `Content-Type`), up to **8 MB** each.
  Anything else → 422 `err.bad_photo`; over the size cap → 413 `err.photo_too_big`;
  past the photo limit → 422 `err.photo_limit`.
- **Two upload paths, one meaning.**
  1. `multipart/form-data` with a `photo` file part (the plain `<form>` path, no JS);
  2. `photo_data` in the ordinary form body, a `data:image/…;base64,…` URL produced
     by `public/app.js` after it redraws the picked file at 1200 px / JPEG q0.75.
     This is the phone path: a 4 MB camera shot leaves as ~150 KB.
- **Crop, optionally.** The moment a photo is picked, `app.js` offers a crop step
  (Cropper.js: `/vendor/cropper.js` + `/vendor/cropper.css`, loaded only on pages
  that have a photo input — the register form and the item panel). The dialog is a
  native `<dialog>` in the top layer, so the phone gets a modal surface plus
  `Escape` and the back gesture for free; its labels come from a
  `<template data-crop-template>` rendered by `views.js`, which keeps them in the
  translation table. Buttons: **Rotate**, **Use whole photo**, **Crop**, **Cancel**.
  Crop yields `getCroppedCanvas({maxWidth: 1600})` → `toDataURL("image/jpeg", 0.82)`;
  "whole" falls through to the ordinary downscale path; Cancel skips that file.
  Several picked files queue one dialog each. Without Cropper.js, or without
  `<dialog>`, no dialog appears and every photo takes the old path, so the crop step
  is pure enhancement (`connect-src` must allow `blob:` for Cropper's EXIF read).
  Several files may be picked at once (`multiple`), and picking again adds more:
  each file becomes its own `photo_data` field, the file input is cleared (`value = ""`)
  so the originals never travel next to their downscaled copies, and a thumbnail is
  appended to `[data-photo-previews]`. A repeated field name is an array in both the
  multipart and the urlencoded parser (`multipart.js`), so one post can carry
  up to `MAX_PHOTOS` (8) photos — the register post and the item panel's
  `[Upload]` alike: a gallery pick of three is one request with three
  `photo_data` fields, and all three become rows. A body that would take the item
  past the limit is refused whole (422 `err.photo_limit`), never half saved; the two
  pickers carry `data-room` (the slots left) so `app.js` trims a too-large pick
  before it posts. The body cap is 24 MB (`server.js` `MAX_BODY`)
  and every file is checked against `MAX_PHOTO` (8 MB).
- **An empty queue has no Upload.** The `[Upload]` button, its size hint and the
  preview row live in a `.photo-queue` wrapper. `app.js` adds `js` to it and mirrors
  `has-photos` from the staged `photo_data` fields, so with an empty queue only the
  pickers show — nothing to send, nothing to press. Without JS the `js` class never
  lands and the plain file input posts as before.
- **A row without its bytes is loud.** The row is the source of truth, so a missing
  file is still a 404 (§8.8 `GET /photo`), but it is no longer silent: serving it
  logs `photo.missing` with the item code, photo id, name and the errno
  (`ENOENT` for a lost volume or wrong `PHOTO_DIR`, `EACCES` for ownership, an S3
  status or `not_found` for a deleted object), and boot counts the rows whose bytes
  are absent — `photos.missing` with `backend`, `count` and a `sample` of names
  (`storage.missing()` in `storage.js`) — right before the GC that drops objects no
  row points at. A photo store that mounts empty under a healthy database shows up
  in the log on the next start instead of as a bare 404 — and when **every** row is
  missing, that line is logged at `error` with a hint naming the backend: a wrong
  `PHOTO_DIR` (not scattered deletes) empties a directory wholesale, and on S3 the
  hint points at `S3_ENDPOINT`/`S3_BUCKET`/`S3_PREFIX` and the migration tool.
- **Recovery is in place.** Because the row is the source of truth, a missing file
  can be fixed without losing the photo's slot: the item panel marks each affected
  tile with a placeholder and a one-photo `[Replace photo]` form
  (`POST /r/:code/photo/:photo/replace`). The new bytes are written first, then the
  row's `name` is updated in place (same id, same order), then the old file is
  removed best-effort; `replacePhoto()` in `store.js` audits the change as
  `photo_replace`. The panel repeats the list's count hint
  (`Photo files missing (n of m)`), so an admin can see how many still need a file.
  The add-photo form is separate: it appends a row, while replace only restores the
  bytes behind an existing one.
- **Order is explicit, and the first photo is the main one.** The item panel marks
  the first tile `photo-main` with a "Main photo" pill and gives every tile plain-form
  controls: `←`, `→`, and "Make main" (`POST /r/:code/photo/:photo/move` with
  `dir=left|right|main`). No drag-and-drop is needed, so reordering works with
  JavaScript off and on a phone; the arrows at the two ends are simply absent, and an
  out-of-range `dir` is refused without touching the database. `store.movePhoto()`
  rewrites every position on that item inside one transaction, bumps `updated_at`,
  and audits `photo_move` (photo name, old → new position). The list's main-photo
  option (§8.4) reads the same first row, so a reorder changes both views at once.
- **Paths are absolute, and the backend is named.** `loadConfig()` resolves
  `DB_PATH` and `PHOTO_DIR`, and boot logs them as `storage` (`{db, backend, dir}` or
  `{db, backend, endpoint, bucket, prefix, public_url}`) before anything else, so the log names
  the real locations instead of a value that only means something relative to the
  working directory. This is the failure the resolution exists to expose: a relative
  `PHOTO_DIR=./photos` in the container means `/app/photos`, not the `/photos` bind
  mount. Uploads succeed, the files live in the writable layer, and the next
  recreation takes them while the rows survive. `.env.example` and `compose.yaml`
  spell out that both values are *container* paths that must stay under their mount.
- **Moving between disk and S3.** `npm run migrate-storage -- --to s3` (or `--to
  disk`) copies every name referenced by `item_photos` between the two backends.
  `--verify` reads each target object back, `--delete-source` removes the source
  only after every copy verified, and `--dry-run` reports without writing. Stop the
  app first: it keeps writing to whichever backend the environment selects.
- **Where it shows.** The register form (§8.2) accepts several photos as part of
  creating the item, which is what the phone "Add" flow needs: scan the sticker, take
  the label photo, take the front photo, save — one form, one round trip. The item
  page (§8.3) has a photo panel: a grid of square thumbnails
  (each linked to the full-size bytes, each with its own `[Delete photo]` form and
  the reorder controls above), the first tile carrying the main-photo pill, then
  `[Take or choose a photo]` / `[Add another photo]`, `[Upload]`, and a local preview
  via `[data-photo-preview]`. A photo whose file is gone keeps its tile but shows
  `[Replace photo]` instead of a broken image (§8.8 recovery). Deleting one photo
  never touches the others.
- **Two pickers.** Both places offer `[Take photo]` and `[Choose files]`: two
  `name="photo"` file inputs dressed as buttons (`photoPickers()` in `views.js`).
  `[Take photo]` has `accept="image/*" capture="environment"`, so a phone opens its
  rear camera straight away; `[Choose files]` is the gallery/file picker with
  `multiple`. Same pipeline for both (crop, downscale, preview, `photo_data`), no new
  dependency, and without JS they still post. `[Take photo]` is hidden on
  `(hover: hover) and (pointer: fine)` screens, where it would be a second file picker.
  Both delegate to the phone's own camera/gallery apps: there is no in-page camera.
- **Taking a photo back out.** Every photo not uploaded yet shows as a tile with a
  `[Remove]` button in the form's preview row. Removing drops its `photo_data` field
  and its tile and frees its slot in the 8; nothing is on the server yet, so there is
  no request and no confirmation. Uploaded photos keep their `[Delete photo]` form.
- **Not losing a staged photo.** A photo that has been picked but not uploaded exists
  only in that page (`photo_data` in the form, §8.8 two paths), so any navigation —
  a link, the back button, a reload, a closed tab — deletes it without a trace. While
  a form still holds an unsubmitted `photo_data` field, `beforeunload` is prevented
  (`ev.preventDefault()` plus a non-empty `ev.returnValue`, which is what Chromium 83
  checks), so the browser asks its own "leave site?" question before throwing the photo
  away. The wording is the browser's, not ours, so no key in §9.2 belongs to it. A
  form that was submitted stops counting, or the guard would sit in the way of its own
  navigation. Without JavaScript there is no guard — and none is needed, because
  without it the picked file posts with the form instead of being staged.
- **Who can see it.** `GET /photo/:code/:photo` is a member route, like every other
  write. Anonymous visitors never get a photo URL, so a photographed serial number
  cannot leak through the public view. Images are sent with
  `cache-control: private, max-age=300` so the browser may keep them, the CDN may not.
- **Deleting an item** keeps its bytes (the row survives as deleted, so a restore
  brings the photos back). The CSV export carries a `photos` column with the count,
  and `storage.collectGarbage()` on boot removes any object under `PHOTO_DIR` or
  `S3_PREFIX` that no `item_photos` row points at.
### 8.9 Add an item from the phone (`/add`)

The intended workflow is: print 100+ stickers up front (§8.7), stick them on the
things, and later register each one by scanning it. Nothing is pre-registered —
`/add` does not reserve codes; it only reads one.

- `[Add]` in the header (member only) → `GET /add`.
- The page starts the camera in a `<video playsinline muted>` box and decodes frames
  about six times a second:
  1. `BarcodeDetector` with `qr_code` when the browser has it (Chrome/Edge/Android);
  2. otherwise **`jsQR`** (`jsqr`, MIT), served from the app at `/vendor/jsQR.js`
     and fed with canvas RGBA pixels (`jsQR(data, w, h, {inversionAttempts:"dontInvert"})`).
     This is the Safari/iOS path. Do not hand-roll a decoder again: QR detection
     (finder patterns, perspective, Reed–Solomon) is the one thing here that a
     library must own.
- On a read, the payload is reduced to a sticker code — the scanner accepts
  `PUBLIC_ORIGIN/r/<code>`, any pasted `…/r/<code>` link, or a bare/dashed code — and
  the browser navigates to `/r/<code>`. That is the existing §8.1 landing: register
  form for a free code, item view for a bound one. **One flow, no new state.**
- A QR that is not ours shows `add.not_ours` and keeps scanning.
- No camera or no permission → `add.camera_denied` / `add.unsupported`, and the page
  always offers the typed fallback: a GET form to `/add?code=…` that validates the
  code server-side and redirects to `/r/<code>` (422 `scan.not_found` if it is not
  one of ours). The scan page works with JavaScript off via this form.
- **Camera needs a secure context.** Over plain `http://` on a LAN address
  `getUserMedia` is unavailable; the page says so (`add.https_hint`). `https://` (the
  nginx/CDN in front) or `localhost` is required. Nothing else on the page depends on
  it.
- **One decoder, two submit paths.** The event checklist (§8.14a) uses the same
  `public/scan.js` camera loop, but a read does **not** navigate: it posts the code to
  the event scan endpoint and keeps the camera running. Only the final "what to do
  with this code" step differs; decoding stays in one place.

### 8.10 Responsive UI and PWA

**Responsive (one stylesheet, mobile first).** `public/app.css` is the only styling;
breakpoint `@media (max-width: 40rem)`:

- the header is two `<nav>`s: `.nav-account` (who, log out, language) beside the
  brand, and `.nav-main`, a Menu button that opens a dropdown with every option
  grouped by category (Inventory: Items, Add; Events and loans: Events, Loans;
  Administration: Print stickers, Export CSV, Audit, API tokens). The button is
  expanded/collapsed by `app.js` (`aria-expanded`), and the dropdown fits the phone
  width without scrolling sideways;
- the side gutter is thin (`--gutter: 0.625rem`) and panels run edge to edge (top and
  bottom rules only), so content gets the whole screen width; `.wrap` pads for
  `env(safe-area-inset-bottom)`;
- the item list table becomes cards — every `<td>` carries `data-label` (name,
  category, status, location, qty) and is rendered by
  `td::before { content: attr(data-label) }`; the name is the card title (no label),
  the rest a two-column grid, and the whole card is the link;
- `dl.item` keeps label and value on one line; on the item page the status buttons
  are a 2×2 grid, qty is `[−1] [+1]` over `[qty] [Set…]`, and rebind/delete sit
  apart in `.danger-zone`; the register/edit submit row (`.form-submit`) is sticky
  at the bottom of the screen; radio groups (status, qty mode) render as chips;
- `@media (pointer: coarse)` gives every control a `min-height: 2.75rem` (44 px) tap
  target and widens the qty `[+]/[−]` buttons;
- `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`
  and a `theme-color` per colour scheme are in `layout()`.

**PWA.** Installable and offline-tolerant, without a build step:

- `GET /manifest.webmanifest` (`application/manifest+json`, `no-cache`): name
  `Hacklab inventory`, short name `Hacklab`, `start_url`/`scope` `/`,
  `display: standalone`, `theme_color #1f5f3f`, background `#f7f6f2`, icons
  `icon-192.png` and `icon-512.png` (`any`) plus `icon-maskable-512.png`
  (`maskable`), and two `shortcuts` (`/add`, `/codes`). `icon-180.png` is the
  apple-touch-icon. Icons are generated by `node tools/gen-icons.js` (a ~120-line
  PNG writer over `node:zlib`); they are committed, like every other asset.
- `GET /sw.js` at the root (scope `/`). It caches **only** `/static/*` and
  `/manifest.webmanifest`, cache-first with a background refresh. **HTML pages,
  `/photo/*`, `/export.csv` and `/r/*` are network-only** — an inventory page must
  never be served stale from a cache, and a shared phone must not show a cached page
  from another session. A failed navigation gets a tiny built-in offline page.
- `public/app.js` registers the worker on load, only when
  `window.isSecureContext` is true (so plain-http LAN visits simply skip it).
  Nothing in the app requires the worker: it is an enhancement.

### 8.11 Asset versioning (invalidate the browser cache on deploy)

The problem: `/static/app.css` and `/static/app.js` keep their path across deploys,
so a browser or a CDN may serve the previous release for as long as its TTL says —
and an installed PWA keeps the old worker. A deploy must therefore change the URL
of every asset and the bytes of `/sw.js`.

- `assets.js` hashes the bytes of every file in `public/` (plus the vendored
  `jsQR.js`) at boot with sha256, folds them into one 10-hex `version`, and exposes
  `url(path)` → `path + "?v=" + version` for known assets, `path` untouched otherwise.
  There is no build step and no manifest to maintain: add a file to `public/` and it
  is covered. `createAssets(publicDir, extra)` also returns `version`.
- Every page links its stylesheet, icons and scripts through `c.asset(...)`
  (`ctxFor`), so a deploy changes the HTML the server sends — and HTML is
  `no-store` (§5.1), so nothing else has to be purged.
- `GET /static/:file?v=<current version>` answers
  `cache-control: public, max-age=31536000, immutable`; an unversioned request gets
  `public, max-age=300` (so a stray link cannot pin a year of stale bytes).
- `public/sw.js` is a template: `__VERSION__` becomes the version and `__ASSETS__`
  becomes the versioned precache list. The worker's cache name is `cosas-<version>`,
  so a new deploy installs a new worker, opens a new cache and deletes the old one
  (§8.10). `GET /sw.js` and `GET /manifest.webmanifest` substitute the same version;
  the manifest's icon URLs carry it too.
- Nothing is invalidated by hand, and no `APP_VERSION`/git hash has to be injected:
  the files on disk are the source of truth. A deploy that changes nothing changes
  no URL, which is correct.


### 8.12 JSON API (`/api/v1`)

The same inventory, for other programs: a label printer, a shelf dashboard, a
home-automation flow, an agent. It is a thin JSON skin over `store.js`: no storage
and no business rules live in `api.js`, so the web app and the API cannot disagree.
A feature may have its own tables (events, §8.14a); the API still only parses and
delegates.

**Placement.** `createApi(cfg, {db, store, tokens, log, sessionOf, readForm, now})`
in `api.js` owns the whole `/api/v1` subtree. `createApp` (`server.js`) calls
`api.serve(req, res)` for any path that is `/api` or below **before** the page
pipeline runs: no cookie/CSRF steps, no HTML errors, no `SECURITY_HEADERS` (the API
sends its own; JSON needs no CSP). `matchRoute` is untouched.

**Authentication.** One header: `Authorization: Bearer <credential>`.
- A `cosas_<43 base64url chars>` API token is looked up by its 8-char prefix, then
  its sha256 is compared with `timingSafeEqual`; a revoked row is a `401`
  immediately.
- Anything else is treated as a Kanidm access token from the personal app client:
  Cosas POSTs it to the discovered introspection endpoint and requires `active`,
  `client_id`/`aud` = `OIDC_APP_CLIENT_ID`, `iss` = `OIDC_APP_ISSUER` (when set),
  and a non-expired `exp`. Scopes map `cosas_admin` → `role=admin, scope=write`
  and `cosas_read` → `role=member, scope=read`; no Cosas scope is `401`, never a
  default. A successful result is cached by token hash for at most 60 seconds.
  Introspection failure is `503 idp_unavailable`, not anonymous access.
- `scope=read` → `GET` only. `scope=write` → everything an admin can do.
  `scope=kiosk` → only start and close loans (§8.14); it cannot read the loan book,
  edit items, mint codes or touch events. Events are admin data: `GET /events*`
  needs `read` or `write`, every event mutation needs `write` (or an admin session),
  and a kiosk token gets `403` on the whole subtree.
- A personal Kanidm principal has the same shape: `kind=oidc`, `id`/`sub` from the
  token, `name` from the introspection username. `read` cannot write or lend;
  only `write` (including `cosas_admin`) can. `GET /me` adds `sub` and
  `expires_at` for it.
- An admin **browser session** also works on the API (same cookie, `scope=write`),
  which is how `/api/v1/tokens` is reachable: token management needs
  `kind === "session" && role === "admin"`. A bearer token is always `403` there,
  even `scope=write` — a leaked integration cannot mint more of itself.
- No bearer and no session → `401` with `WWW-Authenticate: Bearer realm="cosas"`.

**Public reads.** `GET /api/v1` (index), `/docs`, `/openapi.json`, `/health` and
`GET /items/:code` answer without a credential; a *bad* credential on them is still
`401`, never silently anonymous. Everything else needs one. The single-item read is
the same capability as `/r/<code>` (§5.4): without a credential it answers only the
public subset — `code`, `code_pretty`, `sticker_url`, `name`, `category`, `status`,
`location`, `qty`, `for_sale` — and hides serial, model, `held_by`, `thanks_to`,
notes, photos and timestamps. A valid token or admin session gets the full item.

**Shape.** snake_case throughout, timestamps ISO 8601 UTC. An item carries both
`code` (canonical, lowercase) and `code_pretty` (`XXXX-XXXX-XXXX-XXXX`), plus
`sticker_url`, `photo_count`, `main_photo_url`, `photos`, `deleted` and
`deleted_at`. `main_photo_url` is the first photo in display order (`null` when
there are none), the same URL `GET /items/:code/photos/:id` serves. `photos`
carries every photo in that order as `{id, url, created_at}`, main photo first,
so one authenticated item read is enough to build a gallery. `for_sale` is a
boolean in JSON (the column is `0|1`). Codes are case-insensitive on input.

**Endpoints.** `GET|POST /items`, `GET|PATCH|PUT|DELETE /items/:code`,
`POST /items/:code/{status,qty,rebind,restore,leases}`,
`GET /items/:code/leases`, `GET|POST /items/:code/photos`,
`GET|DELETE /items/:code/photos/:id`, `GET /leases`,
`POST /leases/:id/return`, `GET /members`, `GET|POST /events`,
`GET|PATCH /events/:id`, `POST /events/:id/{start,close,cancel}`,
`POST /events/:id/check/start`, `POST /events/:id/items`,
`DELETE /events/:id/items/:code`,
`POST /events/:id/items/:code/{out,check,missing,return,lost}`, `POST /bulk`,
`GET /codes?n=`, `GET /export.csv`, `GET /me`, `GET|POST /tokens`,
`DELETE /tokens/:id`, `GET /health`.

- `POST /items` takes the same fields as the register form. `code` is optional: omit
  it and the server mints one with `freshCode`; send one to claim a printed sticker
  (`409` when taken). `201` + `Location: /api/v1/items/<code>`.
- `PATCH` is a partial merge: absent keys keep their value, an explicit `""` clears
  a text field, `name` and `category` may not become empty. `PUT` is an alias so
  generated clients that only know `PUT` still work.
- `POST /items/:code/qty` takes exactly one of `qty` (absolute) or `delta`
  (relative), same clamp `0..100000` as §8.3; both or neither is `422`.
- `POST /items/:code/rebind` retires the old sticker exactly like §8.2/route 11 and
  answers `{item, old_code}`; the old code then answers `410`.
- `POST /bulk` mirrors §8.4a: `{ids, fields}` with `status, category, location,
  held_by, thanks_to, for_sale`, at most 500 ids.
- Loans are the four endpoints of §8.14: `POST /items/:code/leases` (`kiosk`,
  `write` or an admin session), `POST /leases/:id/return` (same three),
  `GET /items/:code/leases` and `GET /leases` (admin session only). The loan JSON
  carries `overdue`, computed on read — no stored state, and `member_id` when the
  loan was taken for a member (§8.15).
- A kiosk token may read `GET /items/:code/leases` — the tablet needs the open
  loans of the item in front of it — and gets `{open}` only, never the history.
  It still cannot reach `GET /leases`.
- `POST /items/:code/leases` takes `member_id` (§8.15): optional for a `write`
  token or an admin session, **required** for a kiosk token (`422
  {member_id: "required for kiosk"}`). Sending both `member_id` and `borrower` is
  `422 {borrower: "xor member_id"}`; an unknown id is `422 {member_id: "unknown"}`;
  a member whose last login is 30 days old is `409 member_inactive`.
- `GET /members?q=&page=&per_page=` lists the directory for a kiosk or `write`
  token (§8.15). `read` tokens and members get `403`.
- **Events (§8.14a).** `GET /events?state=&q=&page=&per_page=` lists events newest
  `starts_at` first; each row carries `counts` (see below). `POST /events` takes
  `{name, place, starts_at, ends_at, notes}` and answers `201` with the event and
  `Location: /api/v1/events/<id>`; `GET /events/:id` adds the `items` array.
  `PATCH /events/:id` is a partial merge
  and is accepted only while `planned` (`409 event_not_planned`). Timestamps are ISO
  8601 UTC; `ends_at` must be after `starts_at`.
- `POST /events/:id/{start,close,cancel}` follows the state machine of §8.14a.
  `POST /events/:id/check/start` stamps a new checklist round.
- `POST /events/:id/items` takes `{code, qty}` (qty defaults to 1), snapshots the
  item, and answers `201` with the event row. `DELETE /events/:id/items/:code`
  removes a `reserved` row only (`204`).
- `POST /events/:id/items/:code/out` takes the full reserved qty out;
  `.../check` records a presence check; `.../return` puts it back;
  `.../missing` takes `{missing: true|false}`; `.../lost` writes it off. All answer
  the updated `item` row plus `counts`. `out` and `return` are idempotent: a repeat
  answers `200 {already: true}` and changes nothing.
- The event JSON is `{id, name, place, starts_at, ends_at, notes, state,
  check_started_at, created_by, created_at, updated_at, started_at, closed_at,
  cancelled_at, counts}`; `counts` is
  `{reserved, out, returned, released, lost, missing}`. Each item row carries
  `{code, name, qty, state, original_location, original_status, original_held_by,
  missing, checked_out_at, last_checked_at, returned_at, lost_at}`. Snapshots are
  historical; `code` is the sticker at add time.
- Event conflicts use `409` plus an optional `error.reason`: `item_busy` (open
  lease or open event hold), `item_not_available`, `event_not_active`,
  `event_not_planned`, `event_not_open`, `event_has_out_items`, `not_in_event`,
  `not_reserved`, `not_out`, `no_qty`. Validation is `422` (`qty_range` and the
  field map).
  `already_out` and `already_returned` are **not** errors: they are the idempotent
  `200`.
- `GET /` carries a `capabilities` array so a client can tell an old server from
  a new one: `["members","member-leases","kiosk-open-leases","setup-qr","main-photo","item-photos","public-item","events"]`.
- `GET /codes?n=` mints codes with `freshCode` (1..500); it needs `scope=write`
  because it spends the HMAC code space.
- Photos: `POST` as JSON `{photo: dataURL}` / `{photos: [dataURL]}`, or multipart
  with the field `photo` repeated. Same `sniff`, `MAX_PHOTO` (8 MB) and
  `MAX_PHOTOS` (8) as §8.8; `201 {photos, item}`. The list is in display order, so
  its first row is the main photo; every item object also carries
  `main_photo_url` for that row (or `null`) and the full `photos` array in the
  same order.
- `GET /export.csv` is the §8 route 17 export: the same 15 columns in the same
  order, the bare header row, CRLF, every value quoted. One export, two doors.

**States.** The 404/410 split of §8.6 is preserved: unknown or forged code → `404`;
deleted item or retired sticker → `410`; live → `200`. `restore` is the one
operation that accepts a deleted item.

**Errors.** Always `{"error": {"code", "message", "fields"?}}` with
`code ∈ {bad_request, unauthorized, forbidden, not_found, method_not_allowed,
conflict, gone, too_large, validation, rate_limited, internal, idp_unavailable}`.
`503 idp_unavailable` means a personal access token could not be introspected
because the IdP is unreachable; it is safe to retry. `422` carries a
per-field map. A loan refused because the member's login is too old is the one
extra `409` code, `member_inactive` (§8.15). `409` covers a taken sticker, a restore
collision, a loan on a non-lendable item, a request for more units than the shelf
holds, a return of a loan that is already closed, and the event conflicts of
§8.14a. Event conflicts **may** add `error.reason` (for example
`{"error":{"code":"conflict","reason":"item_busy","message":"…"}}`); clients that
do not know a reason still have the `409`. `413` is a body over 12 MB or a photo
over 8 MB.

**Rate limit.** 240 requests per minute per token (per IP when no/invalid token),
`429` + `Retry-After`. Separate from the page limiters of §5.4.

**CORS.** Off by default. `API_CORS_ORIGINS` (comma-separated origins, or `*`) turns
it on for browser clients; `OPTIONS` preflight is answered `204` without a token.
Same-origin integrations need no setting.

**One shape, three consumers.** The item JSON is produced by `itemJson(row)`, the
same object the seed of the two docs below: `API.md` is served at
`GET /api/v1/docs` (`text/markdown`) and `openapi.json` at
`GET /api/v1/openapi.json`, both read from the repo root at request time, so editing
the docs needs no restart. Neither file may be excluded from the image (see the
Dockerfile: `.dockerignore` drops `*.md` — the two files are copied explicitly).

**Logging.** Every write logs the usual `item.*` line with `via: "api"`, plus
`api_token.create`/`api_token.revoke`, `api.codes`, `api.unhandled`. The HTTP line
carries `api: true` and the same `rid`.

### 8.13 API tokens (admin page, `/admin/tokens`)

Tokens are created, listed and revoked **in the web app**, by an admin; the API
itself only exposes the same three operations to an admin *session* (§8.12).

- `GET /admin/tokens` — the page: a create form (name, scope radios) and a table
  (name, prefix, scope, created, last used, revoke). Members get `403`.
- `POST /admin/tokens` — `name` (≤100, required) and `scope` (`read` default,
  `write`, or `kiosk` — the tablet scope of §8.14). The plaintext is shown
  **once**, on the `201` render itself, with a copy button and a ready-to-paste
  `curl` line; there is no redirect, so the secret never lands in a URL, a
  `Referer` or the browser history. Only `prefix` (13 chars),
  `hash` (sha256 hex) and metadata are stored: a database copy leaks nothing usable.
- `POST /admin/tokens/:id/revoke` — sets `revoked_at`; the next request with that
  token is `401`. Idempotent. Redirects to `/admin/tokens?revoked=<id>`.
- `last_used_at` is stamped on every successful authentication, so an unused token
  is visible as such.
- **The tablet setup QR.** When the created token's scope is `kiosk`, the same
  `201` render also shows a QR of the setup payload and the payload itself as
  copyable text:

  ```
  cosas://setup?v=1&url=<percent-encoded PUBLIC_ORIGIN + "/api/v1">&token=<token>&kiosk=1
  ```

  It is generated on the fly with `qrcode.js` and never stored. The page warns
  that the code is a credential to scan on the tablet now, not to screenshot or
  share. Read and write tokens get no QR.

Schema: `api_tokens(id, name, prefix UNIQUE, hash, scope CHECK IN
('read','write','kiosk') DEFAULT 'read', created_by, created_at, last_used_at,
revoked_at)` (migration `006_api_tokens.js`, the CHECK widened by
`008_kiosk_scope.js` — SQLite cannot alter a constraint, so that migration rebuilds
the table). No plaintext, no token→item relation: a token acts as the admin who
created it (`created_by`).

### 8.14 Loans (`/leases`, `/r/:code/lease`)

Items can be lent, if an admin marks them `leaseable` (§6.2). A loan is its own
row, so the history survives edits, and it is the only thing that may change
`qty` outside the shelf-count rules.

**Who may do what.**

| Action | Who |
|---|---|
| Mark an item lendable | admin, in the edit/register form (`leaseable` checkbox) or the API (`leaseable: true`) |
| Start a loan | any signed-in person on their phone, from the item page; a `kiosk` or `write` token over the API; an admin session |
| Close a loan | a `kiosk` token (the tablet), a `write` token, or an admin in the web app. **Not** a member's phone — the return happens at the space, not remotely |
| Read the loan book | admin, at `/leases`; over the API only with an admin **session** |
| Read the open loans of one item | the tablet, over the API with a `kiosk` token (`{open}` only, no history) |

`member` in the route table means "admin only" (§4.1). The `user` routes are the
phone actions: `POST /r/:code/lease` and the event checklist of §8.14a. Any
signed-in role may use them; anonymous may not.

**Web routes.**

- `POST /r/:code/lease` — `borrower` (defaults to the session name, ≤100),
  `hours` from one of the preset radios (1, 4, 24, 168) or the `hours_custom`
  field, `qty` (default 1, at most what is on the shelf). Redirects to
  `?flash=leased`, or back to the item page with `?lease_err=<reason>`.
- `POST /lease/:id/return` — admin only on the web. Redirects to `Referer` (or
  `/leases`) with `?flash=returned` or `?lease_err=<reason>`.
- `GET /leases` — the loan book: filter tabs `open` (default) / `overdue` /
  `closed` / `all`, a `q` search over borrower, sticker and item name, 50 per
  page, newest first. Each row shows the item, borrower, qty, when it started, the
  due time (badged `bad` when late), when it came back, the channel and a return
  button. The header link carries a count badge of overdue loans for admins.

**The item page** shows the loan panel to any signed-in person when the item is
`leaseable`: the open loans, the duration presets, a borrower field pre-filled
with the signed-in name, and a qty field when more than one unit exists. A member
sees the loans but no return button; an admin sees the return buttons there and in
`/leases`. When the shelf count is 0 the form is replaced by a "nothing left"
hint. The <details> block lists the last ten closed loans.

If the item has an open event hold (`reserved` or `out`), the loan panel is not
rendered at all: it shows the event panel instead (§8.3), because a reserved item
cannot be lent. The same rule is enforced in `store.startLease`, not only in the
page (`item_in_event`).

**Side effects, all inside one transaction** (`store.startLease` /
`store.returnLease`):

- start: `leases` row inserted; `items.qty -= n`; `status = 'in_use'`;
  `held_by = borrower`; audit action `lease`.
- return: `returned_at`, `returned_by`, `return_channel` written; `items.qty += n`
  (clamped to 100000); if no loan is still open, `status` goes back to
  `available` **only if it was `in_use`** (a manual `broken` is left alone) and
  `held_by` is cleared **only if it still equals that borrower** (another borrower
  may be next in line). Audit action `lease_return`.
- There is no scheduler and no expiry: an overdue loan keeps `returned_at` null,
  is badged, and is counted in `overdue`. Closing it late is a normal return.
- `qty` is what is on the shelf, so a fully lent item shows `0` and the list page
  says `0` — a lease is not an inventory adjustment (`/qty` is).

Refusal reasons (web `lease_err`, API `409` unless noted): `not_leaseable`,
`no_qty` (asked for more than is on the shelf), `already_returned`, `item_in_event`
(the whole item is reserved for an open event, §8.14a), plus the shared
`qty_range`/`hours_range`/`borrower_required` (`422` over the API) and
`not_found` (`404`), `deleted` (`410`). `member_inactive` is the kiosk's own
`409` (§8.15). A loan refused for an event hold is a `409 conflict` over the API,
with `reason: "item_in_event"`.

### 8.14a Events (`/events`, `/events/:id/scan`)

An event is a time-boxed hold on inventory: a workshop, a fair, a repair day. It is
**not a loan**. There is no borrower, no due time and no overdue state. An event
reserves items, marks them out when they leave the lab, checks them while they are
away, and puts them back where they came from.

**Who may do what.**

| Action | Who |
|---|---|
| Create, edit, start, close or cancel an event | admin |
| Add or remove an item; write one off as lost | admin |
| List and view events; use the checklist (out, check, return, missing); start a check round | any signed-in person |
| API reads | `read` or `write` token, or admin session |
| API mutations | `write` token or admin session; `kiosk` is `403` on the whole subtree |

The `user` routes are the phone actions: a reader may scan an item out of the lab
and back, but may not create the event or change its item list. This is the same
exception as starting a loan (§4.1).

**Lifecycle.** `planned → active → closed`; `planned|active → cancelled`. The
dates are informational: nothing starts or closes by clock. The admin presses
**Start** when the items actually leave and **Close** after the last one is back.

- **planned** — the item list is editable, and every `reserved` row already blocks
  that item from being lent, deleted or rebound (§6.3 r8). This is the packing
  phase: the event owns the items before they leave.
- **active** — name, place, dates and notes are frozen (§6.3 r11), so `held_by` and
  the audit trail stay truthful. Add/remove and the checklist are available.
  `mode=out` takes reserved items out; `mode=check` and `mode=return` handle items
  already out.
- **closed** — terminal. Every remaining `reserved` row becomes `released` (it never
  moved, so there is nothing to restore). `returned` and `lost` stay as history.
- **cancelled** — terminal. Same release of `reserved` rows; `returned`/`lost` stay.

A mutation that needs an open event (`planned` or `active`) on a closed or cancelled
one is `409 event.err.not_open`.

Close and cancel refuse while any row is `out` (`409 event_has_out_items`): an item
cannot be abandoned in the field. Resolve each one by returning it or, if it is
really gone, writing it off as `lost`. A `lost` row does not block close.

**Adding an item.** The admin enters a sticker code and a qty (default 1). The item
must be live, `status = 'available'`, have no open lease, and have no other open
event row. `qty` must be 1…`items.qty`. The row snapshots `code`, `name`,
`original_location`, `original_status` and `original_held_by`, and starts
`reserved`. Adding is by code only in v1: there is no separate event picker.

Reservation is **exclusive for the whole item**, even when `qty` is less than
`items.qty`. That is deliberate: the event will restore one location and one status,
and a second holder would make the return ambiguous. The partial unique index in
§6.2 is the last line of defence; the store checks the same rules inside the
transaction and answers `409 item_busy`.

Removing is allowed only while the row is `reserved`. Once it is `out`, it must be
returned or written off first.

**Taking items out (`mode=out`).** Only an `active` event, a `reserved` row and an
item still `status='available'` (otherwise `409 item_not_available`). The scan
takes the **full reserved qty** in one step (decision Q51); there is no partial
checkout. In one transaction:

- `items.qty -= qty` (must still be enough; otherwise `409 no_qty`);
- `items.status = 'in_use'`, `items.held_by = events.name`;
- row `state = 'out'`, `checked_out_at/by = now/actor`;
- audit `event_out` with the event name and qty.

A repeat scan of an `out` row is a successful no-op (`200 {already: true}`), not a
second decrement and not another audit row.

**Checking (`mode=check`).** A check is a presence log, not an inventory movement.
`POST /events/:id/check/start` stamps `events.check_started_at = now`, beginning a
new round. On the scan page, **Check progress** is:

```
out rows whose last_checked_at >= check_started_at  /  all out rows
```

With no round started, every `out` row is shown as unchecked and the page offers
**Start check**. Scanning an `out` row sets `last_checked_at/by = now/actor` and
clears its missing flag; if the flag was set, that check also writes `event_found`
(the only audit row a check can produce). A normal check is **not** audited per
scan: the round timestamp and the row timestamps are the record. The page keeps the
camera running and updates the row in place, so a person can walk the shelf and scan
everything without reloading.

**Missing.** `POST /events/:id/items/:code/missing` toggles `missing` on an `out`
row (`{missing: true|false}`), writing `event_missing` or `event_found`; setting
the same value is a no-op. It is a flag, not a status change: the item stays `out`
and `in_use`. A later check or return clears it. Missing items block close like any
other `out` row; resolve them by finding the item or writing it off.

**Returning (`mode=return`).** Only an `active` event and an `out` row. In one
transaction:

- `items.qty += qty` (clamped to 100000);
- `items.location = original_location` **unconditionally** — the event promised to
  put it back;
- `items.status = original_status` **only while the item is still `in_use`**, so a
  manual `broken` or `missing` is not overwritten;
- `items.held_by = original_held_by` **only while it still equals the event name**,
  so a manual reassignment survives;
- row `state = 'returned'`, `returned_at/by`, `return_channel = 'web'|'api'`,
  missing cleared (the `event_return` details record whether it was);
- audit `event_return` with the event name, qty, restored location and whether it
  cleared a missing flag.

A repeat return is `200 {already: true}`. The original status is normally
`available`; restoring it is what makes the item lendable again.

**Lost.** Admin only, `active` + `out`. In one transaction: row `state = 'lost'`,
`lost_at/by`; `items.status = 'missing'`; `held_by` cleared when it is still the
event name; the qty stays decremented (the units are gone). Audit `event_lost`.
`lost` is terminal for that event and does not block close. If the item reappears,
an admin edits the item normally (status and qty); it can join a later event.

**Item page.** While a row is `reserved` or `out`, the item page shows an **Event**
panel (name, state, qty, original location) and hides the loan panel (§8.3). A
`returned`, `released` or `lost` row is history and does not block by itself; a
`lost` item is still `missing` until an admin recovers it.

**Scan page (`/events/:id/scan?mode=out|check|return`).** One page, three verbs,
active events only. It shows the event name, the relevant rows and the progress
count. The camera uses the same decoder as `/add` (§8.9), but a read does not
navigate: it posts the code to `POST /events/:id/scan` and keeps scanning. The page
also has a typed-code form that works with JavaScript off. A successful HTML post
redirects back with `?flash=out|returned|checked|already`; the JS path sends
`Accept: application/json` and receives
`{ok, code, state, already, counts, item}`. A code that is not in this event is
`409 not_in_event`; an unknown sticker is `404`. The client debounces the same code
for two seconds so a sticker in front of the lens does not produce a burst of
requests. `lost` is not on this page: it is a deliberate admin write-off on the
event detail.

**Validation.** `name` is required, ≤200; `place` ≤200; `notes` ≤4000;
`starts_at`/`ends_at` are required; the web form sends `datetime-local` values
parsed as `America/La_Paz` wall time, the API sends ISO 8601, and both are stored
as ISO UTC; `ends_at` must be after `starts_at`. A bad range is a `422` with
`event.err.range`; a missing name is a `422` with `event.err.name_required`.
`state` in the list is one of `planned|active|closed|cancelled|all`; `q` is ≤100.
The store does every event mutation in one `BEGIN`/`COMMIT`; the partial unique
index turns a race for the same item into `409 item_busy`.

### 8.15 Members (the tablet's people)

The kiosk lends to a person, not to a typed string. `members` is the set of
people who have completed an OIDC login on this server.

**Written on login, read by the tablet.** After `oidc.exchange()` succeeds and
before the session cookie is issued (§8.7), the callback upserts one row:

- `sub` — the OIDC subject, the key. It is never sent over the API.
- `username` — `preferred_username`, or `""` when the IdP has none.
- `display_name` — the first of `name`, `preferred_username`, `email`, `sub`,
  trimmed and capped at 100 characters. This is what the tablet shows and what
  the loan's `borrower` records.
- `last_login_at` — now, on every login; `created_at`/`updated_at` as usual.

If the upsert throws, the error is logged as `member.upsert_failed` and the login
proceeds: a broken directory must never lock anybody out.

**Can borrow.** A member may borrow while their last login is younger than 30
days: `Date.parse(last_login_at) > now - 30*24*3600*1000`. Exactly 30 days is
already stale. The window exists so a tablet cannot lend to somebody who left, and
it is refreshed by simply signing in again.

**`GET /api/v1/members`** — `q` (optional, case-insensitive substring over
`display_name` and `username`, ≤100), `page` (1-based, default 1), `per_page`
(1..200, default 50). Sorted by `display_name COLLATE NOCASE`, then `id`. Answer:

```json
{"members": [{"id": 7, "display_name": "Ana Pérez", "username": "ana",
              "can_borrow": true, "last_login_at": "2026-11-30T10:00:00.000Z"}],
 "page": 1, "per_page": 50, "total": 1, "pages": 1}
```

No `sub`, no email, no groups: the directory is a picker, not an identity dump.
`kiosk` and `write` tokens may call it; `read` tokens and plain members get `403`.

**The loan.** `POST /api/v1/items/:code/leases` with `member_id` stores the id on
the row and the member's `display_name` as `borrower` (still denormalised, so a
rename does not rewrite history). `member_id` is optional for a `write` token or
an admin session — the web keeps its typed names — and required for a kiosk token.
The audit `lease` entry carries `member_id` too.

Out of scope for v1: admin CRUD over members, photos, per-member history,
reservations and partial returns. The admin token page lists nothing about
members; the tablet is the only reader.

### 8.16 Audit (`/audit`)

`items_audit` (§6.2) is written by `store.js` alongside every change; this page is
its reader. Admin only (`member` in the route table), never exposed by the JSON
API, no new migration.

**`GET /audit`** — newest first (`at DESC, id DESC`), 50 per page.

- `q` (≤100) is a case-insensitive substring over the sticker code, the item's
  current name, the actor, and the `before`/`after` JSON, so "Shelf 9" or a
  borrower finds the rows that mention it.
- `action` is one of the actions below; anything else is ignored. The two filters
  combine.
- The page shows a six-column table: **When**, **Item**, **State now**, **Change**,
  **By**, **Details**. On a phone the table collapses into the usual cards
  (`data-label` per cell, §8.10).
- **Item** is the current name (or the pretty code when the item is gone) linked to
  `/r/<current code>`, plus the pretty code. Rows written under a retired sticker
  are mapped through `code_history` to the same item, so a rebind leaves one trail.
- **State now** is read from the joined `items` row, not from the snapshot: the
  current status badge, `×qty` when it is not 1, the location, or `deleted` when
  the item is soft-deleted. This is the "state" of the thing, not the state at the
  time of the change.
- **By** is `members.display_name` for a member actor, the token name for
  `token:<id>`, and the raw actor otherwise.
- **Details** depends on the action and never trusts the JSON blindly (a corrupt
  snapshot renders nothing rather than breaking the page):

| Action | Details |
|---|---|
| `register` | category, location, status, qty, for sale, lendable, notes from `after` |
| `update`, `bulk_update` | every key in `after` as old → new (values equal in both snapshots are omitted) |
| `status` | old → new status badges |
| `qty` | old → new qty, or the `delta` when there was no old row |
| `delete`, `restore` | status, qty, location, category from `before` |
| `rebind` | old code → new code, both pretty-printed |
| `photo_add`, `photo_remove` | the photo name (`photo_add` also stores the new position) |
| `photo_replace` | the old → new photo name |
| `photo_move` | the photo name and its old → new 1-based position |
| `lease`, `lease_return` | borrower, qty, due time and channel (lease) or borrower and qty (return) |
| `event_out` | event name, qty taken out |
| `event_return` | event name, qty returned, restored location, and whether it cleared a missing flag |
| `event_missing`, `event_found` | event name and qty (the flag is set or cleared) |
| `event_lost` | event name, qty written off, and that the item became `missing` |

- Empty inputs mean "unchanged"; the action filter is applied in SQL, not by
  hiding rendered rows. Pagination links keep `q` and `action`.
- Event actions carry `event_id` and `event_name` in the `after` snapshot so a
  cancelled event still explains itself. Normal checklist scans are not audit rows:
  `check_started_at` and `last_checked_at` are the presence record, and auditing
  every scan would bury the inventory changes. Clearing a missing flag is the one
  exception: it writes `event_found`.

**The item page** (§8.3) shows the same details for the item's last 20 rows inside
an **Audit** panel, admin only. Rows match every code the item ever had: the
current `items.code` plus `code_history` for retired stickers.

`store.listAudit({ q, action, limit, offset, count })` and
`store.auditOfItem(itemId, limit)` are the read side; the route only parses and
validates the inputs. There is no write path here: the audit log is append-only
from the user's point of view.

---

## 9. i18n

### 9.1 Language resolution (per request)

```
1. cookie `lang` ∈ {en, es}              → use it
2. Accept-Language, first language tag matching /^es\b/i → es
3. anything else                          → en
```

Cookie set by `GET /lang/:lang`, `Path=/; Max-Age=31536000; SameSite=Lax`.
No `lang` query parameter anywhere (keeps `/r/<code>` short). Data (names,
locations, notes) is user text and is never translated. Dates: `Intl.DateTimeFormat`
with the active language for display only.

### 9.2 Key set

All UI strings live in `i18n.js` as `{ key: { en, es } }`. Keys are grouped by
prefix. **The complete v1 key list** (the implementer must not invent keys outside
this list — extend the list first, in the spec, if a page needs a new string):

```
app.title, app.subtitle
nav.home, nav.print, nav.login, nav.logout, nav.ui_lang, nav.export, nav.add,
nav.tokens, nav.leases, nav.events, nav.audit, nav.menu, nav.cat.inventory,
nav.cat.activity, nav.cat.admin
auth.login_cta, auth.must_login, auth.must_login_detail, auth.denied,
auth.callback_error
scan.public_title, scan.not_found, scan.not_found_detail, scan.revoked,
scan.deleted, scan.reused, scan.unclaimed_prompt, scan.claim_cta
add.title, add.subtitle, add.camera_hint, add.camera_start, add.camera_stop,
add.camera_denied, add.unsupported, add.scanning, add.not_ours, add.manual,
add.continue, add.https_hint
item.name, item.category, item.model, item.serial, item.location, item.status,
item.held_by, item.thanks_to, item.for_sale, item.for_sale_yes, item.qty, item.notes,
item.created, item.updated, item.photo, item.leaseable, item.leaseable_yes
photo.none, photo.add, photo.add_more, photo.delete, photo.missing, photo.replace,
photo.upload, photo.hint, photo.main, photo.make_main, photo.move_left,
photo.move_right
crop.rotate, crop.whole, crop.apply, crop.cancel
item.status.available, item.status.in_use, item.status.broken, item.status.missing
form.field_required, form.register, form.save, form.cancel, form.notes_placeholder,
form.qty_mode, form.qty_mode.count, form.qty_mode.bin
form.name_placeholder, form.model_placeholder, form.serial_placeholder,
form.held_by_placeholder, form.thanks_to_placeholder, form.location_placeholder,
form.category_placeholder
action.edit, action.set_status, action.qty_plus, action.qty_minus, action.qty_set,
action.rebind, action.rebind_confirm, action.rebind_new_code, action.delete,
action.delete_confirm, action.restore, action.new_with_new_code, action.photo_saved,
action.photo_removed, action.photo_replaced, action.photo_moved
list.title, list.search_placeholder, list.filter_category, list.filter_status,
list.filter_all, list.clean, list.empty, list.empty_member, list.empty_public,
list.range, list.prev,
list.next, list.scan_hint, list.anon_title, list.anon_detail,
list.photo_placeholder, list.show_photos, list.hide_photos
bulk.title, bulk.hint, bulk.unchanged, bulk.select_all, bulk.pick, bulk.sale_yes,
bulk.sale_no, bulk.apply, bulk.none, bulk.no_fields, bulk.done
codes.title, codes.count, codes.generate, codes.view, codes.print, codes.new_sheet,
codes.download_svg, codes.download_sticker, codes.sticker_text
err.csrf, err.rate_limited, err.code_taken, err.code_invalid, err.field_required,
err.qty_range, err.not_found, err.range, err.forbidden, err.internal,
err.bad_photo, err.photo_replace_one, err.photo_too_big, err.photo_limit,
err.bad_move
tokens.title, tokens.intro, tokens.auth_hint, tokens.docs, tokens.create,
tokens.name, tokens.name_hint, tokens.scope, tokens.scope_read,
tokens.scope_write, tokens.create_submit, tokens.created, tokens.created_hint,
tokens.copy, tokens.copied, tokens.list, tokens.empty, tokens.col_name,
tokens.col_prefix, tokens.col_scope, tokens.col_created, tokens.col_used,
tokens.never_used, tokens.revoked_at, tokens.revoke, tokens.revoked_flash,
tokens.readonly, tokens.scope_kiosk, tokens.scope_kiosk_hint,
tokens.setup_title, tokens.setup_hint, tokens.setup_warning, tokens.setup_text
leases.title, leases.intro, leases.filter_open, leases.filter_overdue,
leases.filter_closed, leases.filter_all, leases.search, leases.empty,
leases.overdue_count, leases.col_item, leases.col_borrower, leases.col_qty,
leases.col_started, leases.col_due, leases.col_returned, leases.col_channel,
leases.overdue, leases.channel_web, leases.channel_kiosk, leases.channel_api,
leases.return, leases.pager
lease.start, lease.borrower, lease.borrower_hint, lease.duration, lease.hours_1,
lease.hours_4, lease.hours_24, lease.hours_168, lease.hours_custom, lease.qty,
lease.submit, lease.started_flash, lease.returned_flash, lease.not_allowed,
lease.not_leaseable, lease.held, lease.held_to, lease.history, lease.returned_to,
lease.err.not_leaseable, lease.err.no_qty, lease.err.qty_range,
lease.err.hours_range, lease.err.borrower_required, lease.err.already_returned
audit.title, audit.intro, audit.search, audit.filter_action, audit.filter_all,
audit.empty, audit.col_when, audit.col_item, audit.col_state, audit.col_action,
audit.col_actor, audit.col_details, audit.pager, audit.deleted, audit.history,
audit.history_intro, audit.no_history, audit.yes, audit.no, audit.empty_value,
audit.no_changes, audit.photo, audit.sticker, audit.position,
audit.action.register,
audit.action.update, audit.action.bulk_update, audit.action.status,
audit.action.qty, audit.action.photo_add, audit.action.photo_replace,
audit.action.photo_remove, audit.action.photo_move, audit.action.delete,
audit.action.restore,
audit.action.rebind, audit.action.lease, audit.action.lease_return,
audit.action.event_out, audit.action.event_return, audit.action.event_missing,
audit.action.event_found, audit.action.event_lost
events.title, events.intro, events.new, events.search, events.search_placeholder,
events.filter_state, events.filter_all, events.filter_planned,
events.filter_active, events.filter_closed, events.filter_cancelled,
events.empty, events.col_name, events.col_when, events.col_place,
events.col_state, events.col_items, events.col_missing, events.pager
event.new_title, event.edit_title, event.name, event.place, event.starts,
event.ends, event.notes, event.when, event.counts, event.check_progress,
event.items, event.no_items, event.add_item, event.add_code, event.add_qty,
event.add_submit, event.remove, event.edit, event.start, event.close,
event.cancel, event.start_confirm, event.close_confirm, event.cancel_confirm,
event.remove_confirm, event.lost_confirm, event.close_blocked,
event.check_start, event.check_started, event.check_hint,
event.scan_out, event.scan_check, event.scan_return, event.scan_title,
event.scan_hint, event.scan_pending, event.scan_checked, event.scan_already,
event.typed_code, event.typed_submit, event.last_check, event.never_checked,
event.mark_missing, event.mark_found, event.mark_lost, event.lost_hint,
event.item_held, event.item_reserved, event.item_out,
event.col_item, event.col_qty, event.col_state, event.col_last_check,
event.col_actions
event.flash.created, event.flash.updated, event.flash.started,
event.flash.closed, event.flash.cancelled, event.flash.item_added,
event.flash.item_removed, event.flash.check_started, event.flash.out,
event.flash.returned, event.flash.checked, event.flash.missing,
event.flash.found, event.flash.lost
event.state.planned, event.state.active, event.state.closed,
event.state.cancelled
event.item_state.reserved, event.item_state.out, event.item_state.returned,
event.item_state.released, event.item_state.lost
event.err.name_required, event.err.range, event.err.not_planned,
event.err.not_active, event.err.not_open, event.err.item_busy,
event.err.item_not_available,
event.err.qty_range, event.err.no_qty, event.err.not_in_event,
event.err.not_reserved, event.err.not_out, event.err.event_has_out_items,
event.err.scan_mode

footer.made_by
```

Plural handling: **none**. Use "items: 12" style labels where the number matters,
never "1 item / 2 items", so no pluralization library or rules are needed.

### 9.3 Copy conventions (binding for implementers)

- Tone: terse, neutral, no exclamation marks, no emoji, no marketing ("¡Listo!",
  "Oops!", "🚀" are forbidden). The UI is a tool, not a product page.
- Sentence case for every label, button and heading (`Save item`, not `Save Item`).
- Buttons are verbs or short verb phrases (`Register`, `Edit fields`, `Delete item`).
  Confirm buttons restate the action (`Delete`, `Revoke and print new sticker`).
- English strings in `i18n.js` are the source of truth for meaning; Spanish must be
  a faithful translation, not a paraphrase. Latin American Spanish, neutral.
- No string is ever assembled from fragments; every message is a complete sentence
  with placeholders written as `{name}` and substituted literally.
- Errors say what happened and what to do, in one line (`This sticker is not
  registered yet. Log in to register it.`).

### 9.3b Production payment order (read before the first sticker)

`CODE_SECRET`, `PUBLIC_ORIGIN` and the hostname are **effectively permanent** once
stickers exist:

1. Choose the final hostname and `PUBLIC_ORIGIN` (e.g. `https://cosas.<domain>`,
   no trailing slash, HTTPS in prod).
2. Generate and vault `CODE_SECRET` (≥32 random bytes). Rotating it or losing it
   kills every sticker ever printed; the only recovery is to re-scan each item's
   page and `rebind` it to a fresh sticker, by hand.
3. Only then print sheets. Re-printing the **same** `(start, n)` range in the same
   UTC month reproduces identical codes; in a different month the `MM` field
   changes, so codes differ even for the same `start`.

### 9.4 Untranslatable values

The `status` enum values are stored as the English slugs above and rendered with
the `item.status.*` keys. Search/filters for status use the slug internally.


### 9.5 Error pages

All errors render the same shell as every other page (nav + footer + language), a
single translated message and a `Back` link (`/`). Status codes and keys:

| Situation | Status | Key |
|---|---|---|
| Unknown/invalid sticker | 404 | `scan.not_found` (+ detail) |
| Soft-deleted item | 410 | `scan.deleted` |
| Revoked (forgotten) code | 410 | `scan.revoked` |
| Live item whose code was retired before (hint on the item page) | 200 | `scan.reused` |
| `n`/`start` out of range | 422 | `err.range` |
| Valid session, role not `admin` | 403 | `err.forbidden` |
| Missing/invalid `_csrf` | 403 | `err.csrf` |
| Not found outside `/r/*` (unknown route, traversal) | 404 | `err.not_found` |
| Rate limited | 429 | `err.rate_limited` |
| Validation failure | 422 | per-field keys (`err.field_required`, `err.qty_range`) |
| Code claimed meanwhile | 409 | `err.code_taken` |
| Session expired mid-action | 403 | `err.csrf` (no login redirect; relogin is a link on the error page) |
| Unhandled exception | 500 | `err.internal` |

Never render a stack trace or SQL text to the browser; log it with `LOG_LEVEL=debug`
and the request id.

---

## 9.6 URL scheme quick reference

```
/                         list (q, category, status, page, photos=1|0)
/login                    start OIDC (next=)
/oidc/callback            OIDC callback
/logout                   POST only
/lang/en | /lang/es       set language cookie
/r/:code                  scan landing (register OR item view+actions)
/r/:code/photo            POST, attach one more photo
/r/:code/photo/:id/delete POST, delete one photo
/r/:code/photo/:id/replace POST, replace a missing photo's file (same id)
/r/:code/photo/:id/move    POST, reorder one photo (dir=left|right|main, §8.8)
/add                      phone add page (camera scanner, ?code= redirect)
/items/new                POST, create item with a fresh code
/codes                    print sheet (?n=)
/codes/svg                SVG download of the sheet
/export.csv               CSV export
/leases                   admin loan book (?state=open|overdue|closed|all, q)
/events                   event list; POST creates (admin)
/events/new               admin new-event form
/events/:id               event detail (any signed-in person)
/events/:id/edit          admin edit form, POST updates (planned only)
/events/:id/start|close|cancel POST, admin lifecycle
/events/:id/check/start   POST, start a checklist round (any signed-in person)
/events/:id/items         POST, add an item by code (admin)
/events/:id/items/:code/remove|missing|lost POST
/events/:id/scan          checklist GET, POST one code (?mode=out|check|return)
/audit                    admin audit log (?q=, action=, page=, §8.16)
/r/:code/lease            POST, start a loan (any signed-in person, §8.14)
/lease/:id/return         POST, close a loan (admin on the web, tablet over the API)
/photo/:code/:id          one photo's bytes (member)
/manifest.webmanifest     PWA manifest
/sw.js                    service worker (root scope)
/healthz                  liveness
/static/*                 app.css, app.js, scan.js, icons
/vendor/jsQR.js           browser build of the jsqr dependency
/vendor/cropper.js        browser build of the cropperjs dependency
/vendor/cropper.css       cropperjs stylesheet
/admin/tokens             admin-only API token page (§8.13)
/api/v1/*                 JSON API (§8.12): a tree of its own, never HTML
```

Reserved (404): `/i`, `/admin` below the pages above, anything else not listed.
An unknown path under `/api/v1` is a JSON `404` with the error envelope of
§8.12, not the HTML page.

## 10. Configuration, deployment, operations

### 10.1 Environment variables (all required unless marked)

| Var | Example | Notes |
|---|---|---|
| `PORT` | `8080` | |
| `PUBLIC_ORIGIN` | `https://cosas.hacklab.example` | no trailing slash. Drives QR URLs, redirect URI, cookie `Secure`. |
| `DB_PATH` | `/data/cosas.db` | inside the container |
| `PHOTO_DIR` | *(optional)* | where §8.8 image files live when S3 is not configured; defaults to `dirname(DB_PATH)/photos`. `compose.yaml` sets `/photos` and bind-mounts `${PHOTO_HOST_DIR:-./photos}` there, so the database and the images can be backed up on separate schedules. A **container** path: relative values resolve against the working directory (`./photos` = `/app/photos`, outside the mount), and both resolved paths are logged at boot |
| `S3_BUCKET` | *(optional)* | set it to store §8.8 photos in an S3-compatible bucket instead of `PHOTO_DIR`. The bucket stays private and the app streams the bytes unless `S3_PUBLIC_URL` is also set. Unset = disk backend |
| `S3_ENDPOINT` | *(optional)* | absolute `http(s)` URL of a self-hosted S3 (MinIO, Garage, Ceph RGW), e.g. `https://s3.example.org`. For Garage this is the **S3 API** endpoint (port 3900 behind TLS), not the public web endpoint. Defaults to AWS `https://s3.<region>.amazonaws.com`. An endpoint also flips the default of `S3_FORCE_PATH_STYLE` to `1` |
| `S3_REGION` | *(optional)* | signing region, default `us-east-1`; must match the bucket's region on AWS |
| `S3_ACCESS_KEY_ID` | *(required with `S3_BUCKET`)* | access key |
| `S3_SECRET_ACCESS_KEY` | *(required with `S3_BUCKET`)* | secret key |
| `S3_SESSION_TOKEN` | *(optional)* | temporary-credential token; sent as `x-amz-security-token` |
| `S3_PREFIX` | *(optional)* | object key prefix, default `photos/`; leading slashes are dropped and a trailing slash is added. GC only looks under this prefix |
| `S3_FORCE_PATH_STYLE` | *(optional)* | `1` = `endpoint/bucket/key`, `0` = `bucket.endpoint/key`. Default `1` when `S3_ENDPOINT` is set, else `0` |
| `S3_PUBLIC_URL` | *(optional)* | base URL that publicly serves the bucket (Garage's web endpoint, a bucket website, or a CDN), e.g. `https://cdn.example.org`. Photos are linked as `<S3_PUBLIC_URL>/<S3_PREFIX><name>` in the item/list pages and the API; the app stops proxying those bytes. Requires a public bucket/website and bypasses the app's auth and cache. Unset = private bucket + app-proxied `/photo` URLs |
| `SESSION_SECRET` | `<openssl rand -base64 48>` | |
| `CODE_SECRET` | `<openssl rand -base64 48>` | **must never change** or all printed stickers die (codes are HMAC'd with it) |
| `OIDC_DISCOVERY_URL` | `https://idm.hacklab.example/oauth2/openid/cosas/.well-known/openid-configuration` | exact per-client URL |
| `OIDC_CLIENT_ID` | `cosas` | |
| `OIDC_CLIENT_SECRET` | `<from kanidm>` | secret auth (confidential client) |
| `OIDC_SCOPES` | `openid profile groups_name` (default) | space-separated; must include a groups scope (`groups_name`, `groups` or `groups_spn`) or the token carries no group list |
| `OIDC_ADMIN_GROUP` | *(unset)* | optional Kanidm group whose members may write (§4.1/§5.3), bare name like `cosas_admin`; works with the `groups`, `groups_name` and `groups_spn` scopes. Unset = anyone the IdP lets in is an admin |
| `OIDC_APP_CLIENT_ID` | `r00thouse` | public Kanidm client used by the Android app; its access tokens are introspected, not trusted as `cosas_` tokens |
| `OIDC_APP_ISSUER` | *(unset)* | exact per-client issuer, e.g. `https://idm.<domain>/oauth2/openid/r00thouse`; strongly recommended so a token from another client cannot pass |
| `OIDC_APP_READ_SCOPE` | `cosas_read` | Kanidm scope mapped to `role=member, scope=read` |
| `OIDC_APP_ADMIN_SCOPE` | `cosas_admin` | Kanidm supplemental scope mapped to `role=admin, scope=write` |
| `OIDC_APP_INTROSPECTION_URL` | *(discovered)* | optional override; otherwise the discovery document's `introspection_endpoint` |
| `TRUST_PROXY` | `0` / `1` | `1` → trust `X-Forwarded-For` and `X-Forwarded-Proto` |
| `API_CORS_ORIGINS` | *(optional)* | comma-separated origins (or `*`) allowed to call `/api/v1` from a browser. Unset = no CORS headers, same-origin only (§8.12). |
| `LOG_LEVEL` | `info` | `debug` in dev |
| `SKIP_DISCOVERY_CHECK` | *(unset)* | optional. `1` skips the boot-time discovery fetch (tests only) |

Switching an existing install to S3: set the `S3_*` values, stop the app, run
`npm run migrate-storage -- --to s3 --verify --delete-source` (or inside the image,
`docker compose run --rm app node tools/migrate-storage.js --to s3 --verify`), then
start it. `--to disk` moves back the other way. The tool copies only names referenced
by `item_photos` and never deletes a source object until every copy verified.

The app must **refuse to start** (exit 1 with a clear message) if `CODE_SECRET` or
`SESSION_SECRET` is shorter than 32 bytes, if the directory of `DB_PATH` is unwritable, or
if discovery cannot be fetched at boot (unless `SKIP_DISCOVERY_CHECK=1`, used by tests).

### 10.2 Compose

**`compose.yaml` (production, app only):**

```yaml
services:
  app:
    build: .
    image: hacklab-cosas:1.0
    restart: unless-stopped
    env_file: .env
    environment:
      PORT: ${PORT:-8080}
      DB_PATH: ${DB_PATH:-/data/cosas.db}
      PHOTO_DIR: ${PHOTO_DIR:-/photos}
      TRUST_PROXY: "${TRUST_PROXY:-1}"
    volumes:
      - ${DB_DIR:-./data}:/data
      - ${PHOTO_HOST_DIR:-./photos}:/photos
    ports:
      - "${PORT:-8080}:${PORT:-8080}"   # all interfaces; firewall it (see below)
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:${PORT:-8080}/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
```

The published port is bound to **every interface** on purpose: nginx is not
necessarily on the same host (or the same network namespace), so a loopback-only
publish would make `proxy_pass http://127.0.0.1:8080` impossible from anywhere else.
The cost is that the app is directly reachable, and with `TRUST_PROXY=1` it believes
`X-Forwarded-For` — a client that can reach the port can spoof its own address and
walk around the `/r/*` rate limiter. So the port must be firewalled to the proxy:
`ufw allow from <nginx address> to any port 8080 proto tcp` (or the equivalent), and
`TRUST_PROXY=0` if the app is ever published without a proxy in front.

**`.env` wins.** Compose reads `.env` for `${…}` interpolation *and* hands the whole
file to the container via `env_file`, but `env_file` loses to a literal `environment:`
value — so each knob is written as `${NAME:-default}`. That is why everything
operator-tunable (`PORT`, `DB_PATH`, `PHOTO_DIR`, `TRUST_PROXY`, `DB_DIR`,
`PHOTO_HOST_DIR`) is interpolated, and why nothing in `environment:` is a bare
constant: a bare constant would silently ignore `.env` (SPEC §10.1). Changing `PORT`
moves the listener, the published port and the healthcheck together; nginx's
`proxy_pass` has to follow it.

Note the two different names for photos: `PHOTO_DIR` is the path *inside* the
container (`/photos`, what the app writes to), `PHOTO_HOST_DIR` is the host directory
bind-mounted there — one name cannot be both without the risk of the app writing into
the image layer.

Both `DB_DIR` and `PHOTO_HOST_DIR` must be writable by **uid 1000** (the image's
`node` user);
compose creates a missing host directory as root, so `mkdir -p data photos &&
sudo chown 1000:1000 data photos` once is enough, and a wrong owner shows up as
`EACCES` in the logs on the first photo upload.

**Deployment behind the existing nginx** (one block, documented in README). Because
this block **overwrites** XFF, the app only ever sees one entry, so the §5.4 "last
entry" rule is trivially satisfied:

```nginx
location / {
  proxy_pass http://127.0.0.1:8080;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;   # overwrite: never trust client-supplied XFF
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

**Local development: no container.** `./dev.sh` starts two plain Node processes —
the mock IdP (`tools/mock-idp/server.js`, port 9010) and the app
(`node --watch server.js`, port 8080) — writes their environment to `.dev/env`
(gitignored, dev secrets only) and their logs and pid files to `.dev/`. The dev
database is `dev-data/cosas.dev.db` and photos go to `dev-data/photos`.

```
PORT=8080
PUBLIC_ORIGIN=http://localhost:8080
DB_PATH=dev-data/cosas.dev.db
PHOTO_DIR=dev-data/photos
TRUST_PROXY=0
OIDC_DISCOVERY_URL=http://localhost:9010/oauth2/openid/cosas/.well-known/openid-configuration
OIDC_ISSUER=http://localhost:9010/oauth2/openid/cosas
OIDC_CLIENT_ID=cosas
OIDC_CLIENT_SECRET=dev-client-secret
OIDC_ADMIN_GROUP=
SESSION_SECRET=dev-session-secret-that-is-long-enough-000000
CODE_SECRET=dev-code-secret-that-is-long-enough-0000000
LOG_LEVEL=debug
```

`OIDC_ADMIN_GROUP` is written from the environment, so
`OIDC_ADMIN_GROUP=cosas_admin ./dev.sh up` exercises the read-only split locally (the
mock sends `cosas_admin` or `inventory_users`). Both mock URLs are `localhost:9010`,
because the app and the IdP share a host; in
containers the app reached the IdP by service name instead. Nothing is built: a
server-side edit restarts `node --watch`, and `public/*` changes are served from
disk and need only a browser reload. `./dev.sh down` stops both processes (they are
started with `setsid`, so the whole process group goes, including the watcher's
child).

There is no `compose.dev.yaml` and no mock-IdP image: the mock is one dependency-free
Node file, so putting it in a container only slowed the loop down.

Run: `./dev.sh` (or `npm run dev` plus `npm run mock-idp` in two shells after the
first `./dev.sh up` has written `.dev/env`).
Test guide: [`TESTING.md`](TESTING.md).

### 10.3 Redirect `next` validation

`?next=` is accepted only if it starts with `/` and not `//`, and contains only
`[A-Za-z0-9/_.?=&%-]` and its path starts with `/r/` or is exactly `/`. Anything
else is dropped silently and the redirect goes to `/`. This prevents open redirects
onto the login flow.

### 10.4 Persistence, backup, reset

- **Everything the app needs lives in this directory**: `./data/cosas.db`,
  `./photos/` and `.env` (plus the code). Nothing is written outside it — no named
  Docker volumes, no paths in `$HOME`, no log files. So `cp -a` (or `tar`) of the
  checked-out directory, minus `node_modules/`, is a complete backup, and restoring
  it on another machine is "copy it back, `docker compose up -d --build`".
- The DB is one file. Hot backup from the host:
  `sqlite3 data/cosas.db ".backup 'data/backup-$(date +%F).db'"`
  (the app is the single writer, so `.backup` is consistent). Copy `photos/` in the
  same breath: rows and image files are only meaningful together.
- `CODE_SECRET` goes into the password manager *first*, before the first sticker.
  A lost `CODE_SECRET` means every printed sticker is dead (recoverable only by
  re-scanning and manually rebinding each item).
- Reset in dev: `./dev.sh reset` (or `rm -rf dev-data/ && ./dev.sh up`). No reset
  endpoint, by decision.
- Migrations run automatically at boot; a failed migration exits non-zero and the
  container stays down (Compose `restart: unless-stopped` + failure is visible).

### 10.5 Dockerfile (intentionally trivial)

```dockerfile
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
# Every module by glob: an explicit list silently drops the next new file
# (assets.js was missing from an earlier list, and the image would not boot).
COPY *.js ./
COPY db ./db
COPY public ./public
COPY tools/gen-codes.js ./tools/
RUN mkdir -p /data /photos && chown -R node:node /app /data /photos
USER node
EXPOSE 8080
CMD ["node", "server.js"]
```

The image installs exactly the three runtime dependencies from the lockfile and
nothing else (no devDependencies exist). `.dockerignore`: `.git`, `dev-data`, `data`, `photos`,
`node_modules`, `*.db`, `.env*`, `SPEC-*.md`, `codes.txt`, `tools/mock-idp`,
`tools/test`. The dev mock IdP (`tools/mock-idp/`) is **not** copied into the app
image.

---

## 11. Dev OIDC mock (`tools/mock-idp/`)

A throwaway Node server (built-ins only) that mimics the parts of Kanidm the app
uses. It is **test/dev only** and must never be deployed.

- `GET /oauth2/openid/cosas/.well-known/openid-configuration` → a discovery doc
  whose `issuer` is `http://mock-idp:9010/oauth2/openid/cosas` (env-overridable via
  `MOCK_PUBLIC_URL`) and whose endpoints match Kanidm's shapes:
  `authorization_endpoint`, `token_endpoint` (`/oauth2/token`),
  `jwks_uri` (`.../public_key.jwk`), `userinfo_endpoint`.
- `GET <authorization_endpoint from the discovery doc>` → the mock serves the
  `authorization_endpoint` it advertises (`.../ui/oauth2`). **No form to fill in**: it
  immediately generates a code, stores `{code, challenge, redirect_uri, created}` in
  memory with a 60 s TTL, and answers with a one-line interstitial page that
  auto-continues (link + `location.replace`) to `redirect_uri?code=…&state=…` —
  jsdom-less scripts wait for that 200 rather than for a 302. The identity is fixed:
  `sub = "mock-user-uuid-00001"`, `preferred_username = "mockadmin"`.
  Query params `?as=denied` and `?as=error` simulate Kanidm refusing/erroring.
- `POST /oauth2/token` → validates **HTTP Basic** (`cosas:dev-client-secret`),
  `code_verifier` against the stored `challenge` (S256 only), single-use codes.
  Returns `{access_token, token_type:"Bearer", expires_in, id_token, scope}`.
- `GET /oauth2/openid/cosas/public_key.jwk` → an ES256 JWK generated at boot
  (P-256 keypair in memory; a fresh key on every restart is fine and exercises the
  app's JWKS refresh).
- **Must** enforce PKCE: a wrong verifier → `400 {"error":"invalid_grant"}`. This
  is what proves the app really does PKCE.
- `MOCK_MODE=wrong-secret` → token endpoint returns 401, so tests can prove the
  app fails safe.

The mock has no Dockerfile and no dependencies: `./dev.sh` runs it with
`node tools/mock-idp/server.js` (or `npm run mock-idp`), listening on `:9010`.

---

## 12. Acceptance checklist (runnable by a person, no code review required)

Environment: `./dev.sh` (starts the app with `node --watch` and the mock IdP on
`:9010`; no image build), then `http://localhost:8080`. The scriptable subset is
`./dev.sh test`;
[`TESTING.md`](TESTING.md) is the human guide. Every step is numbered so a report can say "12.7 pass".

0. **Static checks**: `node -e "console.log(Object.keys(require('./package.json').dependencies))"`
   prints exactly `["jsqr", "qrcode-generator"]`; `npm ls --omit=dev` is clean;
   `git ls-files public/` contains no QR library copy (both come from `node_modules`);
   `grep -rn "unsafe-inline" public/ views.js server.js` finds nothing.

1. **Boot**: logs show migration `001_init` applied, no `npm install`, the app
   answering (`/healthz` → `ok`). DB file exists at `dev-data/cosas.dev.db` with
   `PRAGMA user_version = 1`.
2. **Anonymous list**: `/` renders the empty state in **English** (browser
   `en-US`), with a login link and no action buttons.
3. **Language**: click the `Español` link (or open `/lang/es`) → the page reloads
   in Spanish and the `lang=es` cookie persists across reloads. A browser sending
   only `Accept-Language: fr` sees English.
4. **Login**: `/login` → mock IdP → back on `/` logged in as `mockadmin`, session
   cookie is `HttpOnly`, `SameSite=Lax`, **no `Secure`** (plain-http dev origin).
5. **PKCE**: with `MOCK_MODE=wrong-secret`, login fails with a translated error and
   no session cookie is set.
6. **Print**: `/codes?n=5` shows 5 stickers; `/codes/svg?n=5` downloads a 5-piece
   SVG. No two codes on a sheet are related and none is sequential — generate a
   second sheet and its codes are all different (they are random, §7.4). `n=44` fits
   exactly one A4 page.
7. **Scan → register**: take a code from the sheet you just printed (lowercase,
   without dashes) and visit `/r/<code>` as an anonymous user → "log in" prompt.
   Log in, revisit → register form; fill name/category, set status `in_use`,
   qty `3`, save → the action sheet view of the item.
8. **Persistence**: `./dev.sh down && ./dev.sh` → the item is still there, still
   bound to the same `/r/<code>`.
9. **Qty ±1**: with JS on, `+1` changes 3 → 4 in place (fetch, no reload). With JS
   off, the same buttons are real `<form method=post>` submissions that also land on
   4 after the redirect back to `/r/:code`.
10. **Rebind**: "Print new sticker" on the item → redirects to `/r/<new>` with the
    sticker panel; the old `/r/<old>` now returns **410 "revoked"**; `/r/<new>` shows
    the same item.
11. **Delete/restore**: delete → `/r/<code>` returns **410 "deleted"**; restore →
    the item is back, same code.
12. **Code tampering**: `/r/2h00000039nydg6e` (one character changed) → **404** with
    the translated "unknown sticker" page; no row is written to `items`
    (`SELECT count(*) FROM items` unchanged).
13. **CSRF**: a `POST /r/<code>/edit` from `curl` **without** the `_csrf` field
    returns **403** and changes nothing; with a valid session and valid `_csrf`, it
    succeeds.
14. **Anonymous privacy**: while logged out, `/r/<code>` shows **no** serial, model,
    `held_by` or notes in the HTML source (`grep` the response), and an anonymous
    `/` lists no model column and matches `q` only against name/category/location.
15. **Rate limit**: 31 rapid `GET /r/<valid code>` from one IP → the last returns
    **429** with `Retry-After`. With the prod nginx block (§10.2, XFF overwritten),
    spoofing `X-Forwarded-For: 1.2.3.4` still counts against the real socket IP.
16. **Search**: items named "Monitor LG" and "Laptop Dell" → searching `mon` shows
    only the monitor; filter `status=in_use` narrows correctly; `q=%` does not
    return everything (LIKE escaping).
17. **Export**: `/export.csv` downloads with all rows and RFC-4180 quoting around
    a notes field containing a comma and newline.
18. **i18n completeness**: every string on every page — including the event list,
    detail, form and checklist — is translated in both `en` and `es` (manually flip
    language on each page); no raw key like `item.notes` is ever visible.
19. **Security headers**: response has CSP, `X-Frame-Options: DENY`,
    `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
20. **Prod-shaped run**: with `PUBLIC_ORIGIN=https://...` the session cookie gains
    `Secure`, the QR URLs (and redirect URI) use `https://` — even though the app
    listens on plain HTTP.
21. **Deleted writes are inert**: after deleting an item, `POST /r/<code>/edit` and
    `POST /r/<code>/rebind` with a valid session + `_csrf` both return **410** and
    change nothing; `POST /r/<code>/restore` succeeds.
22. **Unbound code**: a freshly generated code that was never registered →
    `GET /r/<code>` as a member shows the **register form** (never a 410); as an
    anonymous user it shows the login prompt whose `next` link returns to
    `/r/<code>` after login (§10.3).
23. **Photos**: as a member, register an item with a photo attached → the item page
    shows a thumbnail in the grid; `GET /photo/<code>/<id>` returns it with its real
    content type; `POST /r/<code>/photo` with a second image adds a second thumbnail;
    a 9th is refused with **422** `err.photo_limit`; deleting one thumbnail leaves the
    other; a data URL that is not an image → **422** and nothing changes; uploading to
    a photo id that belongs to another item → **404**.
24. **Add from the phone**: `/add` is member-only (anonymous **403**), the page has a
    `<video>` and a typed-code form, `/add?code=<sticker URL>` redirects to
    `/r/<code>`, and `/add?code=nope` re-renders the scanner with the "unknown
    sticker" error. No code is reserved by visiting the page — stickers stay
    stateless (§8.9).
25. **Mobile layout**: at a 390 px viewport the item list and the event detail are
    card stacks with no horizontal scrolling, every button/nav link is at least
    44 px tall, and the header wraps instead of overflowing. Printing still gives
    4 × 11 stickers per A4 page, and Ctrl+P on `/codes` prints the stickers only (no
    header, nav, buttons, links, footer or hints).
26. **PWA**: `/manifest.webmanifest` parses as JSON with `display: standalone` and
    the 192/512 icons; the browser offers "Install"; `/sw.js` is served from the root
    with a JavaScript content type. With devtools set to offline, reloading a page
    shows the offline message rather than a stale item page, and `/photo/<code>/<id>` and
    `/export.csv` are never answered from the cache.
27. **Camera path**: on a phone over https, `/add` opens the camera and a printed
    sticker is recognised in a couple of seconds, landing on `/r/<code>`. A QR for
    another site shows "not one of our stickers" and scanning continues. Denying the
    camera leaves the typed fallback usable.
28. **Cache invalidation (§8.11)**: `curl -s $APP/ | grep -o 'app.css?v=[0-9a-f]*'`
    shows a hash; that exact URL is served with `cache-control: … immutable`, the bare
    `/static/app.css` is not; `/sw.js` has no `__VERSION__` left and its cache name
    carries the same hash. Touch a byte in `public/app.css`, restart, and both the
    page URL and the worker's cache name change — that is what makes a browser drop
    the previous release.
29. **Several photos at once**: on the register form pick two images, submit, and the
    item opens with two thumbnails (plus any added later). The browser must not post
    the originals: with devtools open, the multipart body carries two `photo_data`
    fields and an empty `photo` part.
30. **Category autocomplete**: typing `mon` into Category on the register form shows
    `monitor` in a tappable list; `ArrowDown` + `Enter` accepts it, `Escape` closes
    it, and typing a brand-new name still creates that category.
31. **Crop (optional)**: picking a photo opens a dialog over the form; drag its
    corners and press `[Crop]` — the preview under the input is the cropped
    rectangle, and the item shows exactly that after saving. `[Use whole photo]`
    keeps the untouched frame, `[Cancel]` skips the file, `[Rotate]` turns it a
    quarter turn. Escape closes with the same effect as Cancel. On a phone the same
    dialog must be reachable with a thumb, with the page dimmed and not scrollable
    behind it.
32. **Staged photo is not lost silently**: pick a photo on the register form (do not
    submit) and click any link, the back button, or reload — the browser asks
    whether to leave ("leave site?" / "¿Abandonar el sitio?"), and `[Cancel]` keeps
    the page with the tile still there and its `photo_data` field intact. Now press
    `[Register]`: the form submits with no question asked. Same on the item page's
    upload panel. With a preview row empty (no tile) no page asks anything.
33. **API (§8.12)**: as an admin open `/admin/tokens`, create a `read` token, and
    copy it from the one-time panel. `curl -s $APP/api/v1/me -H "Authorization:
    Bearer <token>"` names it and says `"scope":"read"`; `curl -s $APP/api/v1/items`
    lists the inventory; `curl -sX POST $APP/api/v1/items/2h000000nf6h9ssf/status
    -H "Authorization: Bearer <token>" -d '{"status":"in_use"}'` is **403**. Create a
    `write` token and repeat: the same write succeeds and the item page shows the new
    status. `curl -s $APP/api/v1/items/ffffffffffffffff` answers JSON `404`, not HTML.
    `curl -s $APP/api/v1/docs` is the Markdown guide and `$APP/api/v1/openapi.json`
    parses as JSON (both also work in the container image). No token → `401` with
    `WWW-Authenticate`. Revoke the token in the page → the same `curl` is **401** at
    once. A member's session on `/admin/tokens` is **403**.
34. **Loans (§8.14)**: as an admin open an item, tick **Can be lent** in the edit
    form and save. As a *member* (mock IdP `/login?as=member`) open `/r/<code>`: the
    loan panel is there with the four duration presets and a borrower field holding
    their name. Start a 4-hour loan of one unit → the page says the loan started, the
    status badge shows **in use**, the shelf count dropped by one, and the member has
    **no** return button. As the admin open `/leases` → the loan is listed under
    **Open**; press **Mark returned** → the item is back to its old count and
    `available`. Try a non-lendable item: no panel, and posting the form by hand
    answers `?lease_err=not_leaseable`; ask for more units than exist →
    `?lease_err=no_qty`. Create a **Tablet (loans only)** token at `/admin/tokens`;
    log in once as the member, then `curl -s $APP/api/v1/members -H "Authorization:
    Bearer <kiosk>"` lists them; `curl -sX POST $APP/api/v1/items/<code>/leases -H
    "Authorization: Bearer <kiosk>" -d '{"member_id":<id>,"hours":2}'` answers `201`
    with `"channel":"kiosk"` and the member's name as `borrower`, and the same token
    gets the open loans of that item from `GET /api/v1/items/<code>/leases` (no
    `history` key) but **403** on `GET /leases`, on `PATCH /items/<code>` and on
    `/tokens`. The same POST with a typed `borrower` instead of `member_id` is **422**
    on the kiosk token. Close the loan with `POST /api/v1/leases/<id>/return` → the
    units are back; repeating it answers **409**. A read token cannot start or close
    a loan (**403**). The header's **Loans** link shows a count badge when a loan is
    past its due time.

35. **Members (§8.15)**: log in once as `member` (mock IdP `/login?as=member`) —
    no visible change, the login just works. Create a **Tablet (loans only)** token:
    the one-time panel also shows a QR of `cosas://setup?v=1&url=…&token=…&kiosk=1`
    and the payload as text, with the credential warning; a `read` or `write` token
    shows no QR. `curl -s "$APP/api/v1/members?q=mock" -H "Authorization: Bearer
    <kiosk>"` answers `{members:[{id, display_name, username, can_borrow,
    last_login_at}], page, per_page, total, pages}` and no `sub` or email;
    `?per_page=1&page=2` pages. The same call with a `read` token is **403**, and so
    is a member's web session. Lend by `member_id` with the tablet token (above);
    sending `member_id` together with a typed `borrower` is **422**, an unknown id is
    **422**, and `member_id` is optional for a `write` token. Set that member's
    `last_login_at` back 30 days (any SQL client); `can_borrow` becomes `false` and
    the POST answers **409** `member_inactive` with nothing taken off the shelf; log
    in again and it works. `GET /api/v1/items/<code>/leases` with an admin session
    still answers `{open, history}`.

36. **Audit (§8.16)**: as an admin edit an item, change its status, add a unit,
    delete it and restore it. Its page now ends with an **Audit** panel listing
    those changes newest first, each with the action, `mockadmin` and the old → new
    values. Open `/audit`: the same rows are there with the item's **current** state
    (status badge, `×qty`, location) and its current name; search for "Shelf" finds
    the edit, and choosing **Status changed** leaves only the status row. Delete a
    second item → its rows stay in `/audit` with a `deleted` badge. Rebind a third
    item → its item page still shows the rows written under the old sticker and
    `/audit` links them to the current code. Log in as a member → `/audit` is
    **403** and the item page has no Audit panel.

37. **Event planning (§8.14a)**: as an admin create an event with a name, place,
    start and end; an end before the start is **422**. Open it, add a lendable item
    with qty 2 → the item stays `available` and qty 2 on the shelf, but its page now
    shows the **Event** panel and no loan panel. A second event refuses the same
    item (`409 item_busy`), and starting a loan is refused with `item_in_event`.
    Remove the row while it is `reserved` → the item is free again; add it back.
    A member can open `/events` and the detail, but `/events/new` is **403**, and so
    is posting the create form by hand.
38. **Out and check**: start the event; the edit form is now **409**. As a *member*,
    open `/events/<id>/scan?mode=out`, scan the sticker (or type it) → qty drops by
    the full reserved qty, status is **in use**, `held_by` is the event name, and the
    row says `out`; scanning the same code again answers `already` and does not
    decrement twice. Start a check round, scan one of two out items → progress says
    `1 of 2`; scanning the second completes it. A normal check writes no audit row.
    With JavaScript off the typed form produces the same
    result after the redirect.
39. **Missing and return**: mark an out row missing → it is flagged, still `out`, and
    the event detail counts it. Try to close → **409 `event_has_out_items`**. Scan
    the missing item in `mode=check` → the flag clears. Return it in `mode=return` →
    qty is back, the location is the snapshot, status returns to `available`, and the
    audit shows `event_return`. Return it again → `already`, no second qty change.
    Manually set the item `broken` while another is out, then return it → it stays
    `broken`, but qty and location are restored.
40. **Close, cancel and lost**: with one item out, **Lost** it as an admin → the row
    is `lost`, the item is `missing`, the qty stays out, and close now succeeds.
    Close the event → any remaining `reserved` row is `released` and the event is
    `closed`; no scan page accepts it. Create a second event, reserve an item, then
    cancel it → the row is `released` and the item can be lent. A close or cancel
    with an `out` row is **409** and changes nothing.
41. **Event permissions**: a member can scan out/check/return, mark missing and start
    a check round, but every admin route (create, edit, start, close, cancel,
    add/remove, lost) is **403** and the buttons are absent. On the API, a `read`
    token can `GET /events` and `GET /events/<id>` but every event POST/PATCH/DELETE
    is **403**; a `write` token can run the whole flow; a `kiosk` token gets **403**
    on `/events` and on every event endpoint.
42. **Event API**: `POST /api/v1/events` returns `201` with the event and its
    `counts`; `POST /events/<id>/items` returns `201`; `POST .../out` returns the
    item and counts, and repeating it returns `200 {"already":true}`. `POST
    .../missing {"missing":true}` sets the flag; `.../return` restores. A second
    event's add for the same item is `409` with
    `{"error":{"code":"conflict","reason":"item_busy"}}`. `GET /api/v1` lists
    `"events"` in `capabilities`, and `API.md` plus `openapi.json` describe every
    event endpoint and the new audit actions.

---

## 13. Build order (for the implementing agent)

No open design questions remain. Implement in this order; each step must leave the
app bootable.

1. `code.js` — Crockford base32 helpers, `build(secret, monthIndex, seq, nonce)`,
   `randomCode(secret, monthIndex)` (50 random bits, §7.4), `parse(secret, input)` →
   `{code, mm, seq, nonce}` or `null`, plus `pretty`, `stickerLines`, `normalize`.
   `codes.js` on top: `sheetCodes(secret, origin, n)` (§7.5). Unit-test with the
   `build` vector in §7.3 and round-trip 10,000 codes (`npm test`, §10.2).
2. `db/migrations/001_init.js` + the `user_version` runner + `store.js` (raw SQL
   only, prepared statements, one `nowIso()` helper).
3. `html.js` (tagged template that escapes by default, plus `raw()`), `i18n.js`
   (the full key list from §9.2, both languages), `public/app.css` (incl. the
   `@media print` rules from §8.7).
4. `server.js` — router + request pipeline in this order: rate limit → language →
   parse session → CSRF check for POST (**before** auth: an anonymous POST is 403
   `err.csrf`, never a redirect) → route. Then the static handler, `/healthz`,
   `GET /` and `GET /r/:code` (anonymous paths first).
5. `oidc.js` + `/login`, `/oidc/callback`, `POST /logout` (§4.3, §5.3).
6. Registration, edit, status, qty, delete/restore, rebind (§8.2, §8.3, §8.6).
7. `qrcode.js` (thin wrapper over `qrcode-generator`) + `/codes` and `/codes/svg`
   (§8.7), plus the CLI in §7.4 sharing `code.js`.
8. `/export.csv`.
8b. `assets.js` + the versioned asset URLs, the `/sw.js` and manifest placeholders
   (§8.11). Do this before the PWA step so the worker template already has a version.
8c. The optional crop step (§8.8): `/vendor/cropper.js` + `.css`, the
   `<template data-crop-template>`, and the dialog in `app.js`. Build it last: the
   register form must work without it.
9. `tools/mock-idp/` (§11), `Dockerfile`, `.dockerignore`, `compose.yaml`,
   `.env.example`, `dev.sh` (generates `.dev/env`).
9b. The API (§8.12/§8.13): `db/migrations/006_api_tokens.js`, `tokens.js`,
   `api.js`, the `/api/v1` interception in `createApp`, the admin token page, then
   `API.md` + `openapi.json` (which the API serves, so they ship in the image).
9c. Loans (§8.14): `007_leases.js` (the column + the table), `store.js`
   (`startLease`/`returnLease`/`listLeases`/`openLeasesOf`/`countOverdue`), the
   `leaseable` checkbox, the item-page loan panel, `/leases`, then `008_kiosk_scope.js`
   and the `kiosk` branches in `canLease`/`leaseRoutes`. Do the web flow before the
   tablet one so the tablet has something to call.
9d. Members (§8.15): `009_members.js`, the upsert in the login callback,
   `store.upsertMember`/`listMembers`, `GET /members`, `member_id` on the loan POST,
   the open-only kiosk read, and the setup QR on the kiosk token page.
9e. Audit (§8.16): `store.listAudit`/`auditOfItem` (no migration, the table exists),
   the shared detail renderer, the item-page panel, then `GET /audit`.
9f. Events (§8.14a): `011_events.js`; the store functions
   (`listEvents`/`eventById`/`createEvent`/`updateEvent`/`startEvent`/`closeEvent`/
   `cancelEvent`/`addEventItem`/`removeEventItem`/`outEventItem`/`checkEventItem`/
   `returnEventItem`/`markEventItemMissing`/`lostEventItem`/`startEventCheck`/
   `eventsOfItem`/`openEventOf`); the `user` routes and `member` guards; the list,
   form, detail and scan pages; the scanner's non-navigating mode; the item-page
   event panel; the loan/delete/rebind guards; then the API endpoints, `API.md` and
   `openapi.json`.
10. Walk §12 top to bottom and fix what fails. Do not "improve" anything outside
    the spec; if something is genuinely missing, add it here as a dated v1.1 item
    first.

## 14. Decision log (why, for future readers)

| # | Decision | Why |
|---|---|---|
| Q1 | Scan renders item view / action sheet by session+state | one path, one route to test; anonymous "where does this belong" works |
| Q2 | Codes generated freely, never pre-registered | matches how stickers are actually made; removes a pool table |
| Q3/Q16 | Every logged-in user is admin; auth gate is Kanidm group membership | group is the gate, so roles stay in Kanidm config |
| Q4 | Prod domain, dev on `http://localhost` | no TLS termination needed in dev; nginx terminates prod |
| Q5/Q29 | Signed, short, non-sequential codes; one sticker per container | RAM bin = one record with qty |
| Q6 | Deleted = soft delete; code stays bound; restore via 410 page | sticker stays meaningful and recoverable |
| Q7/Q8 | Flat item table, free-text category/location, `held_by` column | no per-type schemas, no history |
| Q9/Q15 | `Accept-Language` + cookie override | no path prefixes (keeps `/r/` short) |
| Q19 | One search box + three fixed filters | no FTS, no sort UI |
| Q20 | Anonymous sees public subset only | found-device UX without leaking serials/held_by |
| Q21/Q23 | Hand-rolled migration runner, not a library | keeps deps at zero; native build avoided |
| Q34 | Optional crop with Cropper.js, offered after every pick | a phone photo is mostly desk; cropping is the cheapest way to keep the image useful, and a library beats hand-rolled canvas math. It stays optional so a broken vendor file cannot block registering |
| Q33 | Asset URLs carry a content hash; the worker cache name carries it too | a deploy must reach a browser that has the old CSS and an installed PWA, without asking anyone to hard-refresh |
| Q22/Q27 | CSV export in; no import/camera/uploads/email | cheap, read-only, operator-friendly |
| Q24/Q30 | Plain HTTP behind existing nginx; one scan path | operator already has TLS; fewer routes |
| Q25 | Friendly domain only; text fallback under QR | no second vhost |
| Q31 | Codes carry 50 random bits; no sequence, no counter, sheets are not reproducible | a printed `2J00-0002` told the world the sheet size and the order; randomness costs nothing and removes the counter to keep in sync |
| Q32 | 50 × 25 mm stickers, 4 × 11 = 44 per A4; print CSS shows nothing but stickers | 21-up wasted half a page per hundred; Ctrl+P is the only print path the operator wants |
| Q36 | The API is a separate module, mounted at `/api/v1` before the page pipeline; tokens are `cosas_` + 32 random bytes, stored as prefix + sha256, scoped `read`/`write`/`kiosk`, created only by an admin session | the web app's CSRF/session/cookie rules make no sense for a program calling with `curl`, so the API gets its own auth and its own JSON errors instead of bending the page pipeline. Hashing with a prefix keeps lookup O(1) without a secret-key dependency, and refusing token-of-token creation means a leaked integration cannot escalate |
| Q37 | Token management is a page (`/admin/tokens`) and, for the same admin session, part of the API | the page is where a human copies the secret safely (shown once, no redirect); exposing the three calls to a session lets an agent set up integrations without a browser |
| Q38 | `API.md` and `openapi.json` live at the repo root and are served by reading them at request time | docs cannot drift from a stale build, and an agent can fetch the contract from the running instance; the Dockerfile copies both explicitly because `.dockerignore` drops `*.md` |
| Q39 | `leaseable` is a column on `items`, and a loan is its own `leases` table | the flag is item data an admin edits in the normal form; the loan needs a borrower, a due time and a return, which no `qty` or `held_by` column can remember. Keeping the history means `/leases` and the item page can answer "who had it last" without a second audit table |
| Q40 | Lending sets `status = in_use` and mirrors `held_by`, instead of adding a `on_loan` status | `in_use` already means "not on the shelf"; a fifth status would fork every filter, badge and export for no extra meaning, and the loan row is the real record |
| Q41 | `qty` is what is on the shelf, so a loan decrements it | `qty` is the number printed on the item page and used by `/qty`; making the loan invisible in it would let two people lend the same last unit. The loan row keeps the outstanding amount, so the arithmetic is reversible |
| Q42 | A phone may start a loan, but only a `kiosk` token or an admin closes one | the return physically happens at the space with the object in hand; letting a phone close a loan would let anyone credit a return without the thing coming back. The `user` auth level exists only for `POST /r/:code/lease` so a `member` session can lend without gaining any other write |
| Q43 | Overdue is computed on read (`due_at < now`), with no scheduler | the app has no background process and no cron; a computed flag cannot go stale, needs no migration when the rules change, and a late return is still a normal return |
| Q44 | The kiosk scope is a third `api_tokens.scope`, not a separate tablet secret | revoking a stolen tablet is the same operation as revoking any integration, and the table's `CHECK` is the single place that defines what a token may be. Widening it needed a table rebuild (`008`), which is cheaper than a parallel credential system |
| Q45 | A login upserts a `members` row keyed on `sub`, and the kiosk lends by `member_id` while the loan stores the display name | the tablet cannot be trusted to type a person's name, and a directory that is written on login needs no admin CRUD and no import; keeping `borrower` denormalised means a rename does not rewrite the history, and `member_id` says who it was. A failed upsert is logged, never fatal, so a directory bug cannot lock people out |
| Q46 | A member may borrow for 30 days after the last login, checked on read | the window is the only defence against lending to somebody who left, and it costs no scheduler: `last_login_at` is refreshed by signing in, so the fix is always in the person's hands. A column on `members` ("active") would need an admin to flip it back |
| Q47 | The kiosk reads `GET /items/:code/leases` as `{open}` only, and gets a setup QR on its one-time token page instead of a config file | the tablet needs the loans on the item in front of it and nothing else, so the history never leaves the server for that token. The QR carries the server address and the token in one scan; it is rendered once and never stored, so the credential lives where the existing rules already put it — in the admin's browser and the tablet |
| Q35 | A staged photo arms `beforeunload`; the browser's own dialog asks before it is lost | the field only exists in that page, so a link, the back button or a reload deletes the picture with nothing to show for it. Our own confirm markup cannot do this (it needs a server round trip and the photo is already gone), and a custom sentence would be a new §9.2 key the browser then overrides anyway |
| Q48 | Events get their own `events` and `event_items` tables, not rows in `leases` | an event has no borrower and no due time, and it must snapshot the original location so the return can put the item back. Reusing a loan would either lie in `/leases` or add event-only columns to the loan table; two tables keep each history honest |
| Q49 | The event lifecycle is manual (`planned → active → closed`), and the dates are informational | a Hacklab event starts when the van is loaded, not at the minute typed into a form. A scheduler would add a background process and a way to be wrong; an admin pressing Start/Close is the real-world truth |
| Q50 | A reservation is an exclusive hold on the **whole item**, even when `qty` is partial | the event restores one location and one status. If a loan or a second event could hold the other units, the return would have to guess which location/status to restore, and two holders would fight over `held_by`. The partial unique index makes the rule cheap to enforce |
| Q51 | One out-scan takes the full reserved qty; there is no partial checkout | a person scanning a bin at the door is saying "this whole line leaves now". A partial out would need a second qty prompt on the scanner and a rule for the remainder; reserving the exact qty at add time is the place to be precise |
| Q52 | Check is a presence log plus an explicit missing flag, with a persisted round (`check_started_at`) | the useful question during an event is "which items have I seen this round?", not "did the row change?". Storing a round timestamp avoids clearing every row, keeps previous checks as history, and needs no per-scan audit row for a normal check (clearing a missing flag writes `event_found`) |
| Q53 | `lost` is a write-off that lets the event close; it is not a return | an item that never comes back must not block the event forever. Keeping the qty decremented and the item `missing` matches the physical truth; if it reappears, the normal item edit is the recovery path, so no event-specific "found" state is needed |
| Q54 | Admins manage events; any signed-in reader may run the checklist; the API keeps `kiosk` loans-only | the people at the event are members, not admins, and scanning out/back is a phone action like starting a loan. Creating the event and writing off inventory stay admin. The kiosk token's contract is deliberately narrow, so it does not grow a second meaning |
| Q55 | Event metadata freezes at Start, while add/remove stays available | `held_by` stores the event name, so renaming the event mid-flight would make the item page and audit trail point at a name that no longer exists. Add/remove does not rewrite history, so it can stay open while the event is running |
