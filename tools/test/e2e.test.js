// In-process end-to-end check of the app (no Docker): mock IdP + app on one port,
// real OIDC flow, real forms. Run: node tools/test/e2e.test.js
// Uses only node:test + fetch (Node 24). Exits non-zero on the first failing check.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PORT = 18900;
const IDP = 18901;
const ORIGIN = `http://localhost:${PORT}`;
const SECRETS = {
  SESSION_SECRET: "test-session-secret-that-is-long-enough-000",
  CODE_SECRET: "test-code-secret-that-is-long-enough-00000",
};

// Just enough bytes for the server's magic-number check; content never parsed.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x11), Buffer.from([0xff, 0xd9])]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0x22)]);

let dir;
let app;
let idp;

/** A fetch with a cookie jar. Each client gets its own forwarded IP so tests do
 *  not share the app's per-IP rate-limit bucket (§10.3); the run would otherwise
 *  trip the limiter from sheer repetition, not from a bug. */
let clientSeq = 0;
function client() {
  const jar = new Map();
  const ip = `203.0.113.${(++clientSeq % 250) + 1}`;
  return async function call(path, init = {}, extraCookie = null) {
    const headers = { "x-forwarded-for": ip, ...(init.headers || {}) };
    const cookie = [extraCookie || "", ...[...jar].map(([k, v]) => `${k}=${v}`)].filter(Boolean).join("; ");
    if (cookie) headers.cookie = cookie;
    const res = await fetch(ORIGIN + path, { ...init, headers, redirect: "manual" });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/max-age=0/i.test(sc)) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await res.text();
    return { status: res.status, headers: res.headers, setCookie: res.headers.getSetCookie(), text, jar };
  };
}

const csrfOf = (res) => (res.text.match(/name="_csrf" value="([^"]+)"/) || [])[1];
const codesOf = (res) => [...res.text.matchAll(/class="sticker" data-code="([0-9a-z]+)"/g)].map((m) => m[1]);

function form(fields) {
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() };
}

async function login(as = "admin") {
  const c = client();
  // Warm the rate limiter with a cheap GET so the login POST (also counted under /r/*) fits.
  assert.equal((await c("/r/0000000000000000")).status, 404);
  const start = await c("/login");
  assert.equal(start.status, 302);
  const authUrl = new URL(start.headers.get("location"));
  assert.equal(authUrl.pathname, `/oauth2/openid/cosas/ui/oauth2`);
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  if (as === "member") authUrl.searchParams.set("as", "member");
  // The mock IdP answers the authorization request with a 302 back to redirect_uri
  // (a real Kanidm would show its login page here); follow it like a browser would.
  const idpHost = `127.0.0.1:${IDP}`;
  const authRes = await fetch(authUrl.toString().replace(new URL(authUrl).host, idpHost), { redirect: "manual" });
  assert.equal(authRes.status, 302, "idp redirects straight back to the app");
  const back = new URL(authRes.headers.get("location"));
  const cb = await c(back.pathname + back.search);
  assert.ok(cb.status !== 403, `callback rejected: ${cb.text.replace(/<(style|script)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200)}`);
  assert.equal(cb.status, 302, `callback should redirect, got ${cb.status}`);
  assert.ok(cb.setCookie.some((sc) => sc.startsWith("session=")), "session cookie set");
  return c;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "cosas-e2e-"));
  idp = spawn(process.execPath, ["tools/mock-idp/server.js"], {
    env: { ...process.env, PORT: String(IDP), MOCK_PUBLIC_URL: `http://localhost:${IDP}` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    idp.stdout.on("data", (b) => String(b).includes("listening") && resolve());
    idp.on("exit", (code) => reject(new Error(`idp exited ${code}`)));
  });
  app = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      ...SECRETS,
      PORT: String(PORT),
      PUBLIC_ORIGIN: ORIGIN,
      DB_PATH: join(dir, "cosas.db"),
      OIDC_DISCOVERY_URL: `http://127.0.0.1:${IDP}/oauth2/openid/cosas/.well-known/openid-configuration`,
      OIDC_CLIENT_ID: "cosas",
      OIDC_CLIENT_SECRET: "dev-client-secret",
      TRUST_PROXY: "1",
      LOG_LEVEL: "error",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    app.stdout.on("data", (b) => String(b).includes("listening") && resolve());
    app.on("exit", (code) => reject(new Error(`app exited ${code}`)));
    setTimeout(() => reject(new Error("app did not start")), 15000);
  });
});

