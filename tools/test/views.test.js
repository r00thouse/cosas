// Template checks that need no server (and so no GET /r/* from the e2e suite's
// shared rate-limit window).
import test from "node:test";
import assert from "node:assert/strict";
import { makeT } from "../../i18n.js";
import { layout, registerPage, photoPanel, listPage, tokensPage, plannerPage } from "../../views.js";

const ctx = (lang = "es") => ({
  t: makeT(lang), lang, session: { name: "a", role: "admin" }, member: true, admin: true, csrf: "x",
  asset: (p) => p, stickerUrl: (c) => `https://x/r/${c}`,
});

test("the header nav is a menu button with options grouped by category (§8.10)", () => {
  const admin = String(layout(ctx("en"), { title: "x", body: "" }));
  assert.match(admin, /<button class="nav-menu-toggle" type="button" aria-expanded="false" aria-controls="nav-menu" data-nav-toggle>Menu<\/button>/);
  assert.match(admin, /data-nav-menu hidden/);
  const labels = [...admin.matchAll(/class="nav-group-label"[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(labels, ["Inventory", "Events and loans", "Administration"]);
  const menu = admin.slice(admin.indexOf('class="nav-menu"'), admin.indexOf("</nav>"));
  const hrefs = [...menu.matchAll(/<a[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ["/", "/planner", "/add", "/events", "/leases", "/codes", "/export.csv", "/audit", "/admin/tokens"]);

  const reader = String(layout({ ...ctx("en"), admin: false }, { title: "x", body: "", page: "events" }));
  assert.match(reader, /aria-current="page">Events</);
  assert.doesNotMatch(reader, /nav-add|\/codes|\/export\.csv|\/leases|\/audit|\/admin\/tokens/);
  assert.match(reader, /Inventory<\/p>[\s\S]*href="\/planner"[\s\S]*Events and loans<\/p>/);
});

test("the planner toolbar and saved-plan rows both offer Open", () => {
  const doc = String(plannerPage(ctx("en"), {
    plan: null,
    plans: [{ id: 4, name: "Taller", box_count: 1, item_count: 2, updated_at: "2026-01-01T00:00:00.000Z" }],
    palette: [],
  }));
  assert.match(doc, /<button type="button" data-planner-open>Open<\/button>/);
  assert.match(doc, /class="button planner-plan-open" href="\/planner\/4">Open<\/a>/);
});

test("a single photo still opens the gallery from cards and palette rows", () => {
  const photos = ["/photo/AAAA000000000001/1"];
  const item = { id: 7, item_id: 7, box_id: null, x: 0, y: 0, code: "AAAA000000000001", name: "Cámara", photos };
  const doc = String(plannerPage(ctx("en"), {
    plan: { id: 4, name: "Taller", revision: 1, boxes: [], items: [item] },
    plans: [],
    palette: [item],
  }));
  const card = /<img class="planner-card-photo planner-photo-gallery" src="\/photo\/AAAA000000000001\/1" alt="" draggable="false" loading="lazy" title="View photos">/;
  const thumb = /<img class="planner-palette-thumb planner-photo-gallery" src="\/photo\/AAAA000000000001\/1" alt="" draggable="false" loading="lazy" title="View photos">/;
  assert.match(doc, card);
  assert.match(doc, thumb);
});

test("photo fields offer the rear camera and the file picker, both as name=photo (§8.8)", () => {
  for (const html of [
    String(registerPage(ctx(), { code: "AAAA000000000001" })),
    String(photoPanel(ctx(), {}, "AAAA000000000001", [])),
  ]) {
    const inputs = html.match(/<input[^>]*type="file"[^>]*>/g) || [];
    assert.equal(inputs.length, 2, "camera + files");
    assert.ok(inputs.every((i) => /name="photo"/.test(i)), "app.js and the server treat both the same");
    assert.equal(inputs.filter((i) => /capture="environment"/.test(i)).length, 1, "one opens the camera");
    assert.match(html, /Tomar foto/);
    assert.match(html, /Elegir archivos/);
    assert.match(html, /data-photo-previews data-msg-remove="Quitar"/, "picked photos can be taken back out");
    assert.doesNotMatch(html, /data-camera-template/, "no in-page camera dialog");
  }
  assert.match(String(registerPage(ctx("en"), { code: "AAAA000000000001" })), /Take photo/);
  // The Upload button sits in a wrapper app.js can hide while the queue is empty.
  assert.match(String(photoPanel(ctx(), {}, "AAAA000000000001", [])), /class="photo-queue" data-photo-queue/);

  // A fresh item has all eight slots open; the panel tells the picker how many are left
  // so a gallery pick of nine is trimmed before it posts, not refused after (§8.8).
  const fresh = String(photoPanel(ctx(), {}, "AAAA000000000001", []));
  assert.equal((fresh.match(/data-room="8"/g) || []).length, 2);
  const full = String(photoPanel(ctx(), {}, "AAAA000000000001", Array.from({ length: 8 }, (_, i) => ({ id: i + 1 }))));
  assert.equal((full.match(/data-room="0"/g) || []).length, 2);
});

test("a photo whose file is missing offers an in-place replace form (§8.8)", () => {
  const photos = [{ id: 4 }, { id: 5 }];
  const html = String(photoPanel(ctx(), {}, "AAAA000000000001", photos, new Set([5])));
  assert.match(html, /Faltan fotos \(1 de 2\)/, "the panel repeats the missing count");
  assert.match(html, /Falta el archivo de la foto/);
  assert.match(html, /Reemplazar foto/);
  assert.match(html, /action="\/r\/aaaa000000000001\/photo\/5\/replace"/);
  assert.equal((html.match(/data-room="1"/g) || []).length, 1, "one slot for one replacement");
  assert.ok(/<img class="photo-thumb" src="\/photo\/[^"]+\/4"/.test(html), "the healthy photo still renders");
  assert.ok(!/src="\/photo\/[^"]+\/5"/.test(html), "the missing photo is a placeholder, not a broken image");
  const inputs = html.match(/<input[^>]*type="file"[^>]*>/g) || [];
  assert.equal(inputs.length, 3, "camera + files on the add form, one on replace");
});
test("a configured public photo URL replaces the app /photo route", () => {
  const c = {
    ...ctx(),
    photoUrl: (name, code, id) => (name ? `https://cdn.example.org/photos/${name}` : `/photo/${code.toLowerCase()}/${id}`),
  };
  const name = "4-abcdef012345.jpg";
  const panel = String(photoPanel(c, {}, "AAAA000000000001", [{ id: 4, name }]));
  assert.match(panel, new RegExp(`<img class="photo-thumb" src="https://cdn\\.example\\.org/photos/${name}"`));
  assert.match(panel, new RegExp(`<a href="https://cdn\\.example\\.org/photos/${name}"`));

  const rows = [{ id: 1, code: "AAAA000000000001", name: "Con foto", category: "cable", status: "available", location: "", qty: 1 }];
  const list = String(listPage(c, {
    rows, total: 1, page: 1, pages: 1, filters: {}, showPhotos: true,
    photoThumbs: new Map([[1, { id: 4, name, missing: false }]]),
  }));
  assert.match(list, new RegExp(`<img class="list-thumb" src="https://cdn\\.example\\.org/photos/${name}"`));
});

test("the first photo is marked main and every tile has arrow/main forms (§8.8)", () => {
  const html = String(photoPanel(ctx(), {}, "AAAA000000000001", [{ id: 4 }, { id: 5 }, { id: 6 }]));
  const tiles = html.split("<li ").slice(1);
  assert.equal(tiles.length, 3);
  assert.match(tiles[0], /class="photo-main"/);
  assert.match(tiles[0], /Foto principal/);
  assert.doesNotMatch(tiles[0], /name="dir" value="left"/, "the first photo cannot move left");
  assert.match(tiles[0], /name="dir" value="right"/);
  assert.match(tiles[1], /name="dir" value="left"/);
  assert.match(tiles[1], /name="dir" value="right"/);
  assert.match(tiles[1], /name="dir" value="main"/);
  assert.match(tiles[2], /name="dir" value="left"/);
  assert.doesNotMatch(tiles[2], /name="dir" value="right"/, "the last photo cannot move right");
  assert.match(tiles[2], /Hacer principal/);
  assert.equal((html.match(/action="\/r\/aaaa000000000001\/photo\/\d+\/move"/g) || []).length, 6);
});

test("the list can show each item's main photo with a placeholder when there is none (§8.4)", () => {
  const rows = [
    { id: 1, code: "AAAA000000000001", name: "Con foto", category: "cable", status: "available", location: "", qty: 1 },
    { id: 2, code: "AAAA000000000002", name: "Sin foto", category: "cable", status: "available", location: "", qty: 1 },
  ];
  const filters = { q: "mesa", category: "cable", status: "available" };
  const thumbs = new Map([[1, { id: 4, missing: false }], [2, { id: 5, missing: true }]]);
  const html = String(listPage(ctx(), { rows, total: 2, page: 1, pages: 1, filters, photoThumbs: thumbs, showPhotos: true }));

  assert.match(html, /<img class="list-thumb" src="\/photo\/aaaa000000000001\/4" alt="" loading="lazy">/);
  assert.match(html, /class="list-thumb list-thumb-empty" role="img" aria-label="Sin foto"/, "a missing file gets the placeholder");
  assert.match(html, /href="\/\?q=mesa&amp;category=cable&amp;status=available&amp;photos=0"/, "toggle keeps the filters");
  assert.match(html, /Ocultar fotos/);

  const plain = String(listPage(ctx(), { rows, total: 2, page: 1, pages: 1, filters: {} }));
  assert.doesNotMatch(plain, /list-thumb/);
  assert.match(plain, /photos=1"/);
  assert.match(plain, /Mostrar fotos/);

  const anon = String(listPage({ ...ctx(), session: null, member: false, admin: false, csrf: "" }, {
    rows, total: 2, page: 1, pages: 1, filters: {}, photoThumbs: thumbs, showPhotos: true,
  }));
  assert.doesNotMatch(anon, /list-photos-toggle/, "anonymous readers cannot fetch photo bytes");
  assert.doesNotMatch(anon, /list-thumb/, "and the server never sends them a thumb");
});

test("the list marks items available for sale with a price-tag icon (§8.4)", () => {
  const rows = [
    { id: 1, code: "AAAA000000000001", name: "En venta", category: "cable", status: "available", location: "", qty: 1, for_sale: 1 },
    { id: 2, code: "AAAA000000000002", name: "Guardado", category: "cable", status: "available", location: "", qty: 1, for_sale: 0 },
  ];
  const html = String(listPage(ctx(), { rows, total: 2, page: 1, pages: 1, filters: {} }));
  const rowFor = (name) => html.split("<tr>").find((r) => r.includes(name)) || "";
  assert.match(rowFor("En venta"), /class="sale-icon"[^>]*aria-label="En venta"/);
  assert.ok(!/sale-icon/.test(rowFor("Guardado")), "only marked items carry the icon");
  assert.equal((html.match(/sale-icon/g) || []).length, 1);
  assert.match(String(listPage(ctx("en"), { rows, total: 2, page: 1, pages: 1, filters: {} })), /aria-label="Available for sale"/);
});

test("the list drops the quantity column; quantity lives on the item page", () => {
  const rows = [{ id: 1, code: "AAAA000000000001", name: "Caja", category: "cable", status: "available", location: "Shelf", qty: 7 }];
  const html = String(listPage(ctx(), { rows, total: 1, page: 1, pages: 1, filters: {} }));
  assert.doesNotMatch(html, /<th>Cantidad<\/th>/);
  assert.doesNotMatch(html, /data-label="Cantidad"/);
});

test("anonymous list says you are logged out and offers the login door", () => {
  const rows = [{ id: 1, code: "AAAA000000000001", name: "En venta", category: "cable", status: "available", location: "", qty: 1, for_sale: 1 }];
  const args = { rows, total: 1, page: 1, pages: 1, filters: {} };
  const anon = String(listPage({ ...ctx(), session: null, member: false, admin: false, csrf: "" }, args));
  assert.match(anon, /No iniciaste sesión/);
  assert.match(anon, /La lista pública muestra solo las cosas en venta/);
  assert.match(anon, /class="button primary" href="\/login"/);
  assert.doesNotMatch(anon, /name="_csrf"/);
  assert.doesNotMatch(String(listPage(ctx(), args)), /No iniciaste sesión/, "signed-in readers do not see the notice");
  const empty = String(listPage({ ...ctx(), session: null, member: false, admin: false, csrf: "" }, { rows: [], total: 0, page: 1, pages: 1, filters: {} }));
  assert.match(empty, /No hay cosas en venta/, "an empty public list does not claim the inventory is empty");
});

test("admins get row pickers and a partial bulk form; readers do not", () => {
  const rows = [
    { id: 1, code: "AAAA000000000001", name: "Uno", category: "cable", status: "available", location: "", qty: 1 },
    { id: 2, code: "AAAA000000000002", name: "Dos", category: "cable", status: "available", location: "", qty: 1 },
  ];
  const args = { rows, total: 2, page: 1, pages: 1, filters: {} };
  const admin = String(listPage(ctx(), args));
  assert.match(admin, /<form class="bulk-form" method="post" action="\/bulk">/);
  assert.equal((admin.match(/name="id" value="\d+"/g) || []).length, 2);
  assert.match(admin, /name="status"/);
  assert.match(admin, /name="category"/);
  assert.match(admin, /name="location"/);
  assert.match(admin, /name="held_by"/);
  assert.match(admin, /name="thanks_to"/);
  assert.match(admin, /name="for_sale"/);
  assert.match(admin, /Dejar sin cambios/);

  const reader = String(listPage({ ...ctx(), admin: false }, args));
  assert.doesNotMatch(reader, /bulk-form/, "a reader has no write affordances");
  assert.doesNotMatch(reader, /name="id"/);
  assert.doesNotMatch(reader, /Dejar sin cambios/);
});

test("the item form collects thanks and the for-sale mark (§8.2)", () => {
  const withValues = String(registerPage(ctx(), { code: "AAAA000000000001", values: { thanks_to: "Ana", for_sale: 1 } }));
  assert.match(withValues, /<input id="thanks_to" name="thanks_to"[^>]*value="Ana"/);
  assert.match(withValues, /<input type="checkbox" name="for_sale" value="1" checked>/);
  const empty = String(registerPage(ctx(), { code: "AAAA000000000001" }));
  assert.match(empty, /<input id="thanks_to" name="thanks_to"/);
  assert.doesNotMatch(empty, /name="for_sale" value="1" checked/, "a new item is not on offer by default");
});

test("the list warns about items without photos or whose files are gone (§8.4)", () => {
  const rows = [
    { id: 1, code: "AAAA000000000001", name: "Sin fotos", category: "cable", status: "available", location: "", qty: 1 },
    { id: 2, code: "AAAA000000000002", name: "Perdidas", category: "cable", status: "available", location: "", qty: 1 },
    { id: 3, code: "AAAA000000000003", name: "Bien", category: "cable", status: "available", location: "", qty: 1 },
  ];
  const warnings = new Map([[1, { total: 0, missing: 0 }], [2, { total: 3, missing: 2 }]]);
  const html = String(listPage(ctx(), { rows, total: 3, page: 1, pages: 1, filters: {}, photoWarnings: warnings }));
  const rowFor = (name) => html.split("<tr>").find((r) => r.includes(name)) || "";
  assert.match(rowFor("Sin fotos"), /class="warn-icon warn-none"[^>]*aria-label="Sin fotos"/);
  assert.match(rowFor("Perdidas"), /class="warn-icon warn-lost"[^>]*aria-label="Faltan fotos \(2 de 3\)"/);
  assert.equal((html.match(/warn-icon/g) || []).length, 2, "healthy rows carry no icon");
  assert.ok(!/warn-icon/.test(rowFor("Bien")));

  // Signed-out visitors get the plain list: the hint is for people who can fix it.
  const anon = String(listPage(ctx(), { rows, total: 3, page: 1, pages: 1, filters: {} }));
  assert.ok(!/warn-icon/.test(anon));
  assert.match(String(listPage(ctx("en"), { rows, total: 3, page: 1, pages: 1, filters: {}, photoWarnings: warnings })), /Photo files missing \(2 of 3\)/);
});

test("the token create page carries the tablet setup QR only for a kiosk token (§8.13)", () => {
  const token = "cosas_test_token_value";
  const payload = `cosas://setup?v=1&url=${encodeURIComponent("https://cosas.example/api/v1")}&token=${token}&kiosk=1`;
  const c = (lang, extra) => ({
    ...ctx(lang),
    tokenList: [],
    createdToken: token,
    createdRow: { id: 1, name: "tablet", prefix: "cosas_ab", scope: "kiosk" },
    ...extra,
  });

  // Spanish is the default: the warning and the heading speak Spanish there.
  const es = String(tokensPage(c("es", { setupPayload: payload })));
  assert.match(es, /data-setup-qr/);
  assert.match(es, /<svg[^>]*viewBox=/, "a real QR, not a placeholder");
  assert.match(es, /data-setup-payload>/, "the payload is shown as text too");
  assert.match(es, /cosas:\/\/setup\?v=1&amp;url=/, "escaped, copyable payload");
  assert.doesNotMatch(es, /This QR contains a credential/);

  const en = String(tokensPage(c("en", { setupPayload: payload })));
  assert.match(en, /This QR contains a credential/);
  assert.match(en, /cosas:\/\/setup\?v=1/);

  // A read or write token gets the plain page: no QR, no payload, no warning.
  for (const lang of ["en", "es"]) {
    for (const scope of ["read", "write"]) {
      const plain = String(tokensPage(c(lang, { setupPayload: null, createdRow: { id: 1, name: "t", prefix: "cosas_ab", scope } })));
      assert.doesNotMatch(plain, /data-setup-qr/);
      assert.doesNotMatch(plain, /data-setup-payload/);
      assert.doesNotMatch(plain, /This QR contains a credential/);
    }
  }
});