after(async () => {
  app?.kill("SIGKILL");
  idp?.kill("SIGKILL");
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("health and headers", async () => {
  const c = client();
  const r = await c("/healthz");
  assert.equal(r.status, 200);
  // SPEC.md §5.2: deny everything, then allow the same-origin assets the pages use.
  // connect-src covers the qty fetch, media-src the camera stream, and
  // manifest-src/worker-src the PWA (§8.10).
  assert.equal(
    r.headers.get("content-security-policy"),
    "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; manifest-src 'self'; worker-src 'self'; media-src 'self' blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
});

test("anonymous: list ok, member pages forbidden, unknown code 404", async () => {
  const c = client();
  assert.equal((await c("/")).status, 200);
  assert.equal((await c("/codes")).status, 403);
  assert.equal((await c("/export.csv")).status, 403);
  assert.equal((await c("/r/2h000000nf6h9ssf")).status, 404);
  assert.equal((await c("/r/notacode")).status, 404);
  assert.equal((await c("/static/app.css")).status, 200);
  assert.equal((await c("/static/../server.js")).status, 404);
});

test("login issues a session; member (no admin role) is read-only", async () => {
  const admin = await login("admin");
  const page = await admin("/");
  assert.equal(page.status, 200);
  assert.ok(csrfOf(page), "admin pages carry a CSRF token");

  const member = await login("member");
  const r = await member("/export.csv");
  assert.equal(r.status, 403);
  assert.match(r.text, /read but not change/);

  // The list stays readable for a member, but every write route refuses them (§4.1),
  // even with a valid session and CSRF token: the role check runs after CSRF on purpose.
  assert.equal((await member("/")).status, 200);
  const [code] = codesOf(await admin("/codes?n=1"));
  const token = csrfOf(await member(`/r/${code}`));
  for (const [path, body] of [
    [`/r/${code}/register`, { name: "x", category: "c" }],
    [`/r/${code}/edit`, { name: "x", category: "c" }],
    [`/r/${code}/status`, { status: "broken" }],
    [`/r/${code}/qty`, { qty: "1" }],
    [`/r/${code}/delete`, { confirm: "1" }],
  ]) {
    const res = await member(path, form({ _csrf: token, ...body }));
    assert.equal(res.status, 403, `${path} must be forbidden for a member`);
  }

  // Write affordances are gone from the HTML for a reader, not merely rejected on POST.
  const memberHome = await (await member("/")).text;
  assert.doesNotMatch(memberHome, /class="nav-add"/, "no Add button for a member");
  assert.doesNotMatch(memberHome, /href="\/codes"/, "no sticker printing for a member");
  assert.doesNotMatch(memberHome, /href="\/export\.csv"/, "no export for a member");

  const memberItem = await (await member(`/r/${code}`)).text;
  assert.doesNotMatch(memberItem, /class="photo-panel"/, "no photo editor for a member");
  assert.doesNotMatch(memberItem, /data-qty-delta/, "no qty controls for a member");
  assert.doesNotMatch(memberItem, /\/rebind|\/delete/, "no rebind/delete for a member");

  // An unregistered sticker tells a reader so instead of offering the register form.
  const [free] = codesOf(await admin("/codes?n=1")).filter((k) => k !== code);
  const ro = await member(`/r/${free}`);
  assert.equal(ro.status, 403);
  assert.match(ro.text, /Sticker not registered|Etiqueta sin registrar/);
  assert.doesNotMatch(ro.text, /action="\/r\/[^"]+\/register"/);
});

test("print sheet, register through the sticker URL, then edit/qty/status", async () => {
  const c = await login("admin");
  const sheet = await c("/codes?n=3");
  assert.equal(sheet.status, 200);
  const codes = codesOf(sheet);
  assert.equal(codes.length, 3);
  const svg = await c("/codes/svg?n=3");
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("content-type"), /image\/svg\+xml/);
  assert.match(svg.text, /^<svg xmlns/);
  assert.equal((svg.text.match(/<g transform="translate\(/g) || []).length, 3);
  // Codes are random (§7.5): a second sheet must not repeat the first one.
  const svg2 = await c("/codes/svg?n=3");
  assert.notEqual(svg.text, svg2.text, "each sheet is freshly generated");

  const [code] = codes;
  const anon = client();
  const anonScan = await anon(`/r/${code}`);
  assert.equal(anonScan.status, 200);
  assert.match(anonScan.text, /Log in to continue/);

  const scan = await c(`/r/${code}`);
  assert.equal(scan.status, 200);
  const token = csrfOf(scan);
  // Notes carry free text with newlines; they must round-trip and stay escaped.
  const notes = "Comprado en la feria\nsegunda línea con ñ y <b>no markup</b>";
  const created = await c(
    `/r/${code}/register`,
    form({ _csrf: token, name: "Monitor LG 24", category: "monitor", location: "Shelf 2", qty: "1", notes, thanks_to: "Ana y Luis", for_sale: "1" }),
  );
  assert.ok(created.status !== 403, `register 403: ${created.text.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300)}`);
  assert.equal(created.status, 302);

  const item = await c(`/r/${code}`);
  assert.match(item.text, /Monitor LG 24/);
  assert.match(item.text, /Shelf 2/);
  assert.match(item.text, /Comprado en la feria\nsegunda línea con ñ y &lt;b&gt;no markup&lt;\/b&gt;/);
  assert.doesNotMatch(item.text, /<b>no markup<\/b>/, "notes are escaped, not rendered");
  assert.match(item.text, /Ana y Luis/, "the thanks field round-trips");
  assert.match(item.text, /Available for sale/, "the for-sale mark round-trips");

  // The list marks the item with a small price-tag icon (§8.4).
  const saleList = await c("/?category=monitor");
  assert.match(saleList.text, /class="sale-icon"/);

  // Duplicate registration on the same sticker: 409, never an overwrite.
  const dup = await c(`/r/${code}/register`, form({ _csrf: token, name: "Other", category: "monitor" }));
  assert.equal(dup.status, 409);

  // Anonymous visitor sees the public view only.
  const pub = await anon(`/r/${code}`);
  assert.match(pub.text, /Monitor LG 24/);
  assert.doesNotMatch(pub.text, /_csrf/);

  const edited = await c(
    `/r/${code}/edit`,
    form({ _csrf: token, name: "Monitor LG 27", category: "monitor", qty: "1", notes: "nota editada" }),
  );
  assert.equal(edited.status, 302);
  const afterEdit = await c(`/r/${code}`);
  assert.match(afterEdit.text, /nota editada/, "the edit kept the new notes");
  assert.match(afterEdit.text, /Monitor LG 27/);

  const qty = await c(`/r/${code}/qty`, { ...form({ _csrf: token, delta: "1" }), headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" } });
  assert.equal(qty.status, 200);
  assert.deepEqual(JSON.parse(qty.text), { qty: 2 });

  const status = await c(`/r/${code}/status`, form({ _csrf: token, status: "broken" }));
  assert.equal(status.status, 302);
  assert.match((await c(`/r/${code}`)).text, /badge broken/);

  // No CSRF token: rejected.
  const noCsrf = await c(`/r/${code}/status`, form({ status: "available" }));
  assert.equal(noCsrf.status, 403);

});

test("the public list is the shop window: only for-sale items, plus a login offer", async () => {
  const c = await login("admin");
  const [saleCode, privateCode] = codesOf(await c("/codes?n=2"));
  await c(
    `/r/${saleCode}/register`,
    form({ _csrf: csrfOf(await c(`/r/${saleCode}`)), name: "Public lamp", category: "lamp", qty: "1", for_sale: "1" }),
  );
  await c(
    `/r/${privateCode}/register`,
    form({ _csrf: csrfOf(await c(`/r/${privateCode}`)), name: "Private box", category: "box", qty: "1" }),
  );

  const anon = client();
  const pub = await anon("/");
  assert.equal(pub.status, 200);
  assert.match(pub.text, /Public lamp/);
  assert.doesNotMatch(pub.text, /Private box/, "anonymous visitors do not see items that are not for sale");
  assert.match(pub.text, /You are not logged in/);
  assert.match(pub.text, /class="button primary" href="\/login"/);

  // Both roles of the private interface see everything, not just the sale shelf.
  for (const role of ["admin", "member"]) {
    const page = await (await login(role))("/");
    assert.match(page.text, /Public lamp/);
    assert.match(page.text, /Private box/, `${role} sees the whole inventory`);
    assert.doesNotMatch(page.text, /You are not logged in/);
  }
});

test("bulk edit applies chosen fields to the picked rows only", async () => {
  const c = await login("admin");
  const [lampCode, cableCode] = codesOf(await c("/codes?n=2"));
  await c(
    `/r/${lampCode}/register`,
    form({ _csrf: csrfOf(await c(`/r/${lampCode}`)), name: "Bulk lamp", category: "lamp", qty: "1" }),
  );
  await c(
    `/r/${cableCode}/register`,
    form({ _csrf: csrfOf(await c(`/r/${cableCode}`)), name: "Bulk cable", category: "cable", qty: "1" }),
  );

  const home = await c("/?q=Bulk");
  const token = csrfOf(home);
  const ids = [...home.text.matchAll(/name="id" value="(\d+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 2, "both rows are pickable");
  // Rows come newest-first, so find the lamp's own checkbox instead of guessing.
  const lampRow = home.text.split("<tr>").find((r) => r.includes("Bulk lamp")) || "";
  const lampId = (lampRow.match(/name="id" value="(\d+)"/) || [])[1];
  assert.ok(lampId, "the lamp row carries its id");

  // Change only the lamp: a category, a location, a status and the sale flag.
  const moved = await c(
    "/bulk",
    form({ _csrf: token, id: lampId, category: "moved", location: "Shelf 9", status: "broken", for_sale: "1" }),
  );
  assert.equal(moved.status, 302);
  assert.equal(moved.headers.get("location"), "/?bulk=1");

  const lamp = await c(`/r/${lampCode}`);
  assert.match(lamp.text, /badge broken/);
  assert.match(lamp.text, /Shelf 9/);
  assert.match(lamp.text, /Available for sale/);
  assert.match(lamp.text, /moved/);
  const cable = await c(`/r/${cableCode}`);
  assert.doesNotMatch(cable.text, /Shelf 9/, "the unpicked row is untouched");
  assert.match(cable.text, /badge available/);

  // The empty inputs meant "unchanged", not "clear".
  assert.match(lamp.text, /Bulk lamp/);

  // A bulk POST needs a pick and at least one field; both send you back with a hint.
  assert.equal((await c("/bulk", form({ _csrf: token, category: "x" }))).headers.get("location"), "/?bulk=none");
  assert.equal((await c("/bulk", form({ _csrf: token, id: ids[0] }))).headers.get("location"), "/?bulk=fields");

  // Readers still cannot write, even with a valid CSRF token.
  const member = await login("member");
  const memberToken = csrfOf(await member("/"));
  const denied = await member("/bulk", form({ _csrf: memberToken, id: ids[1], category: "hacked" }));
  assert.equal(denied.status, 403);

  // And the newly marked item joins the public shop window.
  const pub = await (await client()("/?q=Bulk lamp")).text;
  assert.match(pub, /Bulk lamp/);
});

test("name, category and location share one suggestion mechanism", async () => {
  const c = await login("admin");
  // The edit form is the same formFields() as the register form, and it is the
  // cheapest way to see the datalists without spending an extra sticker scan.
  const [, code] = codesOf(await c("/codes?n=2"));
  const page = await c(`/r/${code}?edit=1`);
  assert.equal(page.status, 200);
  assert.match(page.text, /<input id="name" name="name" list="names" data-suggest="names"/);
  const names = (page.text.match(/<datalist id="names">[\s\S]*?<\/datalist>/) || [""])[0];
  assert.match(names, /<option value="Monitor LG 27">/, "the name just edited is offered");
  assert.match(page.text, /<datalist id="categories">/, "categories keep their list");
  assert.match(page.text, /<input id="category" name="category" list="categories" data-suggest="categories"/);
});

test("export CSV, list filters, language switch", async () => {
  const c = await login("admin");
  const csv = await c("/export.csv");
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  assert.match(csv.text, /^code,name,category/);

  const list = await c("/?category=monitor");
  assert.match(list.text, /Monitor LG 27/);

  const es = await c("/lang/es", { headers: { referer: `${ORIGIN}/` } });
  assert.equal(es.status, 302);
  const home = await c("/");
  assert.match(home.text, /Buscar/);
});

test("delete → 410 for anon, restore; rebind rotates the code", async () => {
  const c = await login("admin");
  const [code] = codesOf(await c("/codes?n=1")); // lowercase, as printed on the sticker
  const token = csrfOf(await c(`/r/${code}`));
  await c(`/r/${code}/register`, form({ _csrf: token, name: "HDD 2TB", category: "hdd" }));

  // First press asks, second press with confirm=1 acts (§7.2).
  const ask = await c(`/r/${code}/delete`, form({ _csrf: token }));
  assert.equal(ask.status, 200);
  assert.match(ask.text, /Continue\?/);
  const del = await c(`/r/${code}/delete`, form({ _csrf: token, confirm: "1" }));
  assert.equal(del.status, 302);
  assert.equal((await client()(`/r/${code}`)).status, 410, "deleted sticker is 410 even for anonymous");

  const restore = await c(`/r/${code}/restore`, form({ _csrf: token, confirm: "1" }));
  assert.equal(restore.status, 302, "restore is allowed");
  assert.equal((await c(`/r/${code}`)).status, 200);

  const token2 = csrfOf(await c(`/r/${code}`));
  const rebind = await c(`/r/${code}/rebind`, form({ _csrf: token2, confirm: "1" }));
  assert.equal(rebind.status, 302, "rebind rotates");
  const newCode = rebind.headers.get("location").split("/").pop();
  assert.notEqual(newCode, code, "a new sticker is issued");
  assert.equal((await c(`/r/${newCode}`)).status, 200);
  assert.equal((await c(`/r/${code}`)).status, 410, "the old sticker is revoked");
  assert.equal((await client()(`/r/${code}`)).status, 410, "revoked sticker is 410 even for anonymous");
});

test("audit: every change is listed with the item's state now; readers get 403", async () => {
  const c = await login("admin");
  const [code] = codesOf(await c("/codes?n=1"));
  const token = csrfOf(await c(`/r/${code}`));
  assert.equal(
    (await c(`/r/${code}/register`, form({ _csrf: token, name: "Audit sierra", category: "tool", location: "Shelf A", qty: "2" }))).status,
    302,
  );
  assert.equal(
    (await c(`/r/${code}/edit`, form({ _csrf: token, name: "Audit sierra v2", category: "tool", location: "Shelf 9", qty: "2" }))).status,
    302,
  );
  assert.equal((await c(`/r/${code}/status`, form({ _csrf: token, status: "broken" }))).status, 302);
  assert.equal((await c(`/r/${code}/qty`, form({ _csrf: token, delta: "1" }))).status, 302);

  // The item page carries its own strip, admin only.
  const item = await c(`/r/${code}`);
  assert.match(item.text, /class="panel audit-panel"/);
  assert.match(item.text, /Registered/);
  assert.match(item.text, /Edited/);
  assert.match(item.text, /Status changed/);
  assert.match(item.text, /Quantity changed/);
  assert.match(item.text, /Shelf 9/);
  assert.match(item.text, /2<\/span> <span aria-hidden="true">→<\/span> <span class="audit-new">3/);
  const member = await login("member");
  assert.doesNotMatch((await member(`/r/${code}`)).text, /audit-panel/, "readers do not see the history");

  // The global log: search finds the item, the current state is the joined item.
  const page = await c("/audit?q=Audit+sierra");
  assert.equal(page.status, 200);
  assert.match(page.text, /class="list audit"/);
  assert.match(page.text, /Audit sierra v2/);
  assert.match(page.text, /class="badge broken"/);
  assert.match(page.text, /Shelf 9/);
  assert.match(page.text, /Edited/);
  assert.match(page.text, /Status changed/);
  assert.match(page.text, /Quantity changed/);
  assert.match(page.text, /×3/);

  // The action filter keeps only that action.
  const onlyStatus = await c("/audit?q=Audit+sierra&action=status");
  assert.equal((onlyStatus.text.match(/class="audit-action"/g) || []).length, 1, "one status row, no other action");
  assert.match(onlyStatus.text, /<span class="audit-action">Status changed<\/span>/);

  // A soft-deleted item keeps its rows and says so in the state column.
  const [gone] = codesOf(await c("/codes?n=1"));
  assert.equal((await c(`/r/${gone}/register`, form({ _csrf: token, name: "Audit deleted", category: "box" }))).status, 302);
  assert.equal((await c(`/r/${gone}/delete`, form({ _csrf: token, confirm: "1" }))).status, 302);
  const deleted = await c("/audit?q=Audit+deleted");
  assert.match(deleted.text, /class="badge bad">deleted<\/span>/);
  assert.match(deleted.text, /Deleted/, "the delete row itself is listed");

  assert.equal((await member("/audit")).status, 403, "the audit log is admin-only");
});

test("PWA: manifest, service worker and icons are served", async () => {
  const c = client();
  const man = await c("/manifest.webmanifest");
  assert.equal(man.status, 200);
  assert.match(man.headers.get("content-type"), /application\/manifest\+json/);
  const json = JSON.parse(man.text);
  assert.equal(json.start_url, "/");
  assert.equal(json.display, "standalone");
  assert.ok(json.icons.some((i) => i.sizes === "512x512" && /maskable/.test(i.purpose)), "a maskable 512 icon");

  const sw = await c("/sw.js");
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get("content-type"), /javascript/);
  assert.match(sw.text, /addEventListener\("fetch"/);
  assert.match(sw.text, /network only/, "photos and pages stay network-only");

  for (const name of ["icon-192.png", "icon-512.png", "icon-maskable-512.png", "icon-180.png"]) {
    const r = await c(`/static/${name}`);
    assert.equal(r.status, 200, name);
    assert.match(r.headers.get("content-type"), /image\/png/);
  }

  const home = await c("/");
  assert.match(home.text, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(home.text, /\/static\/app\.js\?v=[0-9a-f]{10}/);
});

test("asset versioning: a deploy changes every asset URL and the worker cache", async () => {
  const c = client();
  const home = await c("/");
  const version = /\/static\/app\.css\?v=([0-9a-f]{10})/.exec(home.text)?.[1];
  assert.ok(version, "the stylesheet is linked with a content hash");

  // A versioned URL may be cached forever: changing the file changes the URL.
  const css = await c(`/static/app.css?v=${version}`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("cache-control"), /immutable/);
  // An unversioned one must not be pinned for a year.
  assert.doesNotMatch((await c("/static/app.css")).headers.get("cache-control"), /immutable/);

  const sw = await c("/sw.js");
  assert.doesNotMatch(sw.text, /__VERSION__|__ASSETS__/, "the worker template is filled in");
  assert.match(sw.text, new RegExp(`const VERSION = "${version}"`), "the worker carries the version");
  assert.match(sw.text, /const CACHE = "cosas-" \+ VERSION/, "the cache name is derived from it");
  assert.match(sw.text, new RegExp(`/static/app\\.css\\?v=${version}`), "the precache list is versioned");

  const man = JSON.parse((await c("/manifest.webmanifest")).text);
  assert.ok(man.icons.every((i) => i.src.endsWith(`?v=${version}`)), "icons are versioned too");
});

test("add by phone: /add scanner page is admin-only and accepts the typed fallback", async () => {
  assert.equal((await client()("/add")).status, 403, "anon");
  const member = await login("member");
  assert.equal((await member("/add")).status, 403, "member without the admin role");

  const c = await login("admin");
  const page = await c("/add");
  assert.equal(page.status, 200);
  assert.match(page.text, /data-scanner-video/);
  assert.match(page.text, /\/vendor\/jsQR\.js/);
  assert.match(page.text, /\/static\/scan\.js/);
  assert.match(page.text, /action="\/add"/);
  // The menu marks where you are: Add here, Items on the list, never both.
  assert.match(page.text, /<a class="nav-add" href="\/add" aria-current="page">/);
  assert.equal((page.text.match(/aria-current="page"/g) || []).length, 1);
  const home = await c("/");
  assert.match(home.text, /<a href="\/" aria-current="page">/);
  assert.doesNotMatch(home.text, /class="nav-add" href="\/add" aria-current/);

  const [code] = codesOf(await c("/codes?n=1"));
  const viaUrl = await c(`/add?code=${encodeURIComponent(`${ORIGIN}/r/${code}`)}`);
  assert.equal(viaUrl.status, 302);
  assert.equal(viaUrl.headers.get("location"), `/r/${code}`);

  const viaBare = await c(`/add?code=${code.replace(/(.{4})(?=.)/g, "$1-")}`);
  assert.equal(viaBare.status, 302, "a typed, dashed code also works");

  const bad = await c("/add?code=nope");
  assert.equal(bad.status, 422);
  assert.match(bad.text, /data-scanner-video/, "the page asks again instead of a bare error");
});

test("photos: multipart register, add several, delete one, access control", async () => {
  const c = await login("admin");
  const [code] = codesOf(await c("/codes?n=1"));
  const page = await c(`/r/${code}`);
  const token = csrfOf(page);

  const B = "----e2eboundary";
  const part = (name, value, filename = null, type = null) =>
    filename === null
      ? Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
      : Buffer.concat([
          Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
          Buffer.from(value),
          Buffer.from("\r\n"),
        ]);
  const body = Buffer.concat([
    part("_csrf", token),
    part("name", "Switch 8 puertos"),
    part("category", "switch"),
    part("photo", JPEG, "switch.jpg", "image/jpeg"),
    // Two files in one register post: the form takes several photos at once (§8.8).
    part("photo", PNG, "label.png", "image/png"),
    Buffer.from(`--${B}--\r\n`),
  ]);

  // The crop step is offered by the page itself: template + Cropper assets (§8.8).
  const form0 = page.text;
  assert.match(form0, /<template data-crop-template>/);
  assert.match(form0, /\/vendor\/cropper\.js\?v=[0-9a-f]{10}/);
  assert.match(form0, /\/vendor\/cropper\.css\?v=[0-9a-f]{10}/);
  const cropper = await c(`/vendor/cropper.js`);
  assert.equal(cropper.status, 200);
  assert.match(cropper.headers.get("content-type"), /text\/javascript/);

  const created = await c(`/r/${code}/register`, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${B}` },
    body,
  });
  assert.equal(created.status, 302, `multipart register: ${created.text.slice(0, 200)}`);

  const first = (await c(`/r/${code}`)).text;
  assert.match(first, /Switch 8 puertos/);
  const registered = [...first.matchAll(/<img class="photo-thumb" src="\/photo\/[0-9a-z]+\/(\d+)"/g)].map((m) => m[1]);
  assert.equal(registered.length, 2, "both photos of the register post are kept");
  const firstId = registered[0];
  assert.ok(firstId, "the registered photo is in the grid");
  assert.match(first, /Add another photo/, "the uploader switches to 'add another'");

  const img = await c(`/photo/${code}/${firstId}`);
  assert.equal(img.status, 200);
  assert.match(img.headers.get("content-type"), /image\/jpeg/);
  assert.match(img.headers.get("cache-control"), /private/);
  assert.equal((await client()(`/photo/${code}/${firstId}`)).status, 403, "photos need a session");

  // The phone's downscaled data URL adds a second photo; both stay.
  const added = await c(
    `/r/${code}/photo`,
    form({ _csrf: token, photo_data: `data:image/png;base64,${PNG.toString("base64")}` }),
  );
  assert.equal(added.status, 302);
  const two = (await c(`/r/${code}`)).text;
  const ids = [...two.matchAll(/<img class="photo-thumb" src="\/photo\/[0-9a-z]+\/(\d+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 3, "three photos in the grid");
  assert.match((await c(`/photo/${code}/${ids[1]}`)).headers.get("content-type"), /image\/png/);

  // A gallery pick is one post with one `photo_data` per file: every photo of it is
  // kept, not just the first (§8.8).
  const pick = new URLSearchParams();
  pick.append("_csrf", token);
  pick.append("photo_data", `data:image/png;base64,${PNG.toString("base64")}`);
  pick.append("photo_data", `data:image/jpeg;base64,${JPEG.toString("base64")}`);
  const multi = await c(`/r/${code}/photo`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: pick.toString(),
  });
  assert.equal(multi.status, 302);
  const thumbs = async () => [...(await c(`/r/${code}`)).text.matchAll(/<img class="photo-thumb" src="\/photo\/[0-9a-z]+\/(\d+)"/g)].map((m) => m[1]);
  assert.equal((await thumbs()).length, 5, "both photos of one pick are kept");

  // More than the item holds is refused whole, never half saved.
  const tooMany = new URLSearchParams();
  tooMany.append("_csrf", token);
  for (let i = 0; i < 4; i += 1) tooMany.append("photo_data", `data:image/png;base64,${PNG.toString("base64")}`);
  const over = await c(`/r/${code}/photo`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tooMany.toString(),
  });
  assert.equal(over.status, 422);
  assert.equal((await thumbs()).length, 5, "the refused pick saved nothing");

  // Bytes that are not an image are refused and the grid is untouched.
  const notImage = await c(
    `/r/${code}/photo`,
    form({ _csrf: token, photo_data: `data:image/png;base64,${Buffer.from("this is not a png at all").toString("base64")}` }),
  );
  assert.equal(notImage.status, 422);
  // Nothing picked at all: a clear error, not a 500.
  assert.equal((await c(`/r/${code}/photo`, form({ _csrf: token }))).status, 422);

  // Delete the first photo only; the second must survive.
  const removed = await c(`/r/${code}/photo/${firstId}/delete`, form({ _csrf: token }));
  assert.equal(removed.status, 302);
  assert.equal((await c(`/photo/${code}/${firstId}`)).status, 404, "deleted photo is gone");
  assert.equal((await c(`/photo/${code}/${ids[1]}`)).status, 200, "the other photo survives");
  // Deleting it twice is a 404, not a crash.
  assert.equal((await c(`/r/${code}/photo/${firstId}/delete`, form({ _csrf: token }))).status, 404);
});

test("photos can be reordered, the first is main, and the list can show it (§8.4, §8.8)", async () => {
  const c = await login("admin");
  const [code] = codesOf(await c("/codes?n=1"));
  const token = csrfOf(await c(`/r/${code}`));
  const name = "Cosa reordenable";
  assert.equal((await c(`/r/${code}/register`, form({ _csrf: token, name, category: "sbc" }))).status, 302);
  // A second item with no photos exercises the placeholder in the real list.
  const [noPhotoCode] = codesOf(await c("/codes?n=1"));
  const noPhotoToken = csrfOf(await c(`/r/${noPhotoCode}`));
  assert.equal((await c(`/r/${noPhotoCode}/register`, form({ _csrf: noPhotoToken, name: "Cosa sin foto", category: "sbc" }))).status, 302);

  // Three photos, appended in order: ids[0] is main.
  const photoForm = () => form({ _csrf: token, photo_data: `data:image/png;base64,${PNG.toString("base64")}` });
  for (let i = 0; i < 3; i += 1) assert.equal((await c(`/r/${code}/photo`, photoForm())).status, 302);
  const gridIds = (html) => [...html.matchAll(/<img class="photo-thumb" src="\/photo\/[0-9a-z]+\/(\d+)"/g)].map((m) => m[1]);
  const itemPage = async () => (await c(`/r/${code}`)).text;
  const ids = gridIds(await itemPage());
  assert.equal(ids.length, 3);
  assert.match(await itemPage(), /class="photo-main"/);
  const mainId = async () => ((await itemPage()).match(/<li class="photo-main">[\s\S]*?<img class="photo-thumb" src="\/photo\/[0-9a-z]+\/(\d+)"/) || [])[1];
  assert.equal(await mainId(), ids[0], "the first photo is the main one");

  // The list shows the main photo by default and remembers "no photos" in a cookie.
  const list = async (extra = "") => (await c(`/?q=${encodeURIComponent(name)}${extra}`));
  const rowFor = (html) => html.split("<tr>").slice(1).find((r) => r.includes(name)) || "";
  const defaultList = rowFor((await list()).text);
  assert.match(defaultList, new RegExp(`<img class="list-thumb" src="/photo/${code}/${ids[0]}"`), "main photo in the index");
  assert.doesNotMatch(rowFor((await list("&photos=0")).text), /list-thumb/, "the option can hide photos");
  assert.doesNotMatch(rowFor((await list()).text), /list-thumb/, "the cookie remembers the choice");
  assert.match(rowFor((await list("&photos=1")).text), new RegExp(`src="/photo/${code}/${ids[0]}"`), "and turns back on");
  const noPhotoRow = (await c(`/?q=${encodeURIComponent("Cosa sin foto")}`)).text.split("<tr>").slice(1).find((r) => r.includes("Cosa sin foto")) || "";
  assert.match(noPhotoRow, /class="list-thumb list-thumb-empty"/, "items without photos get the placeholder");

  // A member may see photos but may not reorder them.
  const member = await login("member");
  const memberToken = csrfOf(await member(`/r/${code}`));
  assert.equal((await member(`/r/${code}/photo/${ids[0]}/move`, form({ _csrf: memberToken, dir: "right" }))).status, 403);

  // dir=right swaps the first two; dir=main brings the last one to the front.
  assert.equal((await c(`/r/${code}/photo/${ids[0]}/move`, form({ _csrf: token, dir: "right" }))).status, 302);
  assert.deepEqual(gridIds(await itemPage()), [ids[1], ids[0], ids[2]]);
  assert.equal(await mainId(), ids[1]);
  const toMain = await c(`/r/${code}/photo/${ids[2]}/move`, form({ _csrf: token, dir: "main" }));
  assert.equal(toMain.status, 302);
  assert.equal(toMain.headers.get("location"), `/r/${code.toLowerCase()}?flash=photo_moved`);
  assert.deepEqual(gridIds(await itemPage()), [ids[2], ids[1], ids[0]]);
  assert.match(rowFor((await list()).text), new RegExp(`<img class="list-thumb" src="/photo/${code}/${ids[2]}"`), "the list follows the new main photo");

  assert.equal((await c(`/r/${code}/photo/${ids[2]}/move`, form({ _csrf: token, dir: "sideways" }))).status, 422);
  assert.equal((await c(`/r/${code}/photo/999999/move`, form({ _csrf: token, dir: "left" }))).status, 404);

  // Both moves are in the audit log with their old and new positions.
  const audit = await c(`/audit?action=photo_move&q=${code}`);
  assert.equal(audit.status, 200);
  assert.match(audit.text, /Photo moved/);
  assert.match(audit.text, /Position/);
  assert.match(audit.text, />1</);
  assert.match(audit.text, />3</);
});

test("list warns about items without photos and items whose files are gone (§8.4)", async () => {
  const c = await login("admin");
  const rowFor = (html, name) => html.split("<tr>").find((r) => r.includes(name)) || "";

  // Item with no photos at all: flagged for the people who can add one.
  const [bareCode] = codesOf(await c("/codes?n=1"));
  const bare = await c(`/r/${bareCode}/register`, form({ _csrf: csrfOf(await c(`/r/${bareCode}`)), name: "Cosa sin foto", category: "cable" }));
  assert.equal(bare.status, 302);
  const flagged = rowFor((await c("/")).text, "Cosa sin foto");
  assert.match(flagged, /warn-icon warn-none/);
  assert.match(flagged, /aria-label="No photos"/);

  // An item whose photo is saved and on disk gets no warning.
  const [photoCode] = codesOf(await c("/codes?n=1"));
  const token = csrfOf(await c(`/r/${photoCode}`));
  assert.equal((await c(`/r/${photoCode}/register`, form({ _csrf: token, name: "Cosa con foto", category: "sbc" }))).status, 302);
  const added = await c(`/r/${photoCode}/photo`, form({ _csrf: token, photo_data: `data:image/png;base64,${PNG.toString("base64")}` }));
  assert.equal(added.status, 302);
  assert.ok(!/warn-icon/.test(rowFor((await c("/")).text, "Cosa con foto")), "a saved photo is fine");

  // Rows survive while the bytes vanish (what happened on prod): the list says so.
  const photoDir = join(dir, "photos");
  for (const f of readdirSync(photoDir)) unlinkSync(join(photoDir, f));
  const lost = rowFor((await c("/")).text, "Cosa con foto");
  assert.match(lost, /warn-icon warn-lost/);
  assert.match(lost, /Photo files missing \(1 of 1\)/);

  // The item page no longer shows a broken image: the row offers an in-place
  // replacement with one slot, and the panel repeats the count (§8.8 recovery).
  const missingPage = await c(`/r/${photoCode}`);
  const lostId = (missingPage.text.match(/action="\/r\/[^"]+\/photo\/(\d+)\/replace"/) || [])[1];
  assert.ok(lostId, "the missing photo has a replace form");
  assert.match(missingPage.text, /Photo file missing/);
  assert.match(missingPage.text, /Photo files missing \(1 of 1\)/);
  assert.match(missingPage.text, /data-room="1"/);
  assert.doesNotMatch(missingPage.text, new RegExp(`<img class="photo-thumb" src="/photo/${photoCode}/${lostId}"`));
  const replace = `/r/${photoCode}/photo/${lostId}/replace`;

  // Zero, invalid, or several files leave the row exactly as it was.
  assert.equal((await c(replace, form({ _csrf: token }))).status, 422);
  assert.equal(
    (await c(replace, form({ _csrf: token, photo_data: `data:image/png;base64,${Buffer.from("not a png").toString("base64")}` }))).status,
    422,
  );
  const several = new URLSearchParams();
  several.append("_csrf", token);
  several.append("photo_data", `data:image/png;base64,${PNG.toString("base64")}`);
  several.append("photo_data", `data:image/png;base64,${PNG.toString("base64")}`);
  const oneAtATime = await c(replace, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: several.toString(),
  });
  assert.equal(oneAtATime.status, 422);
  assert.match(oneAtATime.text, /Replace one photo at a time/);
  assert.equal((await c(`/photo/${photoCode}/${lostId}`)).status, 404, "refused replacements keep the file missing");

  // A valid replacement restores the bytes under the SAME photo id and clears
  // both warnings; the row was never deleted and re-added.
  const fixed = await c(replace, form({ _csrf: token, photo_data: `data:image/jpeg;base64,${JPEG.toString("base64")}` }));
  assert.equal(fixed.status, 302);
  assert.equal(fixed.headers.get("location"), `/r/${photoCode.toLowerCase()}?flash=photo_replaced`);
  const bytes = await c(`/photo/${photoCode}/${lostId}`);
  assert.equal(bytes.status, 200);
  assert.match(bytes.headers.get("content-type"), /image\/jpeg/);
  const repaired = (await c(`/r/${photoCode}`)).text;
  assert.match(repaired, new RegExp(`<img class="photo-thumb" src="/photo/${photoCode}/${lostId}"`));
  assert.doesNotMatch(repaired, /Photo file missing/);
  assert.ok(!/warn-icon/.test(rowFor((await c("/")).text, "Cosa con foto")), "the list warning is gone");

  // A photo id that is not this item's is a 404; writes still need a session.
  assert.equal((await c(`/r/${photoCode}/photo/999999/replace`, form({ _csrf: token }))).status, 404);
  assert.equal((await client()(replace, form({ _csrf: token }))).status, 403);

  // Visitors who cannot fix anything get the plain list.
  assert.ok(!/warn-icon/.test((await client()("/")).text));
});

test("rate limit: GET /r/* answers 429 with retry-after once the window is full", async () => {
  // Anonymous on purpose: the bucket is per client IP, not per session, and the
  // earlier tests have already spent part of it — so count up to the first 429
  // instead of assuming it lands exactly on the 31st request.
  const c = client();
  let hits = 0;
  let res = null;
  for (let i = 0; i < 40 && !res; i++) {
    const r = await c("/r/2h000000nf6h9ssf");
    hits++;
    if (r.status === 429) res = r;
  }
  assert.ok(res, "a 429 arrives within 40 GETs");
  assert.match(res.headers.get("retry-after") || "", /^\d+$/);
});

// --------------------------------------------------------------------- API (§8.12)

/** An API client: no cookie jar, one header. */
const api = (token) =>
  async function call(path, init = {}) {
    const headers = { "x-forwarded-for": "203.0.113.200", ...(init.headers || {}) };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${ORIGIN}/api/v1${path}`, { ...init, headers, redirect: "manual" });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* CSV, Markdown and photo bytes are not JSON */
    }
    return { status: res.status, headers: res.headers, text, json };
  };

const jsonBody = (value) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});

/** Create a token through the admin page and read the plaintext back out of it. */
async function makeToken(c, name = "e2e", scope = "read") {
  const token = csrfOf(await c("/admin/tokens"));
  assert.ok(token, "the admin page carries a CSRF token");
  const res = await c("/admin/tokens", form({ _csrf: token, name, scope }));
  assert.equal(res.status, 201, `token creation should render, got ${res.status}`);
  const made = (res.text.match(/<code class="code" data-token>([^<]+)<\/code>/) || [])[1];
  assert.ok(made && made.startsWith("cosas_"), "the new token is shown once");
  return { token: made, csrf: token };
}

test("api: anonymous callers get JSON 401, and the index needs no token", async () => {
  const anon = api(null);
  const index = await anon("");
  assert.equal(index.status, 200);
  assert.equal(index.json.name, "hacklab-cosas");
  assert.equal(index.json.version, "v1");
  assert.equal(index.json.scope, null, "anonymous index says so");
  assert.match(index.json.docs, /\/api\/v1\/docs$/);
  assert.ok(index.json.capabilities.includes("main-photo"), "clients can detect the main-photo field");
  assert.ok(index.json.capabilities.includes("item-photos"), "clients can detect the full photo list on items");
  assert.ok(index.json.capabilities.includes("public-item"), "clients can detect the keyless item read");

  const health = await anon("/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const items = await anon("/items");
  assert.equal(items.status, 401);
  assert.match(items.headers.get("content-type"), /application\/json/);
  assert.equal(items.json.error.code, "unauthorized");
  assert.match(items.headers.get("www-authenticate") || "", /Bearer/);
  assert.equal((await api("cosas_nonsense")("/items")).status, 401, "a wrong token is 401, not anonymous");

  // CORS is opt-in (`API_CORS_ORIGINS`, §10.1): without it a browser gets no
  // permission header, but the preflight itself still answers 204 and empty.
  const preflight = await anon("/items", { method: "OPTIONS", headers: { origin: "http://elsewhere.example" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.text, "");
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
});

test("api: the docs and the OpenAPI description are served from the repo", async () => {
  const anon = api(null);
  const docs = await anon("/docs");
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get("content-type"), /text\/markdown/);
  assert.match(docs.text, /\/api\/v1/);
  assert.match(docs.text, /Authorization: Bearer cosas_/);
  const spec = await anon("/openapi.json");
  assert.equal(spec.status, 200);
  assert.equal(spec.json.openapi.startsWith("3."), true);
  assert.ok(spec.json.paths["/items"], "the item list is described");
  assert.deepEqual(spec.json.paths["/items/{code}"].get.security, [], "one item is readable without a token");
  assert.ok(spec.json.components.schemas.PublicItem, "the keyless item shape is described");
  assert.match(spec.json.paths["/items/{code}"].get.description, /No token needed/);
  assert.ok(spec.json.paths["/items/{code}/leases"], "loans are described");
  assert.ok(spec.json.components.schemas.Item.properties.main_photo_url, "the item schema describes the main photo");
  assert.ok(spec.json.paths["/leases/{leaseId}/return"], "returns are described");
  assert.ok(spec.json.paths["/members"], "the member directory is described");
  assert.equal(
    spec.json.components.schemas.LoanInput.properties.member_id.type,
    "integer",
    "a loan can name a member",
  );
  assert.equal(spec.json.components.schemas.Member.properties.can_borrow.type, "boolean");
  assert.ok(
    spec.json.components.schemas.Token.properties.scope.enum.includes("kiosk"),
    "the token scope enum offers the tablet scope",
  );
  assert.match(docs.text, /Tablet \(loans only\)/, "the guide explains the kiosk scope");
  assert.match(docs.text, /### Members/, "the guide explains the directory");
  assert.match(docs.text, /member_inactive/);
});

test("api: an admin creates tokens in the web app, and a read token cannot write", async () => {
  const c = await login("admin");
  const page = await c("/admin/tokens");
  assert.equal(page.status, 200);
  assert.match(page.text, /API tokens/);
  assert.match(page.text, /name="scope" value="read"/);

  const { token } = await makeToken(c, "read only", "read");
  const call = api(token);

  const me = await call("/me");
  assert.equal(me.status, 200);
  assert.deepEqual(me.json, { kind: "token", id: me.json.id, name: "read only", scope: "read", role: "member" });

  const list = await call("/items");
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.json.items));
  assert.ok(list.json.items.length > 0, "the inventory the page tests filled is visible");

  const first = list.json.items[0];
  assert.equal(typeof first.code_pretty, "string");
  assert.match(first.sticker_url, /\/r\/[0-9a-z]{16}$/);
  assert.equal(typeof first.for_sale, "boolean");

  const write = await call("/items/2h000000nf6h9ssf/status", jsonBody({ status: "in_use" }));
  assert.equal(write.status, 403);
  assert.match(write.json.error.message, /read-only/);
  assert.equal((await call("/items", jsonBody({ name: "x", category: "y" }))).status, 403);

  // Tokens are admin-only: a member's session and any token are refused.
  const member = await login("member");
  assert.equal((await member("/admin/tokens")).status, 403);
  assert.equal((await call("/tokens")).status, 403);
});

test("api: a write token registers, edits, counts, rebinds and deletes an item", async () => {
  const c = await login("admin");
  const { token } = await makeToken(c, "writer", "write");
  const call = api(token);

  const created = await call("/items", jsonBody({ name: "Taladro", category: "tool", location: "shelf b", qty: 2 }));
  assert.equal(created.status, 201);
  const item = created.json.item;
  assert.equal(item.name, "Taladro");
  assert.equal(item.qty, 2);
  assert.equal(item.for_sale, false);
  assert.equal(item.deleted, false);
  assert.equal(created.headers.get("location"), `/api/v1/items/${item.code.toLowerCase()}`);

  const read = await call(`/items/${item.code}`);
  assert.equal(read.status, 200);
  assert.equal(read.json.item.id, item.id);

  // The sticker code alone reads the public shape; the sensitive fields stay
  // behind a credential (§8.3/§8.12).
  const anon = api(null);
  const pub = await anon(`/items/${item.code}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.json.item.name, "Taladro");
  assert.equal(pub.json.item.location, "shelf b");
  assert.equal(pub.json.item.id, undefined, "the database id is not public");
  assert.equal(pub.json.item.model, undefined);
  assert.equal(pub.json.item.serial, undefined);
  assert.equal(pub.json.item.notes, undefined);
  assert.equal(pub.json.item.main_photo_url, undefined);
  assert.equal(pub.json.item.photos, undefined, "the public shape exposes no photo URLs");
  assert.equal((await api("cosas_nonsense")(`/items/${item.code}`)).status, 401, "a bad token is not anonymous");
  assert.equal((await anon("/items")).status, 401, "the list still needs a credential");

  const patched = await call(`/items/${item.code}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ location: "shelf c", for_sale: true }),
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.item.location, "shelf c");
  assert.equal(patched.json.item.for_sale, true);
  assert.equal(patched.json.item.name, "Taladro", "PATCH keeps the fields it does not mention");

  const bad = await call(`/items/${item.code}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "sold" }),
  });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.error.code, "validation");
  assert.ok(bad.json.error.fields.status, "the offending field is named");

  const qty = await call(`/items/${item.code}/qty`, jsonBody({ delta: -1 }));
  assert.equal(qty.status, 200);
  assert.equal(qty.json.item.qty, 1);
  assert.equal((await call(`/items/${item.code}/qty`, jsonBody({ qty: 5, delta: 1 }))).status, 422);

  const status = await call(`/items/${item.code}/status`, jsonBody({ status: "broken" }));
  assert.equal(status.status, 200);
  assert.equal(status.json.item.status, "broken");

  const codes = await call("/codes?n=3");
  assert.equal(codes.status, 200);
  assert.equal(codes.json.codes.length, 3);
  assert.equal(new Set(codes.json.codes.map((x) => x.code)).size, 3, "fresh codes are distinct");
  assert.equal((await call("/codes?n=0")).status, 422);

  const rebind = await call(`/items/${item.code}/rebind`, jsonBody({}));
  assert.equal(rebind.status, 200);
  assert.equal(rebind.json.old_code, item.code);
  assert.notEqual(rebind.json.item.code, item.code);
  assert.equal((await call(`/items/${item.code}`)).status, 410, "the old sticker is retired");
  assert.equal((await anon(`/items/${item.code}`)).status, 410, "the keyless read keeps the 410 for a retired sticker");

  const live = rebind.json.item.code;
  assert.equal((await call(`/items/${live}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/items/${live}`)).status, 410, "deleted items are 410, not 404");
  const restored = await call(`/items/${live}/restore`, jsonBody({}));
  assert.equal(restored.status, 200);
  assert.equal(restored.json.item.deleted, false);

  // Rebinding again to a code that is already live is a conflict, not a crash.
  const taken = await call("/items", jsonBody({ name: "Ocupado", category: "tool" }));
  assert.equal(taken.status, 201);
  const clash = await call("/items", jsonBody({ name: "Choque", category: "tool", code: taken.json.item.code }));
  assert.equal(clash.status, 409);
  assert.equal(clash.json.error.code, "conflict");
  assert.equal((await call("/items", jsonBody({ name: "" }))).status, 422);
});

test("api: photos upload as multipart or as a data URL, and download as bytes", async () => {
  const c = await login("admin");
  const { token } = await makeToken(c, "photos", "write");
  const call = api(token);

  const made = await call("/items", jsonBody({ name: "Con foto", category: "sbc" }));
  const code = made.json.item.code;
  assert.equal(made.json.item.main_photo_url, null, "an item with no photos has no main photo");

  const dataUrl = await call(`/items/${code}/photos`, jsonBody({ photo: `data:image/png;base64,${PNG.toString("base64")}` }));
  assert.equal(dataUrl.status, 201);
  assert.equal(dataUrl.json.photos.length, 1);
  const photoId = dataUrl.json.photos[0].id;
  assert.match(dataUrl.json.photos[0].url, new RegExp(`/api/v1/items/${code.toLowerCase()}/photos/${photoId}$`));
  assert.equal(dataUrl.json.item.main_photo_url, dataUrl.json.photos[0].url, "the first photo is the main one");
  assert.deepEqual(dataUrl.json.item.photos, dataUrl.json.photos, "the item carries every photo URL");

  const list = await call(`/items/${code}/photos`);
  assert.equal(list.json.photos.length, 1);

  const bytes = await call(`/items/${code}/photos/${photoId}`);
  assert.equal(bytes.status, 200);
  assert.match(bytes.headers.get("content-type"), /image\/png/);
  assert.equal(Buffer.from(bytes.text, "binary").length > 0, true);

  const multi = new FormData();
  multi.append("photo", new Blob([JPEG], { type: "image/jpeg" }), "a.jpg");
  multi.append("photo", new Blob([JPEG], { type: "image/jpeg" }), "b.jpg");
  const uploaded = await call(`/items/${code}/photos`, { method: "POST", body: multi });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.json.photos.length, 2, "one request can carry several photos");
  assert.equal(uploaded.json.item.main_photo_url, dataUrl.json.photos[0].url, "adding photos does not change the main one");
  assert.equal(uploaded.json.item.photos.length, 3, "the item lists all photos in display order");
  assert.equal(uploaded.json.item.photos[0].id, photoId, "the new photos follow the existing one");

  assert.equal((await call(`/items/${code}/photos`, jsonBody({ photo: "not-a-data-url" }))).status, 422);
  assert.equal((await call(`/items/${code}/photos/999999`, { method: "DELETE" })).status, 404);
  assert.equal((await call(`/items/${code}/photos/${photoId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/items/${code}/photos/${photoId}`)).status, 404);
  const afterDelete = await call(`/items/${code}`);
  assert.equal(afterDelete.json.item.main_photo_url, uploaded.json.photos[0].url, "the next photo becomes the main one");
  assert.equal(afterDelete.json.item.photos.length, 2);
  assert.equal(afterDelete.json.item.photos[0].url, uploaded.json.photos[0].url);
  const listed = await call(`/items?q=${encodeURIComponent("Con foto")}`);
  assert.equal(listed.json.items[0].main_photo_url, uploaded.json.photos[0].url, "the list carries the same main photo");
  assert.deepEqual(listed.json.items[0].photos, afterDelete.json.item.photos, "the list carries every photo URL");
});

test("api: bulk updates, filters, pagination and CSV match the web app", async () => {
  const c = await login("admin");
  const { token } = await makeToken(c, "bulk", "write");
  const call = api(token);

  const made = [];
  for (const name of ["Bulk uno", "Bulk dos"]) {
    const r = await call("/items", jsonBody({ name, category: "bulkcat", location: "piso 1" }));
    assert.equal(r.status, 201);
    made.push(r.json.item);
  }

  const bulk = await call("/bulk", jsonBody({ ids: made.map((i) => i.id), fields: { location: "piso 2", for_sale: true } }));
  assert.equal(bulk.status, 200);
  assert.equal(bulk.json.updated, 2);

  const filtered = await call("/items?category=bulkcat&for_sale=1");
  assert.equal(filtered.json.total, 2);
  assert.ok(filtered.json.items.every((i) => i.location === "piso 2" && i.for_sale === true));

  const paged = await call("/items?per_page=1&page=2");
  assert.equal(paged.json.per_page, 1);
  assert.equal(paged.json.items.length, 1);
  assert.ok(paged.json.pages >= 2);

  assert.equal((await call("/items?per_page=100000")).json.per_page, 200, "per_page is capped");
  assert.equal((await call("/bulk", jsonBody({ ids: [], fields: {} }))).status, 422);

  const csv = await call("/export.csv");
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  assert.match(csv.headers.get("content-disposition"), /attachment; filename="cosas-\d{4}-\d\d-\d\d\.csv"/);
  const header = csv.text.split("\r\n")[0];
  assert.equal(
    header,
    "code,name,category,model,serial,location,status,held_by,thanks_to,for_sale,qty,notes,photos,created_at,updated_at",
  );
  assert.match(csv.text, /"Bulk uno"/);
});

test("api: revoking a token stops it at once, and unknown routes stay JSON", async () => {
  const c = await login("admin");
  const { token, csrf } = await makeToken(c, "short lived", "read");
  const call = api(token);
  assert.equal((await call("/me")).status, 200);

  const page = await c("/admin/tokens");
  const id = (page.text.match(/action="\/admin\/tokens\/(\d+)\/revoke"/g) || [])
    .map((a) => Number(a.match(/(\d+)/)[1]))
    .find((n) => page.text.includes(`${n}/revoke`));
  assert.ok(id, "the list has a revoke form");
  const revoked = await c(`/admin/tokens/${id}/revoke`, form({ _csrf: csrf }));
  assert.equal(revoked.status, 302);
  assert.match(revoked.headers.get("location"), /\/admin\/tokens\?revoked=/);

  assert.equal((await call("/me")).status, 401, "the revoked token is dead");
  assert.equal((await call("/items")).status, 401);

  const anon = api(null);
  const missing = await anon("/nope");
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, "not_found");
  assert.match(missing.headers.get("content-type"), /application\/json/);
  const wrongMethod = await anon("/me", { method: "DELETE" });
  assert.ok([401, 404, 405].includes(wrongMethod.status));
});

test("api: token management over the API needs an admin session, not a token", async () => {
  const c = await login("admin");
  const { token: writeToken } = await makeToken(c, "admin-ish", "write");
  assert.equal((await api(writeToken)("/tokens")).status, 403, "a write token is not an admin session");

  // The same admin session that owns the cookie jar can use the API directly.
  const asSession = async (path, init = {}) => c(`/api/v1${path}`, init);
  const listed = await asSession("/tokens");
  assert.equal(listed.status, 200);
  const parsed = JSON.parse(listed.text);
  assert.ok(parsed.tokens.length >= 1);
  assert.ok(parsed.tokens.every((t) => typeof t.prefix === "string" && !("hash" in t)), "hashes never leave the server");

  const created = await asSession("/tokens", jsonBody({ name: "via api", scope: "read" }));
  assert.equal(created.status, 201);
  const body = JSON.parse(created.text);
  assert.match(body.token, /^cosas_/);
  assert.match(body.warning, /not shown again/);
  assert.equal((await api(body.token)("/me")).status, 200, "the token works immediately");

  const revoked = await asSession(`/tokens/${body.id}`, { method: "DELETE" });
  assert.equal(revoked.status, 200);
  assert.equal((await api(body.token)("/me")).status, 401);
});

// ---------------------------------------------------------------- leases (§8.14)

/** Register an item through the sticker flow and return its code. */
async function registerItem(c, { leaseable = false, qty = "1", name = "Lendable", category = "tool", location = "" } = {}) {
  const [code] = codesOf(await c("/codes?n=1"));
  const token = csrfOf(await c(`/r/${code}`));
  const fields = { _csrf: token, name, category, qty };
  if (location) fields.location = location;
  if (leaseable) fields.leaseable = "1";
  const res = await c(`/r/${code}/register`, form(fields));
  assert.equal(res.status, 302, `register ${code}: ${res.text.slice(0, 200)}`);
  return code;
}

test("lease: a member lends an item from their phone, and the shelf count drops", async () => {
  const admin = await login("admin");
  const code = await registerItem(admin, { leaseable: true, qty: "5", name: "Taladro prestable" });

  const member = await login("member");
  const page = await member(`/r/${code}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /class="panel lease-panel"/, "a member sees the loan panel");
  assert.match(page.text, /name="hours" value="168"/, "duration presets are offered");
  assert.doesNotMatch(page.text, /\/rebind|\/delete/, "a member still cannot edit the item");

  const token = csrfOf(page);
  const start = await member(`/r/${code}/lease`, form({ _csrf: token, hours: "4", qty: "2" }));
  assert.equal(start.status, 302);
  assert.match(start.headers.get("location"), /flash=leased/);

  const after = await member(`/r/${code}?flash=leased`);
  assert.match(after.text, /Loan started\./, "the flash says it worked");
  assert.match(after.text, /badge in_use/);
  assert.match(after.text, /data-qty-value>3</, "two of the five units left");

  // Only the tablet and admins close a loan; a phone cannot.
  const leaseId = (after.text.match(/action="\/lease\/(\d+)\/return"/) || [])[1];
  assert.equal(leaseId, undefined, "a member gets no return button");
  const refused = await member("/lease/1/return", form({ _csrf: token }));
  assert.equal(refused.status, 403);

  // The admin's page lists the loan and can close it.
  const leases = await admin("/leases");
  assert.equal(leases.status, 200);
  assert.match(leases.text, /Taladro prestable/);
  assert.match(leases.text, /class="list leases"/);
  const id = (leases.text.match(/action="\/lease\/(\d+)\/return"/) || [])[1];
  assert.ok(id, "the admin has a return form");
  const back = await admin(`/lease/${id}/return`, form({ _csrf: csrfOf(leases) }));
  assert.equal(back.status, 302);
  assert.match(back.headers.get("location"), /flash=returned/);

  const freed = await admin(`/r/${code}`);
  assert.match(freed.text, /data-qty-value>5</, "every unit is back");
  assert.match(freed.text, /badge available/);
});

test("lease: an item that is not marked lendable refuses the form and the POST", async () => {
  const admin = await login("admin");
  const code = await registerItem(admin, { leaseable: false, qty: "1", name: "No prestable" });
  const member = await login("member");
  const page = await member(`/r/${code}`);
  assert.doesNotMatch(page.text, /lease-panel/, "no panel on a non-lendable item");
  const res = await member(`/r/${code}/lease`, form({ _csrf: csrfOf(page), hours: "1" }));
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location"), /lease_err=not_leaseable/);

  // Asking for the whole stock is fine; asking for more than there is is not.
  await admin(`/r/${code}/edit`, form({ _csrf: csrfOf(await admin(`/r/${code}?edit=1`)), name: "No prestable", category: "tool", qty: "1", leaseable: "1" }));
  const again = await member(`/r/${code}`);
  const over = await member(`/r/${code}/lease`, form({ _csrf: csrfOf(again), hours: "1", qty: "9" }));
  assert.match(over.headers.get("location"), /lease_err=no_qty/);
});

test("lease: the tablet uses a kiosk token to lend and to take the return", async () => {
  const admin = await login("admin");
  const code = await registerItem(admin, { leaseable: true, qty: "3", name: "Multimetro tablet" });
  const { token } = await makeToken(admin, "kiosk tablet", "kiosk");
  const kiosk = api(token);

  const me = await kiosk("/me");
  assert.equal(me.status, 200);
  assert.equal(me.json.scope, "kiosk");

  const lower = code.toLowerCase();
  // §8.15: the tablet names a member; a typed name is not accepted from a kiosk.
  const noMember = await kiosk(`/items/${lower}/leases`, jsonBody({ borrower: "Sara", hours: 2, qty: 1 }));
  assert.equal(noMember.status, 422, "kiosk needs member_id");
  assert.equal(noMember.json.error.fields.member_id, "required for kiosk");

  const members = await kiosk("/members");
  assert.equal(members.status, 200, "the tablet picks from the member list");
  const sara = members.json.members.find((m) => m.username === "mockadmin");
  assert.ok(sara, "the admin who logged in is in the directory");
  assert.equal(sara.can_borrow, true);

  const start = await kiosk(`/items/${lower}/leases`, jsonBody({ member_id: sara.id, hours: 2, qty: 1 }));
  assert.equal(start.status, 201, `kiosk lend: ${start.text.slice(0, 300)}`);
  assert.equal(start.json.lease.channel, "kiosk");
  assert.equal(start.json.lease.borrower, sara.display_name, "the loan names the member");
  assert.equal(start.json.lease.member_id, sara.id);
  assert.equal(start.json.lease.overdue, false);
  assert.equal(start.json.item.qty, 2);
  assert.equal(start.json.item.status, "in_use");

  // The kiosk sees what is out, and no history at all (§8.15).
  const listed = await kiosk(`/items/${lower}/leases`);
  assert.equal(listed.status, 200, "the tablet sees who has it now");
  assert.equal(listed.json.open.length, 1);
  assert.equal(listed.json.history, undefined, "no history on the tablet");
  assert.equal((await kiosk("/leases")).status, 403, "nor the admin list");

  // A kiosk token may only touch loans: no edits, no new items, no token admin.
  assert.equal((await kiosk(`/items/${lower}`, { ...jsonBody({ notes: "x" }), method: "PATCH" })).status, 403);
  assert.equal((await kiosk("/items", jsonBody({ name: "x", category: "y" }))).status, 403);
  assert.equal((await kiosk("/tokens")).status, 403);
  assert.equal((await kiosk("/items")).status, 200, "reading the inventory stays allowed");

  const back = await kiosk(`/leases/${start.json.lease.id}/return`, jsonBody({}));
  assert.equal(back.status, 200, `kiosk return: ${back.text.slice(0, 300)}`);
  assert.equal(back.json.lease.return_channel, "kiosk");
  assert.equal(back.json.item.qty, 3);
  assert.equal(back.json.item.status, "available");
  assert.equal((await kiosk(`/leases/${start.json.lease.id}/return`, jsonBody({}))).status, 409, "a closed loan stays closed");
  assert.equal((await kiosk("/leases/999999/return", jsonBody({}))).status, 404);
});

test("members: logins are upserted, the directory filters, and a stale member cannot borrow", async () => {
  const admin = await login("admin");
  await login("member"); // writes/refreshes the member row for mock-user-uuid-00002
  const { token } = await makeToken(admin, "member reader", "write");
  const call = api(token);

  const all = await call("/members?per_page=200");
  assert.equal(all.status, 200);
  const adminRow = all.json.members.find((m) => m.username === "mockadmin");
  const memberRow = all.json.members.find((m) => m.username === "mockmember");
  assert.ok(adminRow && memberRow, "both logins are in the directory");
  assert.equal(adminRow.can_borrow, true, "a fresh login can borrow");
  assert.ok(adminRow.last_login_at, "the timestamp is exposed");
  assert.equal(adminRow.sub, undefined, "the OIDC subject never leaves the server");
  assert.equal(adminRow.email, undefined, "nor the email");

  const filtered = await call("/members?q=MOCKMEMBER");
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.json.members.map((m) => m.username), ["mockmember"], "q is a case-insensitive substring");
  assert.equal(typeof filtered.json.total, "number");
  assert.equal((await call("/members?q=nobodyhere")).json.total, 0);

  // A read token cannot browse people, and neither can a browser member session.
  const { token: readOnly } = await makeToken(admin, "reader for members", "read");
  assert.equal((await api(readOnly)("/members")).status, 403);
  assert.equal((await (await login("member"))("/api/v1/members")).status, 403);

  // Lending by member: the name comes from the directory, never from the body.
  const code = await registerItem(admin, { leaseable: true, qty: "2", name: "Prestable miembros" });
  const lower = code.toLowerCase();
  const clash = await call(`/items/${lower}/leases`, jsonBody({ member_id: memberRow.id, borrower: "Sara", hours: 1 }));
  assert.equal(clash.status, 422, "borrower and member_id are exclusive");
  assert.equal(clash.json.error.fields.borrower, "xor member_id");

  const unknown = await call(`/items/${lower}/leases`, jsonBody({ member_id: 999999, hours: 1 }));
  assert.equal(unknown.status, 422);
  assert.equal(unknown.json.error.fields.member_id, "unknown");

  const ok = await call(`/items/${lower}/leases`, jsonBody({ member_id: memberRow.id, hours: 1 }));
  assert.equal(ok.status, 201, ok.text.slice(0, 300));
  assert.equal(ok.json.lease.borrower, memberRow.display_name);
  assert.equal(ok.json.lease.member_id, memberRow.id);
  assert.equal(ok.json.item.held_by, memberRow.display_name);

  // Closing the loan is unchanged by the member link.
  const back = await call(`/leases/${ok.json.lease.id}/return`, jsonBody({}));
  assert.equal(back.status, 200);
  assert.equal(back.json.lease.returned_at !== null, true);
  assert.equal(back.json.lease.member_id, memberRow.id, "the member link survives the return");

  // The session path still lends to a typed name, and stores no member.
  const typed = await call(`/items/${lower}/leases`, jsonBody({ borrower: "Walk-in", hours: 1 }));
  assert.equal(typed.status, 201);
  assert.equal(typed.json.lease.member_id, null);

  // A member who has not signed in for 30 days cannot borrow (§8.15). The clock is
  // the only thing in the way, so rewind the stored login and ask again.
  const db = new DatabaseSync(join(dir, "cosas.db"));
  try {
    const old = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
    db.prepare("UPDATE members SET last_login_at = ? WHERE id = ?").run(old, memberRow.id);
  } finally {
    db.close();
  }
  const stale = await call("/members?q=mockmember");
  assert.equal(stale.json.members[0].can_borrow, false, "31 days old is out of the window");
  const refused = await call(`/items/${lower}/leases`, jsonBody({ member_id: memberRow.id, hours: 1 }));
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.code, "member_inactive");
  assert.equal(refused.json.error.fields.member_id, "inactive");
  assert.match(refused.json.error.message, /30 days/);
  // The refusal changed nothing on the shelf.
  const after = await call(`/items/${lower}`);
  assert.equal(after.json.item.qty, 1, "only the Walk-in loan left");
  // Signing in again refreshes the window.
  await login("member");
  assert.equal((await call("/members?q=mockmember")).json.members[0].can_borrow, true);
});

test("tokens: only a kiosk token's create page carries the setup QR", async () => {
  const admin = await login("admin");
  const read = await makeToken(admin, "qr read", "read");
  assert.equal((await admin("/admin/tokens")).text.includes("data-setup-qr"), false, "the list page has no QR");
  // The one-time page for a read token: re-render it by creating one and inspecting the answer.
  const readRes = await admin("/admin/tokens", form({ _csrf: read.csrf, name: "qr read again", scope: "read" }));
  assert.equal(readRes.status, 201);
  assert.doesNotMatch(readRes.text, /data-setup-qr/, "a read token needs no tablet setup");

  const kioskRes = await admin("/admin/tokens", form({ _csrf: read.csrf, name: "qr kiosk", scope: "kiosk" }));
  assert.equal(kioskRes.status, 201);
  assert.match(kioskRes.text, /data-setup-qr/, "the tablet gets a QR");
  assert.match(kioskRes.text, /This QR contains a credential/, "with the warning");
  const payload = (kioskRes.text.match(/data-setup-payload>([^<]+)<\/code>/) || [])[1];
  assert.ok(payload, "the payload is copyable text");
  // The page escapes `&` as `&amp;`; a browser shows (and copies) the real text.
  const url = new URL(payload.replace(/&amp;/g, "&"));
  assert.equal(url.protocol, "cosas:");
  assert.equal(url.host, "setup");
  assert.equal(url.searchParams.get("v"), "1");
  assert.equal(url.searchParams.get("url"), `${ORIGIN}/api/v1`);
  assert.equal(url.searchParams.get("kiosk"), "1");
  assert.match(url.searchParams.get("token"), /^cosas_/, "the payload carries the fresh token");

  // The payload works: the tablet can set itself up from it alone.
  const tablet = api(url.searchParams.get("token"));
  assert.equal((await tablet("/me")).json.scope, "kiosk");
  assert.equal((await tablet("/members")).status, 200);
});

test("lease: the write API and the admin list agree, and the CSV gains no lease columns", async () => {
  const admin = await login("admin");
  const code = await registerItem(admin, { leaseable: true, qty: "2", name: "Prestable api" });
  const { token } = await makeToken(admin, "lease writer", "write");
  const call = api(token);

  const items = await call("/items?q=Prestable api");
  assert.equal(items.json.items[0].leaseable, true, "the flag is part of the item JSON");

  const lower = code.toLowerCase();
  const scoped = await call(`/items/${lower}/leases`);
  assert.equal(scoped.status, 200, "a write token acts as an admin for reads");
  assert.deepEqual(scoped.json.open, [], "nobody has it out yet");

  const bad = await call(`/items/${lower}/leases`, jsonBody({ borrower: "", hours: 0 }));
  assert.equal(bad.status, 422);
  assert.ok(bad.json.error.fields.borrower, "a borrower is required");
  assert.ok(bad.json.error.fields.hours, "hours must be positive");

  // The same tenant session that owns the cookie jar can browse loans as an admin.
  const asSession = (path) => admin(`/api/v1${path}`);
  const listed = await asSession("/leases?state=all");
  assert.equal(listed.status, 200);
  const parsed = JSON.parse(listed.text);
  assert.ok(parsed.leases.every((l) => typeof l.code_pretty === "string" && "overdue" in l));
  assert.equal(typeof parsed.overdue, "number", "the overdue count rides along");

  const csv = await call("/export.csv");
  assert.doesNotMatch(csv.text.split("\r\n")[0], /lease|due_at/, "the export keeps its 15 columns");
});

/** Run the public app client's authorization-code + PKCE flow against the mock. */
async function appLogin(as = "admin") {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(12).toString("base64url");
  const url = new URL(`http://127.0.0.1:${IDP}/oauth2/openid/r00thouse/ui/oauth2`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", "r00thouse");
  url.searchParams.set("redirect_uri", "r00thouse://oidc/callback");
  url.searchParams.set("scope", "openid profile cosas_read");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (as === "member") url.searchParams.set("as", "member");
  const auth = await fetch(url, { redirect: "manual" });
  assert.equal(auth.status, 302);
  const back = new URL(auth.headers.get("location"));
  assert.equal(back.protocol, "r00thouse:");
  assert.equal(back.searchParams.get("state"), state);
  const code = back.searchParams.get("code");
  assert.ok(code);

  const token = await fetch(`http://127.0.0.1:${IDP}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "r00thouse://oidc/callback",
      client_id: "r00thouse",
      code_verifier: verifier,
    }),
  });
  assert.equal(token.status, 200, "the public client needs no secret");
  return token.json();
}

test("api: a personal Kanidm token is introspected and acts as its user", async () => {
  const admin = await appLogin("admin");
  const member = await appLogin("member");

  const me = await fetch(`${ORIGIN}/api/v1/me`, { headers: { authorization: `Bearer ${admin.access_token}` } });
  assert.equal(me.status, 200);
  const who = await me.json();
  assert.equal(who.kind, "oidc");
  assert.equal(who.sub, "mock-user-uuid-00001");
  assert.equal(who.scope, "write", "the supplemental admin scope maps to write");
  assert.equal(who.role, "admin");

  const read = await fetch(`${ORIGIN}/api/v1/me`, { headers: { authorization: `Bearer ${member.access_token}` } });
  const readWho = await read.json();
  assert.equal(readWho.scope, "read");
  assert.equal(readWho.role, "member");
  assert.equal((await fetch(`${ORIGIN}/api/v1/members`, { headers: { authorization: `Bearer ${member.access_token}` } })).status, 403);
  assert.equal((await fetch(`${ORIGIN}/api/v1/tokens`, { headers: { authorization: `Bearer ${admin.access_token}` } })).status, 403);

  const refreshed = await fetch(`http://127.0.0.1:${IDP}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: member.refresh_token,
      client_id: "r00thouse",
    }),
  });
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json();
  const again = await fetch(`${ORIGIN}/api/v1/me`, { headers: { authorization: `Bearer ${next.access_token}` } });
  assert.equal((await again.json()).sub, "mock-user-uuid-00002");

  assert.equal((await fetch(`${ORIGIN}/api/v1/me`, { headers: { authorization: "Bearer not-a-token" } })).status, 401);
});

// ---------------------------------------------------------------- events (§8.14a)

test("event: an admin reserves, a member scans out/check/return, and the shelf is restored", async () => {
  const admin = await login("admin");
  const code = await registerItem(admin, {
    leaseable: true,
    qty: "2",
    name: "Proyector de evento",
    category: "video",
    location: "Shelf E",
  });

  const newPage = await admin("/events/new");
  assert.equal(newPage.status, 200);
  const created = await admin("/events/new", form({
    _csrf: csrfOf(newPage),
    name: "Feria del barrio",
    place: "Plaza",
    starts_at: "2026-06-01T09:00",
    ends_at: "2026-06-02T18:00",
    notes: "Puesto de la asociación",
  }));
  assert.equal(created.status, 302, created.text.slice(0, 900));
  const id = (created.headers.get("location").match(/^\/events\/(\d+)/) || [])[1];
  assert.ok(id, "the new event redirects to its page");

  let detail = await admin(`/events/${id}`);
  assert.match(detail.text, /Feria del barrio/);
  assert.match(detail.text, /Jun 1, 2026, 9:00 AM/, "event dates are shown in La Paz time");
  const added = await admin(`/events/${id}/items`, form({ _csrf: csrfOf(detail), code, qty: "2" }));
  assert.equal(added.status, 302);
  assert.match(added.headers.get("location"), /flash=event_item_added/);

  detail = await admin(`/events/${id}`);
  assert.match(detail.text, /Proyector de evento/);
  assert.match(detail.text, /Reserved/);
  const started = await admin(`/events/${id}/start`, form({ _csrf: csrfOf(detail) }));
  assert.equal(started.status, 302);
  assert.match(started.headers.get("location"), /flash=event_started/);

  const member = await login("member");
  assert.equal((await member("/events/new")).status, 403, "members cannot create events");
  const scanOut = await member(`/events/${id}/scan?mode=out`);
  assert.equal(scanOut.status, 200);
  assert.match(scanOut.text, /data-scanner-endpoint="\/events\/\d+\/scan"/);
  const out = await member(`/events/${id}/scan`, form({ _csrf: csrfOf(scanOut), mode: "out", code }));
  assert.equal(out.status, 302);
  assert.match(out.headers.get("location"), /flash=event_out/);

  const held = await member(`/r/${code}`);
  assert.match(held.text, /event-hold-panel/, "the item shows where it is held");
  assert.doesNotMatch(held.text, /lease-panel/, "a held item cannot also be lent");
  assert.match(held.text, /data-qty-value>0</, "both units left the shelf");

  const checkPage = await member(`/events/${id}/scan?mode=check`);
  assert.equal(checkPage.status, 200);
  const checked = await member(`/events/${id}/scan`, form({ _csrf: csrfOf(checkPage), mode: "check", code }));
  assert.equal(checked.status, 302);
  assert.match(checked.headers.get("location"), /flash=event_checked/);

  const returnPage = await member(`/events/${id}/scan?mode=return`);
  const returned = await member(`/events/${id}/scan`, form({ _csrf: csrfOf(returnPage), mode: "return", code }));
  assert.equal(returned.status, 302);
  assert.match(returned.headers.get("location"), /flash=event_returned/);

  const freed = await member(`/r/${code}`);
  assert.match(freed.text, /data-qty-value>2</, "the shelf count is back");
  assert.match(freed.text, /Shelf E/);
  assert.match(freed.text, /badge available/);

  detail = await admin(`/events/${id}`);
  const closed = await admin(`/events/${id}/close`, form({ _csrf: csrfOf(detail) }));
  assert.equal(closed.status, 302);
  assert.match(closed.headers.get("location"), /flash=event_closed/);
  assert.match((await admin(`/events/${id}`)).text, /Closed/);
});

test("api: events are readable with read scope but written with write; kiosk is refused", async () => {
  const admin = await login("admin");
  const { token: write } = await makeToken(admin, "event writer", "write");
  const { token: read } = await makeToken(admin, "event reader", "read");
  const { token: kiosk } = await makeToken(admin, "event kiosk", "kiosk");
  const call = api(write);

  const made = await call("/items", jsonBody({ name: "Altavoz de evento", category: "audio", qty: 2, location: "Shelf F" }));
  assert.equal(made.status, 201);
  const item = made.json.item;

  const event = await call("/events", jsonBody({
    name: "Concierto",
    place: "Patio",
    starts_at: "2026-08-01T18:00:00.000Z",
    ends_at: "2026-08-01T23:00:00.000Z",
  }));
  assert.equal(event.status, 201);
  const id = event.json.event.id;
  assert.equal(event.headers.get("location"), `/api/v1/events/${id}`);
  assert.equal(event.json.event.state, "planned");

  const added = await call(`/events/${id}/items`, jsonBody({ code: item.code, qty: 2 }));
  assert.equal(added.status, 201);
  assert.equal(added.json.event_item.state, "reserved");
  assert.equal((await call(`/events/${id}/items`, jsonBody({ code: item.code }))).status, 409);

  assert.equal((await call(`/events/${id}/start`, jsonBody({}))).status, 200);
  const out = await call(`/events/${id}/items/${item.code}/out`, jsonBody({}));
  assert.equal(out.status, 200);
  assert.equal(out.json.item.state, "out");
  assert.equal(out.json.counts.out, 1);
  assert.equal((await call(`/events/${id}/items/${item.code}/out`, jsonBody({}))).json.already, true);

  const check = await call(`/events/${id}/items/${item.code}/check`, jsonBody({}));
  assert.equal(check.status, 200);
  assert.ok(check.json.item.last_checked_at);
  const missing = await call(`/events/${id}/items/${item.code}/missing`, jsonBody({ missing: true }));
  assert.equal(missing.status, 200);
  assert.equal(missing.json.item.missing, true);

  const returned = await call(`/events/${id}/items/${item.code}/return`, jsonBody({}));
  assert.equal(returned.status, 200);
  assert.equal(returned.json.item.state, "returned");
  assert.equal(returned.json.item.item_qty, 2);
  assert.equal(returned.json.item.item_location, "Shelf F");
  assert.equal((await call(`/events/${id}/close`, jsonBody({}))).status, 200);

  const readCall = api(read);
  assert.equal((await readCall("/events")).status, 200);
  assert.equal((await readCall(`/events/${id}`)).status, 200);
  assert.equal((await readCall("/events", jsonBody({ name: "Nope", starts_at: "2026-01-01T00:00:00Z", ends_at: "2026-01-02T00:00:00Z" }))).status, 403);
  assert.equal((await api(kiosk)("/events")).status, 403);
});

test("planner: a member builds a plan with autosaves and stale writes are refused (§8.17)", async () => {
  const anon = client();
  assert.equal((await anon("/planner")).status, 403, "the planner needs a signed-in member");
  const admin = await login("admin");
  const code = await registerItem(admin, { name: "Monitor de taller", category: "video", location: "Shelf P" });
  const itemToken = csrfOf(await admin(`/r/${code}`));
  for (let i = 0; i < 2; i += 1) {
    const upload = await admin(`/r/${code}/photo`, form({ _csrf: itemToken, photo_data: `data:image/png;base64,${PNG.toString("base64")}` }));
    assert.equal(upload.status, 302);
  }
  const member = await login("member");
  const page = await member("/planner");
  assert.equal(page.status, 200);
  assert.match(page.text, /data-planner-app/);
  assert.match(page.text, /data-planner-board/);
  const csrf = csrfOf(page);

  const search = await member("/planner/api/search", form({ _csrf: csrf, q: "Monitor de taller" }));
  assert.equal(search.status, 200);
  const found = JSON.parse(search.text);
  assert.equal(found.total, 1);
  const item = found.items[0];
  assert.equal(item.code.toLowerCase(), code);
  assert.equal(item.photos.length, 2, "search results carry every photo");
  assert.match(item.photo_url, new RegExp(`/photo/${code}/`), "and keep the main photo");

  const plannerPage = await member("/planner");
  assert.match(plannerPage.text, /data-gallery-dialog/, "the photo viewer is rendered on the planner");
  assert.match(plannerPage.text, /data-gallery-img/, "with an image stage");

  const created = await member("/planner/new", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ _csrf: csrf, name: "Feria" }).toString(),
  });
  assert.equal(created.status, 200);
  const plan = JSON.parse(created.text).plan;
  assert.equal(plan.name, "Feria");
  assert.equal(plan.revision, 1);
  const afterCreate = await member("/planner");
  assert.equal(afterCreate.status, 302, "/planner reopens the last plan");
  assert.equal(afterCreate.headers.get("location"), `/planner/${plan.id}`);

  const mutate = (payload) => member("/planner/api/mutate", form({ _csrf: csrf, payload: JSON.stringify(payload) }));
  let res = await mutate({ plan_id: plan.id, revision: plan.revision, action: "add_box", input: { label: "Mesa 1", x: 100, y: 100 } });
  assert.equal(res.status, 200);
  let state = JSON.parse(res.text).plan;
  const box = state.boxes[0];
  assert.equal(box.label, "Mesa 1");

  res = await mutate({ plan_id: plan.id, revision: state.revision, action: "add_item", input: { item_id: item.id, box_id: box.id, x: 0, y: 0 } });
  assert.equal(res.status, 200);
  state = JSON.parse(res.text).plan;
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].name, "Monitor de taller");
  assert.equal(state.items[0].box_id, box.id);

  res = await mutate({ plan_id: plan.id, revision: plan.revision, action: "rename_plan", input: { name: "Stale" } });
  assert.equal(res.status, 409, "a stale revision never overwrites a newer save");
  assert.equal(JSON.parse(res.text).error, "stale_revision");

  const detail = await member(`/planner/${plan.id}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Feria/);
  assert.match(detail.text, /Monitor de taller/);
  assert.match(detail.text, /class="planner-card-photo planner-photo-gallery"/, "the card photo opens the gallery");
  assert.match(detail.text, /data-photos="\[/, "the card carries all its photo URLs");
  assert.match(detail.text, /data-planner-open/, "the toolbar keeps its Open button");
  assert.match(detail.text, /class="button planner-plan-open" href="\/planner\/\d+">Open</, "each saved plan has an Open button");
  const plans = JSON.parse((await member("/planner/api/plans")).text).plans;
  assert.ok(plans.some((p) => p.id === plan.id && p.item_count === 1));

  const second = JSON.parse((await member("/planner/new", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ _csrf: csrf, name: "Otro" }).toString(),
  })).text).plan;
  assert.equal((await member("/planner")).headers.get("location"), `/planner/${second.id}`, "creating a plan makes it the last one");
  assert.equal((await member(`/planner/${plan.id}`)).status, 200);
  assert.equal((await member("/planner")).headers.get("location"), `/planner/${plan.id}`, "opening a plan makes it the last one");
  assert.equal((await admin("/planner")).status, 200, "the last plan is remembered per member");

  res = await mutate({ plan_id: plan.id, revision: state.revision, action: "delete_plan", input: {} });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.text).deleted, true);
  assert.equal((await member(`/planner/${plan.id}`)).status, 404);
  const afterDelete = await member("/planner");
  assert.equal(afterDelete.status, 200, "a deleted last plan falls back to the empty planner");
  assert.match(afterDelete.text, /data-planner-app/);
  res = await mutate({ plan_id: plan.id, revision: state.revision + 1, action: "rename_plan", input: { name: "Old" } });
  assert.equal(res.status, 410, "a deleted plan reports gone, not stale");
});
