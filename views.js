// Page templates (SPEC.md §8). Every interpolated value is escaped by `html`;
// the only raw() calls build chrome from other templates (layouts, fragments).
import { html, raw, esc } from "./html.js";
import { pretty as prettyCode, stickerLines } from "./code.js";
import { STATUSES, QTY_MODES, AUDIT_ACTIONS } from "./store.js";
import { MAX_PHOTOS } from "./photos.js";
import { qrMatrix, matrixToSvg } from "./qrcode.js";
import { formatDateTime } from "./time.js";

const SEED_CATEGORIES = [
  "monitor", "laptop", "desktop", "server", "sbc", "phone", "tablet", "hdd", "ssd",
  "ram", "gpu", "psu", "keyboard", "mouse", "router", "switch", "3d-printer", "microcontroller",
];

/** Everything a template needs to render chrome and links. */
/** The optional crop step (§8.8): a <template> the browser clones when a photo is
 *  picked, so the labels stay in the server's i18n table. */
function cropTemplate(c) {
  const { t } = c;
  return html`<template data-crop-template>
<dialog class="crop">
<div class="crop-stage"><img data-crop-image alt=""></div>
<div class="crop-actions">
<button type="button" data-crop-rotate>${t("crop.rotate")}</button>
<button type="button" data-crop-whole>${t("crop.whole")}</button>
<button type="button" class="primary" data-crop-apply>${t("crop.apply")}</button>
<button type="button" data-crop-cancel>${t("crop.cancel")}</button>
</div>
</dialog>
</template>`;
}

const NAV_SECTION = { list: "home", item: "home", gone: "home", taken: "home", add: "add", register: "add", planner: "planner", codes: "codes", tokens: "tokens", leases: "leases", events: "events", event: "events", scan: "events", audit: "audit" };

export function pageCtx(t, lang, session) {
  return { t, lang, session, member: Boolean(session) };
}

export function layout(c, { title, body, page = "", cropper = false, wide = false, planner = false }) {
  const { t, lang, member, admin, session } = c;
  const asset = c.asset || ((p) => p);
  // Which nav entry the page belongs to, so the menu shows where you are. Registering
  // is the second half of Add; an item page lives under Items. Export is a download.
  const section = NAV_SECTION[page] || "";
  const current = (name) => (name === section ? raw(' aria-current="page"') : raw(""));
  const navGroups = [
    {
      id: "inventory",
      label: t("nav.cat.inventory"),
      links: [
        html`<a href="/"${current("home")}>${t("nav.home")}</a>`,
        ...(member ? [html`<a href="/planner"${current("planner")}>${t("nav.planner")}</a>`] : []),
        ...(admin ? [html`<a class="nav-add" href="/add"${current("add")}>${t("nav.add")}</a>`] : []),
      ],
    },
    {
      id: "activity",
      label: t("nav.cat.activity"),
      links: [
        ...(member ? [html`<a href="/events"${current("events")}>${t("nav.events")}</a>`] : []),
        ...(admin
          ? [html`<a href="/leases"${current("leases")}>${t("nav.leases")}${c.overdueLeases ? html` <span class="badge bad">${c.overdueLeases}</span>` : raw("")}</a>`]
          : []),
      ],
    },
    {
      id: "admin",
      label: t("nav.cat.admin"),
      links: admin
        ? [
            html`<a href="/codes"${current("codes")}>${t("nav.print")}</a>`,
            html`<a href="/export.csv">${t("nav.export")}</a>`,
            html`<a href="/audit"${current("audit")}>${t("nav.audit")}</a>`,
            html`<a href="/admin/tokens"${current("tokens")}>${t("nav.tokens")}</a>`,
          ]
        : [],
    },
  ].filter((g) => g.links.length);
  return html`<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#1f5f3f" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#141516" media="(prefers-color-scheme: dark)">
<title>${title} — ${t("app.title")}</title>
<link rel="stylesheet" href="${asset("/static/app.css")}">
${cropper ? raw(`<link rel="stylesheet" href="${asset("/vendor/cropper.css")}">`) : raw("")}
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="${asset("/static/icon-192.png")}" sizes="192x192">
<link rel="apple-touch-icon" href="${asset("/static/icon-180.png")}">
</head>
<body data-page="${page}">
<div class="wrap${wide ? " wrap-wide" : ""}">
<header class="top">
  <a class="brand" href="/">${t("app.title")}</a>
  <nav class="nav-main">
    <button class="nav-menu-toggle" type="button" aria-expanded="false" aria-controls="nav-menu" data-nav-toggle>${t("nav.menu")}</button>
    <div class="nav-menu" id="nav-menu" data-nav-menu hidden>
      ${navGroups.map((group) => html`<div class="nav-group" role="group" aria-labelledby="nav-group-${group.id}">
        <p class="nav-group-label" id="nav-group-${group.id}">${group.label}</p>
        <div class="nav-group-links">${group.links}</div>
      </div>`)}
    </div>
  </nav>
  <nav class="nav-account">
    ${member
      ? html`<span class="whoami"><span class="whoami-name">${session.name}</span><span class="badge role-${session.role}" title="${t(`role.${session.role}`)}">${t(`role.${session.role}`)}</span></span>
    <form method="post" action="/logout">${csrfField(c)}<button class="link" type="submit">${t("nav.logout")}</button></form>`
      : html`<a href="/login">${t("nav.login")}</a>`}
    <span class="lang" aria-label="${t("nav.ui_lang")}">
      ${["en", "es"].map((l) =>
        html`<form method="get" action="/lang/${l}"><button class="link${l === lang ? " current" : ""}" type="submit">${l.toUpperCase()}</button></form>`,
      )}
    </span>
  </nav>
</header>
<main>
${body}
</main>
<footer>${t("app.title")} · ${t("footer.made_by")}</footer>
</div>
${cropper ? raw(`<script src="${asset("/vendor/cropper.js")}" defer></script>`) : raw("")}
${planner ? raw(`<script src="${asset("/static/planner.js")}" defer></script>`) : raw("")}
<script src="${asset("/static/app.js")}" defer></script>
</body>
</html>`;
}

/** Hidden _csrf field; empty for anonymous visitors (they only GET). */
export function csrfField(c) {
  return c.session && c.csrf ? html`<input type="hidden" name="_csrf" value="${c.csrf}">` : raw("");
}

export function errorPage(c, status, key, extra) {
  const back = html`<p><a href="/">${c.t("nav.home")}</a></p>`;
  return layout(c, { title: c.t(key), body: html`<h1>${c.t(key)}</h1>${extra || raw("")}${back}` });
}

// ---------------------------------------------------------------- list (§8.4)

/** A small price tag next to a list row whose item is available for sale (§8.4). */
function saleIcon(t) {
  const label = t("item.for_sale");
  return html`<span class="sale-icon" role="img" aria-label="${label}" title="${label}"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M7.6 1.5H2.5a1 1 0 0 0-1 1v5.1l7 7 6.1-6.1-7-7z"/><circle cx="4.7" cy="4.7" r="1"/></svg></span>`;
}

/** Warning next to an item name: no photos yet, or rows whose files are gone (§8.8). */
function photoWarn(t, { total, missing }) {
  const label = total === 0 ? t("list.photo_none") : t("list.photo_lost", { missing, total });
  return html`<span class="warn-icon ${total === 0 ? "warn-none" : "warn-lost"}" role="img" aria-label="${label}" title="${label}"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 1.7 15 14.3H1z"/><path d="M8 6.2v3.6"/><path d="M8 11.9v.1"/></svg></span>`;
}

/** The list's bulk form (§8.4a): pick rows above, fill only what should change. */
function bulkPanel(c) {
  const { t } = c;
  return html`<details class="panel bulk-edit">
<summary>${t("bulk.title")}</summary>
<p class="hint">${t("bulk.hint")}</p>
<label class="check"><input type="checkbox" data-bulk-all> ${t("bulk.select_all")}</label>
<div class="row">
  <div><label for="bulk-status">${t("item.status")}</label>
    <select id="bulk-status" name="status"><option value="">${t("bulk.unchanged")}</option>${STATUSES.map((s) => html`<option value="${s}">${t(`item.status.${s}`)}</option>`)}</select></div>
  <div><label for="bulk-category">${t("item.category")}</label>
    <input id="bulk-category" name="category" list="bulk-categories" placeholder="${t("form.category_placeholder")}">
    <datalist id="bulk-categories">${(c.categories || []).map((v) => html`<option value="${v}"></option>`)}</datalist></div>
  <div><label for="bulk-location">${t("item.location")}</label>
    <input id="bulk-location" name="location" list="bulk-locations" placeholder="${t("form.location_placeholder")}">
    <datalist id="bulk-locations">${(c.locations || []).map((v) => html`<option value="${v}"></option>`)}</datalist></div>
</div>
<div class="row">
  <div><label for="bulk-held_by">${t("item.held_by")}</label>
    <input id="bulk-held_by" name="held_by" placeholder="${t("form.held_by_placeholder")}"></div>
  <div><label for="bulk-thanks_to">${t("item.thanks_to")}</label>
    <input id="bulk-thanks_to" name="thanks_to" placeholder="${t("form.thanks_to_placeholder")}"></div>
  <div><label for="bulk-for-sale">${t("item.for_sale")}</label>
    <select id="bulk-for-sale" name="for_sale"><option value="">${t("bulk.unchanged")}</option><option value="1">${t("bulk.sale_yes")}</option><option value="0">${t("bulk.sale_no")}</option></select></div>
</div>
<p class="form-submit"><button class="primary" type="submit">${t("bulk.apply")}</button></p>
</details>`;
}

/** Direct S3 public URL when configured, else the app's authenticated photo route. */
function photoHref(c, name, code, id) {
  return c.photoUrl ? c.photoUrl(name, code, id) : `/photo/${String(code).toLowerCase()}/${id}`;
}

/** The list's main-photo square: image when there is one, neutral placeholder otherwise. */
function listThumb(c, row, thumb) {
  const label = c.t("list.photo_placeholder");
  if (!thumb || thumb.missing) {
    return html`<span class="list-thumb list-thumb-empty" role="img" aria-label="${label}" title="${label}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-5-5L5 19"/></svg></span>`;
  }
  return html`<img class="list-thumb" src="${photoHref(c, thumb.name, row.code, thumb.id)}" alt="" loading="lazy">`;
}

export function listPage(c, {
  rows, total, page, pages, filters, categories, locations, photoWarnings, photoThumbs = null,
  showPhotos = false, flash = null,
}) {
  const { t, member, admin } = c;
  const showThumbs = showPhotos && member;
  const from = rows.length ? (page - 1) * 50 + 1 : 0;
  const to = (page - 1) * 50 + rows.length;
  const opts = (values, selected) =>
    [html`<option value="">${t("list.filter_all")}</option>`].concat(
      values.map((v) => html`<option value="${v}"${v === selected ? raw(" selected") : raw("")}>${v}</option>`),
    );
  const qs = (p) => {
    const u = new URLSearchParams();
    if (filters.q) u.set("q", filters.q);
    if (filters.category) u.set("category", filters.category);
    if (filters.status) u.set("status", filters.status);
    if (p > 1) u.set("page", String(p));
    const s = u.toString();
    return s ? `/?${s}` : "/";
  };
  // The list remembers this choice in a cookie; the link only carries the filters.
  const photoQs = (want) => {
    const u = new URLSearchParams();
    if (filters.q) u.set("q", filters.q);
    if (filters.category) u.set("category", filters.category);
    if (filters.status) u.set("status", filters.status);
    u.set("photos", want ? "1" : "0");
    return `/?${u.toString()}`;
  };
  const table = html`<table class="list">
  <thead><tr><th>${t("item.name")}</th><th>${t("item.category")}</th><th>${t("item.status")}</th><th>${t("item.location")}</th></tr></thead>
  <tbody>${rows.map(
    (r) => html`<tr>
      <td data-label="${t("item.name")}">${admin ? html`<input class="pick" type="checkbox" name="id" value="${r.id}" aria-label="${t("bulk.pick", { name: r.name || r.code })}">` : raw("")}${showThumbs
        ? html`<a class="list-item-link" href="/r/${r.code.toLowerCase()}">${listThumb(c, r, photoThumbs && photoThumbs.get(r.id))}<span class="list-name">${r.name || r.code}</span></a>`
        : html`<a href="/r/${r.code.toLowerCase()}">${r.name || r.code}</a>`}${r.for_sale ? saleIcon(t) : raw("")}${photoWarnings && photoWarnings.get(r.id) ? photoWarn(t, photoWarnings.get(r.id)) : raw("")}</td>
      <td data-label="${t("item.category")}">${r.category}</td>
      <td data-label="${t("item.status")}"><span class="badge ${r.status}">${t(`item.status.${r.status}`)}</span></td>
      <td data-label="${t("item.location")}">${r.location}</td>
    </tr>`,
  )}</tbody>
</table>`;
  const body = html`
<h1>${t("nav.home")}</h1>
<p class="subtitle">${t("app.subtitle")}</p>
${member
  ? raw("")
  : html`<section class="notice" aria-labelledby="anon-title">
<p><strong id="anon-title">${t("list.anon_title")}</strong> ${t("list.anon_detail")}</p>
<p><a class="button primary" href="/login">${t("nav.login")}</a></p>
</section>`}
${flash ? html`<p class="hint" role="status">${t(flash.key, flash.count === undefined ? undefined : { count: flash.count })}</p>` : raw("")}
<form class="filters" method="get" action="/">
  <div><label for="q">${t("list.search_placeholder")}</label>
    <input id="q" name="q" type="search" value="${filters.q || ""}" placeholder="${t("list.scan_hint")}"></div>
  <div><label for="category">${t("list.filter_category")}</label>
    <select id="category" name="category">${opts(c.categories || [], filters.category)}</select></div>
  <div><label for="status">${t("list.filter_status")}</label>
    <select id="status" name="status">${opts(STATUSES, filters.status)}</select></div>
  <button class="primary" type="submit">${t("list.search_placeholder")}</button>
  ${filters.q || filters.category || filters.status ? html`<a class="button" href="/">${t("list.clean")}</a>` : raw("")}
</form>
${member
  ? html`<p class="list-photos-toggle"><a class="button" href="${photoQs(!showThumbs)}">${t(showThumbs ? "list.hide_photos" : "list.show_photos")}</a></p>`
  : raw("")}
${rows.length === 0
  ? html`<p>${member ? t("list.empty") : t("list.empty_public")} ${admin ? html`<a href="/codes">${t("list.empty_member")}</a>` : raw("")}</p>`
  : admin
    ? html`<form class="bulk-form" method="post" action="/bulk">${table}${bulkPanel(c)}</form>`
    : table}
<div class="pager">
  ${page > 1 ? html`<a class="button" href="${qs(page - 1)}">${t("list.prev")}</a>` : raw("")}
  <span>${t("list.range", { from, to, total })}</span>
  ${page < pages ? html`<a class="button" href="${qs(page + 1)}">${t("list.next")}</a>` : raw("")}
</div>
${admin ? html`<p class="hint"><a href="/codes">${t("nav.print")}</a></p>` : member ? raw("") : html`<p class="hint"><a href="/login">${t("nav.login")}</a></p>`}
`;
  return layout(c, { title: t("list.title"), body, page: "list" });
}

// ------------------------------------------------------- scan: login prompt

/** A signed-in reader scans a sticker nobody claimed yet: nothing to register here. */
export function readOnlyPrompt(c, { code }) {
  return layout(c, {
    title: c.t("scan.readonly_title"),
    page: "readonly",
    body: html`<h1>${c.t("scan.readonly_title")}</h1>
<p class="readonly">${prettyCode(code)}</p>
<p>${c.t("err.forbidden")}</p>
<p><a href="/">${c.t("nav.home")}</a></p>`,
  });
}

export function loginPrompt(c, code) {
  return layout(c, {
    title: c.t("auth.must_login"),
    page: "login",
    body: html`<h1>${c.t("auth.must_login")}</h1>
<p class="readonly">${prettyCode(code)}</p>
<p>${c.t("auth.must_login_detail")}</p>
<p><a class="button primary" href="/login?next=${encodeURIComponent(`/r/${code.toLowerCase()}`)}">${c.t("auth.login_cta")}</a></p>`,
  });
}

const DASHED = (code) => `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}-${code.slice(12, 16)}`;
/** The code with blanks for the still-unscanned part: "2H__-____-2013-5VJX". */
export const paddedCode = (input) => {
  const clean = String(input).replace(/[^0-9A-Za-z]/g, "").toUpperCase().slice(0, 16);
  return DASHED((clean + "_".repeat(16)).slice(0, 16));
};

// ------------------------------------------------- public view / action sheet (§8.3)

export function itemPage(c, { code, item, photos = [], missingPhotoIds = new Set(), flash, errors, editing, confirm, leases = [], leaseHistory = [], leaseError = null, eventHold = null, eventHistory = [], audit = [] }) {
  const { t, admin } = c;
  const publicPart = html`
<h1>${item.name || item.category || prettyCode(code)}</h1>
<p class="readonly">${prettyCode(code)}</p>
<dl class="item">
  <dt>${t("item.category")}</dt><dd>${item.category}</dd>
  <dt>${t("item.status")}</dt><dd><span class="badge ${item.status}">${t(`item.status.${item.status}`)}</span></dd>
  ${item.location ? html`<dt>${t("item.location")}</dt><dd>${item.location}</dd>` : raw("")}
  ${item.qty !== 1
    ? html`<dt>${t("item.qty")}</dt><dd><span data-qty-value>${item.qty}</span></dd>`
    : raw("")}
  ${item.leaseable ? html`<dt>${t("item.leaseable")}</dt><dd>${t("item.leaseable_yes")}</dd>` : raw("")}
</dl>`;
  // §8.14a: a reserved/out item belongs to its event, not the loan shelf. Hide the
  // lease form while the hold is open and show where the item went instead.
  const eventPart = c.member && eventHold ? eventHoldPanel(c, eventHold, eventHistory) : raw("");
  // §8.14: the lease panel is for anyone signed in — a member's phone is the main
  // way a loan starts — while closing a loan stays with the tablet and admins.
  const leasePart = c.member && item.leaseable && !eventHold ? leasePanel(c, item, code, leases, leaseHistory, flash, leaseError) : raw("");
  let memberPart = raw("");
  if (admin) {
    memberPart = html`
${photoPanel(c, item, code, photos, missingPhotoIds)}
<section class="panel">
<h2>${t("item.name")}: ${item.name}</h2>
<dl class="item">
  ${item.model ? html`<dt>${t("item.model")}</dt><dd>${item.model}</dd>` : raw("")}
  ${item.serial ? html`<dt>${t("item.serial")}</dt><dd>${item.serial}</dd>` : raw("")}
  ${item.held_by ? html`<dt>${t("item.held_by")}</dt><dd>${item.held_by}</dd>` : raw("")}
  ${item.thanks_to ? html`<dt>${t("item.thanks_to")}</dt><dd>${item.thanks_to}</dd>` : raw("")}
  ${item.for_sale ? html`<dt>${t("item.for_sale")}</dt><dd>${t("item.for_sale_yes")}</dd>` : raw("")}
  ${item.notes ? html`<dt>${t("item.notes")}</dt><dd>${item.notes}</dd>` : raw("")}
  <dt>${t("item.qty")}</dt><dd><span data-qty-value>${item.qty}</span> <span class="hint">${t(`form.qty_mode.${item.qty_mode}`)}</span></dd>
  <dt>${t("item.created")}</dt><dd>${fmtDate(c.lang, item.created_at)}</dd>
  <dt>${t("item.updated")}</dt><dd>${fmtDate(c.lang, item.updated_at)}</dd>
</dl>
${item.reused ? html`<p class="hint">${t("scan.reused")}</p>` : raw("")}
${flash ? html`<p class="hint">${t(flash)}</p>` : raw("")}
<div class="actions status-actions">
  ${statusButtons(c, item)}
</div>
<div class="actions qty-controls">
  <form method="post" action="/r/${code.toLowerCase()}/qty">${csrfField(c)}<input type="hidden" name="delta" value="-1"><button data-qty-delta="-1" type="submit">${t("action.qty_minus")}</button></form>
  <form method="post" action="/r/${code.toLowerCase()}/qty">${csrfField(c)}<input type="number" name="qty" min="0" max="100000" value="${item.qty}" aria-label="${t("item.qty")}"><button type="submit">${t("action.qty_set")}</button></form>
  <form method="post" action="/r/${code.toLowerCase()}/qty">${csrfField(c)}<input type="hidden" name="delta" value="1"><button data-qty-delta="1" type="submit">${t("action.qty_plus")}</button></form>
</div>
<div class="actions edit-actions">
  <a class="button" href="/r/${code.toLowerCase()}?edit=1">${t("action.edit")}</a>
</div>
${editing ? editForm(c, code, item, errors) : raw("")}
<div class="actions danger-zone">
  ${confirm === "rebind"
    ? html`<form method="post" action="/r/${code.toLowerCase()}/rebind">${csrfField(c)}<p>${t("action.rebind_confirm")}</p><button class="danger" type="submit">${t("action.rebind_new_code")}</button> <a class="button" href="/r/${code.toLowerCase()}">${t("form.cancel")}</a></form>`
    : html`<form method="post" action="/r/${code.toLowerCase()}/rebind">${csrfField(c)}<input type="hidden" name="confirm" value="1"><button type="submit">${t("action.rebind")}</button></form>`}
  ${confirm === "delete"
    ? html`<form method="post" action="/r/${code.toLowerCase()}/delete">${csrfField(c)}<p>${t("action.delete_confirm")}</p><button class="danger" type="submit">${t("action.delete")}</button> <a class="button" href="/r/${code.toLowerCase()}">${t("form.cancel")}</a></form>`
    : html`<form method="post" action="/r/${code.toLowerCase()}/delete">${csrfField(c)}<input type="hidden" name="confirm" value="1"><button class="danger" type="submit">${t("action.delete")}</button></form>`}
</div>
</section>
${stickerPanel(c, code)}`;
  }
  return layout(c, {
    title: item.name || prettyCode(code),
    page: "item",
    cropper: Boolean(c.admin),
    body: html`${publicPart}${eventPart}${leasePart}${memberPart}${admin ? auditPanel(c, audit) : raw("")}`,
  });
}

/** §8.14: start a loan (any signed-in person) and see the open ones. */
function leasePanel(c, item, code, leases, leaseHistory, flashKey, leaseErrorKey) {
  const { t, admin } = c;
  const lower = code.toLowerCase();
  const err = leaseErrorKey ? html`<p class="error">${t(leaseErrorKey)}</p>` : raw("");
  // Admins already see the flash in their panel below; showing it here too would
  // print the same sentence twice on their screen.
  const flash = flashKey && !admin ? html`<p class="hint">${t(flashKey)}</p>` : raw("");
  const open = leases.length
    ? html`<h3>${t("lease.held")}</h3>
<ul class="loan-list">
${leases.map(
  (l) => html`<li>
  <span class="badge ${Date.parse(l.due_at) < Date.now() ? "bad" : "busy"}">${t("leases.col_due")} ${fmtDate(c.lang, l.due_at)}</span>
  <span>${t("lease.held_to", { borrower: l.borrower, when: fmtDate(c.lang, l.due_at) })}${l.qty > 1 ? html` · ${l.qty}` : raw("")}</span>
  ${admin
    ? html`<form method="post" action="/lease/${l.id}/return">${csrfField(c)}<button type="submit">${t("leases.return")}</button></form>`
    : raw("")}
</li>`,
)}
</ul>`
    : raw("");
  const history = leaseHistory.length
    ? html`<details><summary>${t("lease.history")}</summary>
<ul class="loan-history">
${leaseHistory.map(
  (l) => html`<li>${l.borrower} · ${fmtDate(c.lang, l.started_at)} → ${l.returned_at ? fmtDate(c.lang, l.returned_at) : t("leases.filter_open")}</li>`,
)}
</ul></details>`
    : raw("");
  const canLend = item.qty > 0;
  const form = canLend
    ? html`<form class="panel lease-form" method="post" action="/r/${lower}/lease">
${csrfField(c)}
<h2>${t("lease.start")}</h2>
${err}
${flash}
<label for="lease-borrower">${t("lease.borrower")}</label>
<input id="lease-borrower" name="borrower" maxlength="100" value="${c.session.name}" placeholder="${t("lease.borrower_hint")}">
<fieldset><legend>${t("lease.duration")}</legend>
  <label class="radio"><input type="radio" name="hours" value="1" checked> ${t("lease.hours_1")}</label>
  <label class="radio"><input type="radio" name="hours" value="4"> ${t("lease.hours_4")}</label>
  <label class="radio"><input type="radio" name="hours" value="24"> ${t("lease.hours_24")}</label>
  <label class="radio"><input type="radio" name="hours" value="168"> ${t("lease.hours_168")}</label>
  <label class="radio"><input type="number" name="hours_custom" min="1" max="8760" inputmode="numeric" aria-label="${t("lease.hours_custom")}" placeholder="${t("lease.hours_custom")}"></label>
</fieldset>
${item.qty > 1
  ? html`<label for="lease-qty">${t("lease.qty")}</label><input id="lease-qty" name="qty" type="number" inputmode="numeric" min="1" max="${item.qty}" value="1">`
  : html`<input type="hidden" name="qty" value="1">`}
<div class="form-submit"><button class="primary" type="submit">${t("lease.submit")}</button></div>
</form>`
    : html`<p class="hint">${t("lease.err.no_qty")}</p>`;
  return html`<section class="panel lease-panel">
${open}
${form}
${history}
</section>`;
}

// ------------------------------------------------------------ events (§8.14a)

const eventStateKey = (state) => `event.state.${state}`;
const eventItemStateKey = (state) => `event.item_state.${state}`;

function eventStateBadge(c, state) {
  const tone = state === "active" ? "available" : state === "cancelled" ? "bad" : state === "closed" ? "busy" : "";
  return html`<span class="badge ${tone}">${c.t(eventStateKey(state))}</span>`;
}

/** The item page's hold box: where this item went and what happened to it. */
function eventHoldPanel(c, hold, history = []) {
  const { t } = c;
  const rows = history.length
    ? html`<ul class="loan-history">
${history.map(
  (r) => html`<li><a href="/events/${r.event_id}">${r.event_name}</a> · ${t(eventItemStateKey(r.state))} · ${fmtDate(c.lang, r.created_at)}${r.returned_at ? html` · ${t("event.returned_at", { when: fmtDate(c.lang, r.returned_at) })}` : raw("")}${r.lost_at ? html` · ${t("event.lost_at", { when: fmtDate(c.lang, r.lost_at) })}` : raw("")}</li>`,
)}
</ul>`
    : raw("");
  return html`<section class="panel event-hold-panel">
<h2>${t("event.panel_title")}</h2>
<dl class="item">
  <dt>${t("event.detail.event")}</dt><dd><a href="/events/${hold.event_id}">${hold.event_name}</a></dd>
  <dt>${t("event.detail.state")}</dt><dd>${eventStateBadge(c, hold.event_state)}</dd>
  <dt>${t("event.detail.item_state")}</dt><dd>${t(eventItemStateKey(hold.state))}</dd>
  <dt>${t("event.detail.qty")}</dt><dd>${hold.qty}</dd>
  <dt>${t("event.detail.original_location")}</dt><dd>${hold.original_location || t("audit.empty_value")}</dd>
  ${hold.checked_out_at ? html`<dt>${t("event.detail.checked_out")}</dt><dd>${fmtDate(c.lang, hold.checked_out_at)}</dd>` : raw("")}
  ${hold.last_checked_at ? html`<dt>${t("event.detail.checked")}</dt><dd>${fmtDate(c.lang, hold.last_checked_at)}</dd>` : raw("")}
  ${hold.missing_at ? html`<dt>${t("event.detail.missing")}</dt><dd><span class="badge bad">${t("event.missing_yes")}</span></dd>` : raw("")}
</dl>
${history.length ? html`<details><summary>${t("event.detail.history")}</summary>${rows}</details>` : raw("")}
</section>`;
}

/** GET /events: the event list, newest first. */
export function eventsPage(c) {
  const { t, admin } = c;
  const state = c.eventState || "all";
  const q = c.eventQuery || "";
  const rows = c.events || [];
  const link = (wantState, wantQ, wantPage) => {
    const u = new URLSearchParams();
    if (wantState && wantState !== "all") u.set("state", wantState);
    if (wantQ) u.set("q", wantQ);
    if (wantPage > 1) u.set("page", String(wantPage));
    const s = u.toString();
    return s ? `/events?${s}` : "/events";
  };
  const tab = (want, label) =>
    html`<a class="button${state === want ? " primary" : ""}" href="${link(want, q)}"${state === want ? raw(' aria-current="page"') : raw("")}>${label}</a>`;
  const table = rows.length
    ? html`<table class="list events">
<thead><tr>
  <th>${t("event.col_name")}</th><th>${t("event.col_when")}</th><th>${t("event.col_place")}</th>
  <th>${t("event.col_state")}</th><th>${t("event.col_items")}</th><th>${t("event.col_missing")}</th>
</tr></thead>
<tbody>${rows.map(
  (e) => html`<tr>
  <td data-label="${t("event.col_name")}"><a href="/events/${e.id}">${e.name}</a></td>
  <td data-label="${t("event.col_when")}">${fmtDate(c.lang, e.starts_at)} → ${fmtDate(c.lang, e.ends_at)}</td>
  <td data-label="${t("event.col_place")}">${e.place || t("audit.empty_value")}</td>
  <td data-label="${t("event.col_state")}">${eventStateBadge(c, e.state)}</td>
  <td data-label="${t("event.col_items")}">${e.item_count} <span class="hint">(${t("event.col_out", { count: e.out_count })})</span></td>
  <td data-label="${t("event.col_missing")}">${e.missing_count ? html`<span class="badge bad">${e.missing_count}</span>` : raw("")}</td>
</tr>`,
)}</tbody>
</table>`
    : html`<p class="hint">${t("event.empty")}</p>`;
  const pager = c.eventPages > 1
    ? html`<div class="pager">
  ${c.eventPage > 1 ? html`<a class="button" href="${link(state, q, c.eventPage - 1)}">${t("list.prev")}</a>` : raw("")}
  <span>${t("event.pager", { page: c.eventPage, pages: c.eventPages })}</span>
  ${c.eventPage < c.eventPages ? html`<a class="button" href="${link(state, q, c.eventPage + 1)}">${t("list.next")}</a>` : raw("")}
</div>`
    : raw("");
  const body = html`<h1>${t("event.title")}</h1>
<p class="hint">${t("event.intro")}</p>
${c.flash ? html`<p class="notice">${t(c.flash)}</p>` : raw("")}
<div class="actions event-filters">
  ${tab("all", t("event.filter_all"))}
  ${tab("planned", t("event.state.planned"))}
  ${tab("active", t("event.state.active"))}
  ${tab("closed", t("event.state.closed"))}
  ${tab("cancelled", t("event.state.cancelled"))}
  ${admin ? html`<a class="button primary" href="/events/new">${t("event.new")}</a>` : raw("")}
</div>
<form class="filters" method="get" action="/events">
  ${state !== "all" ? html`<input type="hidden" name="state" value="${state}">` : raw("")}
  <div><label for="event-q">${t("event.search")}</label>
    <input id="event-q" name="q" type="search" value="${q}"></div>
  <button class="primary" type="submit">${t("event.search")}</button>
  ${q ? html`<a class="button" href="${link(state, "", 1)}">${t("list.clean")}</a>` : raw("")}
</form>
${table}
${pager}`;
  return layout(c, { title: t("event.title"), page: "events", body });
}

/** GET/POST /events/new and /events/:id/edit. */
export function eventFormPage(c, { event = null, values = {}, errors = {} }) {
  const { t } = c;
  const editing = Boolean(event);
  const action = editing ? `/events/${event.id}/edit` : "/events/new";
  const err = (key) => (errors[key] ? html`<p class="error">${t(errors[key])}</p>` : raw(""));
  const body = html`<h1>${editing ? t("event.edit_title") : t("event.new_title")}</h1>
<form class="panel event-form" method="post" action="${action}">
${csrfField(c)}
${err("name")}
<label for="event-name">${t("event.field.name")}</label>
<input id="event-name" name="name" maxlength="200" required value="${values.name || ""}" placeholder="${t("event.field.name_placeholder")}">
<label for="event-place">${t("event.field.place")}</label>
<input id="event-place" name="place" maxlength="200" value="${values.place || ""}" placeholder="${t("event.field.place_placeholder")}">
${err("range")}
<div class="row">
  <div><label for="event-starts">${t("event.field.starts")}</label>
    <input id="event-starts" name="starts_at" type="datetime-local" required value="${values.starts_at || ""}"></div>
  <div><label for="event-ends">${t("event.field.ends")}</label>
    <input id="event-ends" name="ends_at" type="datetime-local" required value="${values.ends_at || ""}"></div>
</div>
<label for="event-notes">${t("event.field.notes")}</label>
<textarea id="event-notes" name="notes" maxlength="4000" rows="5">${values.notes || ""}</textarea>
<div class="form-submit">
  <button class="primary" type="submit">${editing ? t("event.form.save") : t("event.form.create")}</button>
  <a class="button" href="${editing ? `/events/${event.id}` : "/events"}">${t("event.form.cancel")}</a>
</div>
</form>`;
  return layout(c, { title: editing ? t("event.edit_title") : t("event.new_title"), page: "event", body });
}

/** GET /events/:id: lifecycle, item checklist and the scan entry points. */
export function eventPage(c) {
  const { t, admin } = c;
  const event = c.event;
  const items = c.eventItems || [];
  const counts = c.eventCounts || {};
  const active = event.state === "active";
  const open = event.state === "planned" || active;
  const round = event.check_started_at ? fmtDate(c.lang, event.check_started_at) : null;
  const progress = counts.out
    ? t("event.detail.progress", { checked: c.eventChecked || 0, out: counts.out })
    : t("event.detail.no_out");
  const actions = html`<div class="actions event-actions">
  ${event.state === "planned" ? html`<a class="button" href="/events/${event.id}/edit">${t("event.detail.edit")}</a>
    <form method="post" action="/events/${event.id}/start">${csrfField(c)}<button class="primary" type="submit">${t("event.detail.start")}</button></form>` : raw("")}
  ${active ? html`<form method="post" action="/events/${event.id}/close">${csrfField(c)}<button class="primary" type="submit">${t("event.detail.close")}</button></form>` : raw("")}
  ${open ? html`<form method="post" action="/events/${event.id}/cancel">${csrfField(c)}<button class="danger" type="submit">${t("event.detail.cancel")}</button></form>` : raw("")}
</div>`;
  const scanActions = active
    ? html`<div class="actions event-scan-actions">
  <a class="button primary" href="/events/${event.id}/scan?mode=out">${t("event.detail.scan_out")}</a>
  <a class="button" href="/events/${event.id}/scan?mode=check">${t("event.detail.scan_check")}</a>
  <a class="button" href="/events/${event.id}/scan?mode=return">${t("event.detail.scan_return")}</a>
</div>`
    : raw("");
  const addForm = open && admin
    ? html`<section class="panel event-add">
<h2>${t("event.detail.add_title")}</h2>
<p class="hint">${t("event.detail.add_hint")}</p>
<form class="row" method="post" action="/events/${event.id}/items">
${csrfField(c)}
<div><label for="event-code">${t("event.detail.add_code")}</label>
  <input id="event-code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX" required></div>
<div><label for="event-qty">${t("event.detail.add_qty")}</label>
  <input id="event-qty" name="qty" type="number" inputmode="numeric" min="1" max="100000" value="1" required></div>
<button class="primary" type="submit">${t("event.detail.add_button")}</button>
</form>
</section>`
    : raw("");
  const rowActions = (r) => {
    if (!admin) {
      return r.state === "out"
        ? html`<form method="post" action="/events/${event.id}/items/${r.item_id}/missing">${csrfField(c)}<input type="hidden" name="missing" value="${r.missing_at ? "0" : "1"}"><button type="submit">${r.missing_at ? t("event.detail.found") : t("event.detail.mark_missing")}</button></form>`
        : raw("");
    }
    return html`${r.state === "reserved" ? html`<form method="post" action="/events/${event.id}/items/${r.item_id}/remove">${csrfField(c)}<button type="submit">${t("event.detail.remove")}</button></form>` : raw("")}
${r.state === "out" ? html`<form method="post" action="/events/${event.id}/items/${r.item_id}/lost">${csrfField(c)}<button class="danger" type="submit">${t("event.detail.lost")}</button></form>` : raw("")}
${r.state === "out" ? html`<form method="post" action="/events/${event.id}/items/${r.item_id}/missing">${csrfField(c)}<input type="hidden" name="missing" value="${r.missing_at ? "0" : "1"}"><button type="submit">${r.missing_at ? t("event.detail.found") : t("event.detail.mark_missing")}</button></form>` : raw("")}`;
  };
  const table = items.length
    ? html`<table class="list event-items">
<thead><tr>
  <th>${t("event.detail.name")}</th><th>${t("event.detail.qty")}</th><th>${t("event.detail.state")}</th>
  <th>${t("event.detail.checked")}</th><th>${t("event.detail.original_location")}</th><th></th>
</tr></thead>
<tbody>${items.map(
  (r) => html`<tr>
  <td data-label="${t("event.detail.name")}"><a href="/r/${String(r.code).toLowerCase()}">${r.name || prettyCode(r.code)}</a><span class="audit-code">${prettyCode(r.code)}</span></td>
  <td data-label="${t("event.detail.qty")}">${r.qty}</td>
  <td data-label="${t("event.detail.state")}"><span class="badge ${r.state === "out" ? "busy" : r.state === "lost" ? "bad" : r.state === "returned" ? "available" : ""}">${t(eventItemStateKey(r.state))}</span>${r.missing_at ? html` <span class="badge bad">${t("event.missing_yes")}</span>` : raw("")}</td>
  <td data-label="${t("event.detail.checked")}">${r.last_checked_at ? fmtDate(c.lang, r.last_checked_at) : t("event.checked_never")}</td>
  <td data-label="${t("event.detail.original_location")}">${r.original_location || t("audit.empty_value")}</td>
  <td>${rowActions(r)}</td>
</tr>`,
)}</tbody>
</table>`
    : html`<p class="hint">${t("event.detail.no_items")}</p>`;
  const body = html`<p class="hint"><a href="/events">${t("event.back")}</a></p>
<h1>${event.name} ${eventStateBadge(c, event.state)}</h1>
${c.flash ? html`<p class="notice">${t(c.flash)}</p>` : raw("")}
${c.eventError ? html`<p class="error">${t(c.eventError)}</p>` : raw("")}
<dl class="item">
  <dt>${t("event.field.place")}</dt><dd>${event.place || t("audit.empty_value")}</dd>
  <dt>${t("event.field.starts")}</dt><dd>${fmtDate(c.lang, event.starts_at)}</dd>
  <dt>${t("event.field.ends")}</dt><dd>${fmtDate(c.lang, event.ends_at)}</dd>
  <dt>${t("event.detail.created_by")}</dt><dd>${event.created_by}</dd>
  ${event.notes ? html`<dt>${t("event.field.notes")}</dt><dd>${event.notes}</dd>` : raw("")}
</dl>
${actions}
${scanActions}
<p class="hint">${t("event.detail.counts", { reserved: counts.reserved || 0, out: counts.out || 0, returned: counts.returned || 0, lost: counts.lost || 0 })}</p>
<p class="hint">${progress}${round ? html` · ${t("event.detail.round", { when: round })}` : raw("")}</p>
${active ? html`<form method="post" action="/events/${event.id}/check/start">${csrfField(c)}<button type="submit">${t("event.detail.start_check")}</button></form>` : raw("")}
${addForm}
<h2>${t("event.detail.items")}</h2>
${table}`;
  return layout(c, { title: event.name, page: "event", body });
}

/** GET /events/:id/scan: camera checklist for out, check or return. */
export function eventScanPage(c) {
  const { t } = c;
  const event = c.scanEvent;
  const mode = c.scanMode || "out";
  const items = (c.scanItems || []).filter((r) => (mode === "out" ? r.state === "reserved" : r.state === "out"));
  const counts = c.scanCounts || {};
  const title = mode === "out" ? t("event.scan.out_title") : mode === "check" ? t("event.scan.check_title") : t("event.scan.return_title");
  const hint = mode === "out" ? t("event.scan.out_hint") : mode === "check" ? t("event.scan.check_hint") : t("event.scan.return_hint");
  const progress = mode === "check"
    ? t("event.scan.progress", { checked: c.scanChecked || 0, out: counts.out || 0 })
    : t("event.scan.counts", { out: counts.out || 0, missing: counts.missing || 0 });
  const list = items.length
    ? html`<ul class="loan-list event-scan-list">
${items.map(
  (r) => html`<li data-scan-code="${r.code}"><a href="/r/${String(r.code).toLowerCase()}">${r.name || prettyCode(r.code)}</a> <span class="hint">${prettyCode(r.code)}</span> <span class="badge ${r.state === "out" ? "busy" : ""}">${t(eventItemStateKey(r.state))}</span>${r.missing_at ? html` <span class="badge bad">${t("event.missing_yes")}</span>` : raw("")}</li>`,
)}
</ul>`
    : html`<p class="hint">${t("event.scan.no_rows")}</p>`;
  return layout(c, {
    title,
    page: "scan",
    body: html`<p class="hint"><a href="/events/${event.id}">${t("event.scan.back")}</a></p>
<h1>${title}</h1>
<p class="subtitle">${event.name}</p>
<p class="hint">${hint}</p>
${c.eventError ? html`<p class="error">${t(c.eventError)}</p>` : raw("")}
${c.flash ? html`<p class="notice">${t(c.flash)}</p>` : raw("")}
<p class="hint" data-scan-progress>${progress}</p>
<div class="scanner" data-scanner-root
  data-scanner-endpoint="/events/${event.id}/scan"
  data-scanner-mode="${mode}"
  data-scanner-csrf="${c.csrf}"
  data-msg-denied="${t("add.camera_denied")}"
  data-msg-unsupported="${t("add.unsupported")}"
  data-msg-scanning="${t("add.scanning")}"
  data-msg-notours="${t("add.not_ours")}"
  data-msg-ok="${t("event.scan.saved")}"
  data-msg-already="${t("event.scan.already")}"
  data-msg-failed="${t("event.scan.failed")}">
  <video class="scanner-video" data-scanner-video playsinline muted hidden></video>
  <p class="hint" data-scanner-status>${t("add.camera_hint")}</p>
  <div class="actions">
    <button class="primary" type="button" data-scanner-start>${t("add.camera_start")}</button>
    <button type="button" data-scanner-stop hidden>${t("add.camera_stop")}</button>
  </div>
</div>
<form class="scan-manual" method="post" action="/events/${event.id}/scan">
${csrfField(c)}
<input type="hidden" name="mode" value="${mode}">
<label for="code">${t("event.scan.typed_label")}</label>
<div class="row">
  <input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX">
  <button type="submit">${t("event.scan.typed_button")}</button>
</div>
</form>
<h2>${t("event.scan.list")}</h2>
${list}
<script src="${c.asset("/vendor/jsQR.js")}" defer></script>
<script src="${c.asset("/static/scan.js")}" defer></script>`,
  });
}

function statusButtons(c, item) {
  const { t } = c;
  return STATUSES.map((s) =>
    html`<form method="post" action="/r/${item.code.toLowerCase()}/status">${csrfField(c)}<input type="hidden" name="status" value="${s}"><button type="submit" class="${s === item.status ? "primary" : ""}">${t(`item.status.${s}`)}</button></form>`,
  );
}

export function fmtDate(lang, iso) {
  return formatDateTime(lang, iso);
}

// ------------------------------------------------------------ audit (§8.16)

const AUDIT_FIELD_KEYS = {
  name: "item.name",
  category: "item.category",
  model: "item.model",
  serial: "item.serial",
  location: "item.location",
  status: "item.status",
  held_by: "item.held_by",
  thanks_to: "item.thanks_to",
  for_sale: "item.for_sale",
  leaseable: "item.leaseable",
  qty_mode: "form.qty_mode",
  qty: "item.qty",
  notes: "item.notes",
  code: "audit.sticker",
};

function auditActionLabel(c, action) {
  return AUDIT_ACTIONS.includes(action) ? c.t(`audit.action.${action}`) : action;
}

/** Snapshots are JSON text written by the store; a corrupt row must not break a page. */
function auditJson(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function auditFieldLabel(c, key) {
  return AUDIT_FIELD_KEYS[key] ? c.t(AUDIT_FIELD_KEYS[key]) : key;
}

function auditValue(c, key, value) {
  if (value === null || value === undefined || value === "") {
    return html`<span class="hint">${c.t("audit.empty_value")}</span>`;
  }
  if (key === "status" && STATUSES.includes(value)) {
    return html`<span class="badge ${value}">${c.t(`item.status.${value}`)}</span>`;
  }
  if (key === "qty_mode" && QTY_MODES.includes(value)) return c.t(`form.qty_mode.${value}`);
  if (key === "for_sale" || key === "leaseable") return c.t(Number(value) === 1 ? "audit.yes" : "audit.no");
  if (key === "code") return prettyCode(String(value));
  if (key === "due_at") return fmtDate(c.lang, value);
  if (key === "delta") return `${Number(value) > 0 ? "+" : ""}${value}`;
  return String(value);
}

/** One field list; with a before snapshot the values read as old → new. */
function auditDiff(c, before, after, keys) {
  const rows = [];
  for (const key of keys) {
    const oldValue = before ? before[key] : undefined;
    const newValue = after ? after[key] : undefined;
    if (before && after && String(oldValue) === String(newValue)) continue;
    if (!before && newValue === undefined) continue;
    if (!after && oldValue === undefined) continue;
    rows.push(html`<li><span class="audit-field">${auditFieldLabel(c, key)}</span> ${before
      ? html`<span class="audit-old">${auditValue(c, key, oldValue)}</span> <span aria-hidden="true">→</span> `
      : raw("")}<span class="audit-new">${auditValue(c, key, newValue)}</span></li>`);
  }
  return rows.length ? html`<ul class="audit-diff">${rows}</ul>` : html`<span class="hint">${c.t("audit.no_changes")}</span>`;
}

function auditChannel(c, channel) {
  return c.t(`leases.channel_${channel === "web" || channel === "kiosk" ? channel : "api"}`);
}

/** The change itself, per action, from the two JSON snapshots. */
function auditDetails(c, row) {
  const { t } = c;
  const before = auditJson(row.before);
  const after = auditJson(row.after);
  switch (row.action) {
    case "update":
    case "bulk_update":
      return auditDiff(c, before, after, Object.keys(after || {}));
    case "register":
      return auditDiff(c, null, after, ["category", "location", "status", "qty", "for_sale", "leaseable", "notes"]);
    case "status":
      return auditDiff(c, before, after, ["status"]);
    case "qty":
      return auditDiff(c, before, after, after && after.qty !== undefined ? ["qty"] : ["delta"]);
    case "delete":
    case "restore":
      return auditDiff(c, before, null, ["status", "qty", "location", "category"]);
    case "rebind": {
      const from = (before && before.code) || row.code;
      const to = (after && after.code) || "";
      return html`<span class="audit-field">${t("audit.sticker")}</span> <span class="audit-old">${prettyCode(from)}</span> <span aria-hidden="true">→</span> <span class="audit-new">${prettyCode(to)}</span>`;
    }
    case "photo_add":
    case "photo_replace":
    case "photo_remove":
      return html`<span class="audit-field">${t("audit.photo")}</span> ${(after && after.name) || (before && before.name) || ""}`;
    case "photo_move":
      return html`<span class="audit-field">${t("audit.photo")}</span> ${(after && after.name) || (before && before.name) || ""} <span class="audit-field">${t("audit.position")}</span> <span class="audit-old">${before && before.position}</span> <span aria-hidden="true">→</span> <span class="audit-new">${after && after.position}</span>`;
    case "lease":
      return html`<ul class="audit-diff">
<li><span class="audit-field">${t("leases.col_borrower")}</span> ${after && after.borrower}</li>
<li><span class="audit-field">${t("leases.col_qty")}</span> ${after && after.qty}</li>
<li><span class="audit-field">${t("leases.col_due")}</span> ${fmtDate(c.lang, after && after.due_at)}</li>
<li><span class="audit-field">${t("leases.col_channel")}</span> ${auditChannel(c, after && after.channel)}</li>
</ul>`;
    case "lease_return":
      return html`<ul class="audit-diff">
<li><span class="audit-field">${t("leases.col_borrower")}</span> ${before && before.borrower}</li>
<li><span class="audit-field">${t("leases.col_qty")}</span> ${before && before.qty}</li>
</ul>`;
    case "event_out":
    case "event_return":
    case "event_lost":
      return html`<ul class="audit-diff">
<li><span class="audit-field">${t("event.detail.event")}</span> ${after && after.event_name}</li>
<li><span class="audit-field">${t("event.detail.qty")}</span> ${after && after.qty}</li>
${after && after.location ? html`<li><span class="audit-field">${t("event.detail.original_location")}</span> ${after.location}</li>` : raw("")}
</ul>`;
    case "event_missing":
    case "event_found":
      return html`<ul class="audit-diff">
<li><span class="audit-field">${t("event.detail.event")}</span> ${after && after.event_name}</li>
</ul>`;
    default:
      return raw("");
  }
}

function auditItemCell(c, row) {
  const code = row.item_code || row.code;
  const label = row.item_name || prettyCode(code);
  return html`<a href="/r/${String(code).toLowerCase()}">${label}</a><span class="audit-code">${prettyCode(code)}</span>`;
}

function auditState(c, row) {
  if (row.item_id === null || row.item_id === undefined) return html`<span class="hint">${c.t("audit.empty_value")}</span>`;
  if (row.item_deleted_at) return html`<span class="badge bad">${c.t("audit.deleted")}</span>`;
  const status = row.item_status;
  const badge = STATUSES.includes(status) ? html`<span class="badge ${status}">${c.t(`item.status.${status}`)}</span>` : raw("");
  return html`${badge}${Number(row.item_qty) !== 1 ? html` <span class="hint">×${row.item_qty}</span>` : raw("")}${row.item_location ? html`<span class="audit-where">${row.item_location}</span>` : raw("")}`;
}

/** §8.3: the item page's own audit strip, newest first. */
export function auditPanel(c, rows = []) {
  const { t } = c;
  return html`<section class="panel audit-panel">
<h2>${t("audit.history")}</h2>
<p class="hint">${t("audit.history_intro")}</p>
${rows.length
  ? html`<ol class="audit-list">${rows.map((row) => html`<li>
<span class="audit-when"><time datetime="${row.at}">${fmtDate(c.lang, row.at)}</time> · <strong>${auditActionLabel(c, row.action)}</strong> · ${row.actor_name || row.actor}</span>
${auditDetails(c, row)}
</li>`)}</ol>`
  : html`<p class="hint">${t("audit.no_history")}</p>`}
</section>`;
}

/** §8.16: the admin audit log, every change newest first. */
export function auditPage(c) {
  const { t } = c;
  const rows = c.auditRows || [];
  const q = c.auditQuery || "";
  const action = c.auditAction || "";
  const page = c.auditPage || 1;
  const pages = c.auditPages || 1;
  const link = (wantAction, wantQ, wantPage) => {
    const u = new URLSearchParams();
    if (wantAction) u.set("action", wantAction);
    if (wantQ) u.set("q", wantQ);
    if (wantPage > 1) u.set("page", String(wantPage));
    const s = u.toString();
    return s ? `/audit?${s}` : "/audit";
  };
  const table = rows.length
    ? html`<table class="list audit">
<thead><tr>
  <th>${t("audit.col_when")}</th><th>${t("audit.col_item")}</th><th>${t("audit.col_state")}</th>
  <th>${t("audit.col_action")}</th><th>${t("audit.col_actor")}</th><th>${t("audit.col_details")}</th>
</tr></thead>
<tbody>${rows.map((row) => html`<tr>
  <td data-label="${t("audit.col_when")}"><time datetime="${row.at}">${fmtDate(c.lang, row.at)}</time></td>
  <td data-label="${t("audit.col_item")}">${auditItemCell(c, row)}</td>
  <td data-label="${t("audit.col_state")}">${auditState(c, row)}</td>
  <td data-label="${t("audit.col_action")}"><span class="audit-action">${auditActionLabel(c, row.action)}</span></td>
  <td data-label="${t("audit.col_actor")}">${row.actor_name || row.actor}</td>
  <td data-label="${t("audit.col_details")}">${auditDetails(c, row)}</td>
</tr>`)}</tbody>
</table>`
    : html`<p class="hint">${t("audit.empty")}</p>`;
  const pager = pages > 1
    ? html`<div class="pager">
  ${page > 1 ? html`<a class="button" href="${link(action, q, page - 1)}">${t("list.prev")}</a>` : raw("")}
  <span>${t("audit.pager", { page, pages })}</span>
  ${page < pages ? html`<a class="button" href="${link(action, q, page + 1)}">${t("list.next")}</a>` : raw("")}
</div>`
    : raw("");
  const body = html`<h1>${t("audit.title")}</h1>
<p class="hint">${t("audit.intro")}</p>
<form class="filters" method="get" action="/audit">
  <div><label for="audit-q">${t("audit.search")}</label>
    <input id="audit-q" name="q" type="search" value="${q}"></div>
  <div><label for="audit-action">${t("audit.filter_action")}</label>
    <select id="audit-action" name="action"><option value="">${t("audit.filter_all")}</option>${AUDIT_ACTIONS.map(
      (a) => html`<option value="${a}"${a === action ? raw(" selected") : raw("")}>${auditActionLabel(c, a)}</option>`,
    )}</select></div>
  <button class="primary" type="submit">${t("audit.search")}</button>
  ${q || action ? html`<a class="button" href="/audit">${t("list.clean")}</a>` : raw("")}
</form>
${table}
${pager}`;
  return layout(c, { title: t("audit.title"), page: "audit", body });
}

/** One reorder button: left/right swaps a neighbour, main moves the photo first. */
function photoMoveForm(c, code, id, dir, label, text) {
  return html`<form class="photo-move" method="post" action="/r/${code.toLowerCase()}/photo/${id}/move">${csrfField(c)}<input type="hidden" name="dir" value="${dir}"><button class="link" type="submit" aria-label="${label}" title="${label}">${text}</button></form>`;
}

/** The item's photos, order controls, missing-file recovery, and upload form (§8.8). */
export function photoPanel(c, item, code, photos = [], missingPhotoIds = new Set()) {
  const { t } = c;
  const src = (p) => photoHref(c, p.name, code, p.id);
  const missing = photos.filter((p) => missingPhotoIds.has(p.id)).length;
  return html`
<section class="panel photo-panel">
<h2>${t("item.photo")}</h2>
${missing
  ? html`<p class="hint photo-missing-hint">${t("list.photo_lost", { missing, total: photos.length })}</p>`
  : raw("")}
${photos.length
  ? html`<ul class="photo-grid">
${photos.map((p, i) => {
  const main = i === 0;
  const deleteForm = html`<form method="post" action="/r/${code.toLowerCase()}/photo/${p.id}/delete">
${csrfField(c)}
<button class="link danger" type="submit">${t("photo.delete")}</button>
</form>`;
  const tools = html`<div class="photo-tools">
${i > 0 ? photoMoveForm(c, code, p.id, "left", t("photo.move_left"), "←") : raw("")}
${i < photos.length - 1 ? photoMoveForm(c, code, p.id, "right", t("photo.move_right"), "→") : raw("")}
${i > 0 ? photoMoveForm(c, code, p.id, "main", t("photo.make_main"), t("photo.make_main")) : raw("")}
${deleteForm}
</div>`;
  const badge = main ? html`<span class="photo-main-label">${t("photo.main")}</span>` : raw("");
  if (missingPhotoIds.has(p.id)) {
    return html`<li class="photo-missing${main ? " photo-main" : ""}">
<div class="photo-frame">
<div class="photo-missing-box" role="img" aria-label="${t("photo.missing")}"><span>${t("photo.missing")}</span></div>
${badge}
</div>
${tools}
<form method="post" action="/r/${code.toLowerCase()}/photo/${p.id}/replace" enctype="multipart/form-data">
${csrfField(c)}
<label class="button photo-replace-pick" for="photo-replace-${p.id}">${t("photo.replace")}</label>
<input class="sr-only" id="photo-replace-${p.id}" name="photo" type="file" accept="image/jpeg,image/png,image/webp" data-room="1">
<div class="photo-queue" data-photo-queue>
<div class="photo-preview-row" data-photo-previews data-msg-remove="${t("photo.remove")}"></div>
<button class="primary" type="submit">${t("photo.upload")}</button>
</div>
</form>
</li>`;
  }
  return html`<li class="${main ? "photo-main" : ""}">
<div class="photo-frame">
<a href="${src(p)}"><img class="photo-thumb" src="${src(p)}" alt="${t("item.photo")}" loading="lazy"></a>
${badge}
</div>
${tools}
</li>`;
})}
</ul>`
  : html`<p class="hint">${t("photo.none")}</p>`}
<form method="post" action="/r/${code.toLowerCase()}/photo" enctype="multipart/form-data">
${csrfField(c)}
<label for="photo-file">${photos.length ? t("photo.add_more") : t("photo.add")}</label>
${photoPickers(c, "photo-file", Math.max(0, MAX_PHOTOS - photos.length))}
<div class="photo-queue" data-photo-queue>
<div class="photo-preview-row" data-photo-previews data-msg-remove="${t("photo.remove")}"></div>
<p class="hint">${t("photo.hint")}</p>
<button class="primary" type="submit">${t("photo.upload")}</button>
</div>
</form>
${cropTemplate(c)}
</section>`;
}

/**
 * The two ways to add photos (§8.8), as buttons: "Take photo" opens the phone's
 * rear camera straight away (`capture="environment"`), "Choose files" opens the
 * gallery/file picker. Both are plain `name="photo"` file inputs, so app.js crops,
 * downscales and previews either one, and without JS they still post. The camera
 * button only shows on touch screens; on a desktop it would be a second file picker.
 */
function photoPickers(c, id, room = MAX_PHOTOS) {
  const { t } = c;
  return html`<div class="photo-pick">
<label class="button primary photo-camera"><input class="sr-only" name="photo" type="file" accept="image/*" capture="environment" data-room="${room}">${t("photo.take")}</label>
<label class="button photo-files"><input class="sr-only" id="${id}" name="photo" type="file" accept="image/jpeg,image/png,image/webp" multiple data-room="${room}">${t("photo.choose")}</label>
</div>`;
}

/** The sticker for this item's current code (§8.3): QR + text + SVG download. */
export function stickerPanel(c, code) {
  const { t } = c;
  const url = c.stickerUrl(code);
  return html`
<section class="panel">
<h2>${t("codes.sticker_text", { code: prettyCode(code) })}</h2>
<div class="code-panel">
  ${raw(matrixToSvg(qrMatrix(url, "M"), { px: 120, quiet: 2, title: prettyCode(code), cls: "qr" }))}
  <div>
    <div class="code">${prettyCode(code)}</div>
    <div class="hint">${hostOf(url)}</div>
    <p><a class="button" href="/codes/svg?code=${code.toLowerCase()}">${t("codes.download_sticker")}</a></p>
  </div>
</div>
</section>`;
}

export const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

// ------------------------------------------------------ register / edit form (§8.2)

export function formFields(c, values, errors, { code, categories, locations, mode }) {
  const { t } = c;
  const err = (k) => (errors && errors[k] ? html` <span class="error">${t(errors[k])}</span>` : raw(""));
  const v = values || {};
  const cats = unique([...SEED_CATEGORIES, ...(categories || [])]);
  const datalist = html`<datalist id="names">${(c.names || []).map((x) => html`<option value="${x}">`)}</datalist><datalist id="categories">${cats.map((x) => html`<option value="${x}">`)}</datalist><datalist id="locations">${(locations || []).map((x) => html`<option value="${x}">`)}</datalist>`;
  return html`
${datalist}
${mode === "register"
  ? html`<label for="photo">${t("item.photo")}${err("photo")}</label>
${photoPickers(c, "photo")}
<div class="photo-preview-row" data-photo-previews data-msg-remove="${t("photo.remove")}"></div>
<p class="hint">${t("photo.hint")}</p>
${cropTemplate(c)}`
  : raw("")}
<label for="name">${t("item.name")} *${err("name")}</label>
<div class="combo"><input id="name" name="name" list="names" data-suggest="names" autocomplete="off" required maxlength="200" value="${v.name || ""}" placeholder="${t("form.name_placeholder")}"></div>
<label for="category">${t("item.category")} *${err("category")}</label>
<div class="combo"><input id="category" name="category" list="categories" data-suggest="categories" autocomplete="off" required maxlength="100" value="${v.category || ""}" placeholder="${t("form.category_placeholder")}"></div>
<label for="model">${t("item.model")}</label>
<input id="model" name="model" maxlength="200" value="${v.model || ""}" placeholder="${t("form.model_placeholder")}">
<label for="serial">${t("item.serial")}</label>
<input id="serial" name="serial" maxlength="200" value="${v.serial || ""}" placeholder="${t("form.serial_placeholder")}">
<label for="location">${t("item.location")}</label>
<div class="combo"><input id="location" name="location" list="locations" data-suggest="locations" autocomplete="off" maxlength="200" value="${v.location || ""}" placeholder="${t("form.location_placeholder")}"></div>
<fieldset>
  <legend>${t("item.status")}</legend>
  ${STATUSES.map(
    (s) => html`<label class="radio"><input type="radio" name="status" value="${s}"${(v.status || "available") === s ? raw(" checked") : raw("")}> ${t(`item.status.${s}`)}</label>`,
  )}
</fieldset>
<label for="held_by">${t("item.held_by")}</label>
<input id="held_by" name="held_by" maxlength="200" value="${v.held_by || ""}" placeholder="${t("form.held_by_placeholder")}">
<label for="thanks_to">${t("item.thanks_to")}</label>
<input id="thanks_to" name="thanks_to" maxlength="200" value="${v.thanks_to || ""}" placeholder="${t("form.thanks_to_placeholder")}">
<label class="check"><input type="checkbox" name="for_sale" value="1"${v.for_sale ? raw(" checked") : raw("")}> ${t("item.for_sale")}</label>
<label class="check"><input type="checkbox" name="leaseable" value="1"${v.leaseable ? raw(" checked") : raw("")}> ${t("item.leaseable")}</label>
<label for="qty">${t("item.qty")}${err("qty")}</label>
<input id="qty" name="qty" type="number" inputmode="numeric" min="0" max="100000" value="${v.qty ?? 1}">
<fieldset>
  <legend>${t("form.qty_mode")}</legend>
  ${QTY_MODES.map(
    (m) => html`<label class="radio"><input type="radio" name="qty_mode" value="${m}"${(v.qty_mode || "count") === m ? raw(" checked") : raw("")}> ${t(`form.qty_mode.${m}`)}</label>`,
  )}
</fieldset>
<label for="notes">${t("item.notes")}</label>
<textarea id="notes" name="notes" rows="4" maxlength="4000" placeholder="${t("form.notes_placeholder")}">${v.notes || ""}</textarea>
${mode === "register"
  ? html`<p class="hint">${t("scan.unclaimed_prompt")}</p><div class="actions form-submit"><button class="primary" type="submit">${t("form.register")}</button></div>`
  : html`<div class="actions form-submit"><button class="primary" type="submit">${t("form.save")}</button> <a class="button" href="/r/${code.toLowerCase()}">${t("form.cancel")}</a></div>`}`;
}

function editForm(c, code, item, errors) {
  return html`<form method="post" action="/r/${code.toLowerCase()}/edit">
${csrfField(c)}
${formFields(c, item, errors, { code, categories: c.categories, locations: c.locations, mode: "edit" })}
</form>`;
}

export function registerPage(c, { code, values, errors, categories, locations }) {
  const { t } = c;
  return layout(c, {
    title: t("scan.claim_cta"),
    page: "register",
    cropper: true,
    body: html`<h1>${t("scan.claim_cta")}</h1>
<p class="readonly">${prettyCode(code)}</p>
<form method="post" action="/r/${code.toLowerCase()}/register" enctype="multipart/form-data">
${csrfField(c)}
${formFields(c, values, errors, { code, categories: categories || c.categories, locations: locations || c.locations, mode: "register" })}
</form>`,
  });
}

export function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

// ---------------------------------------------------------- 410 / 409 pages (§8.6)

export function gonePage(c, { code, reason }) {
  const { t, member } = c;
  const key = reason === "deleted" ? "scan.deleted" : "scan.revoked";
  const action = member
    ? reason === "deleted"
      ? html`<form method="post" action="/r/${code.toLowerCase()}/restore">${csrfField(c)}<input type="hidden" name="confirm" value="1"><button class="primary" type="submit">${t("action.restore")}</button></form>`
      : html`<form method="post" action="/items/new">${csrfField(c)}<button type="submit">${t("action.new_with_new_code")}</button></form>`
    : raw("");
  return layout(c, {
    title: t(key),
    page: "gone",
    body: html`<h1>${t(key)}</h1>
<p class="readonly">${prettyCode(code)}</p>
${action}
<p><a href="/">${t("nav.home")}</a></p>`,
  });
}

export function takenPage(c, { code, existing }) {
  const { t } = c;
  return layout(c, {
    title: t("err.code_taken"),
    page: "taken",
    body: html`<h1>${t("err.code_taken")}</h1>
<p class="readonly">${prettyCode(code)}</p>
<p><a href="/r/${existing.code.toLowerCase()}">${existing.name || prettyCode(existing.code)}</a></p>
<p><a class="button" href="/r/${code.toLowerCase()}">${t("scan.public_title")}</a></p>
<form method="post" action="/r/${code.toLowerCase()}/rebind">${csrfField(c)}<input type="hidden" name="confirm" value="1"><button class="danger" type="submit">${t("action.rebind_new_code")}</button></form>`,
  });
}

export function notFoundPage(c) {
  return errorPage(c, 404, "scan.not_found", html`<p>${c.t("scan.not_found_detail")}</p>`);
}

// --------------------------------------------------------- add by phone (§8.9)

/** The scan page: camera QR reader with a typed code as the fallback. */
export function scanPage(c, { error } = {}) {
  const { t } = c;
  return layout(c, {
    title: t("add.title"),
    page: "add",
    body: html`<h1>${t("add.title")}</h1>
<p class="subtitle">${t("add.subtitle")}</p>
${error ? html`<p class="error">${t(error)}</p>` : raw("")}
<div class="scanner" data-scanner-root
  data-msg-denied="${t("add.camera_denied")}"
  data-msg-unsupported="${t("add.unsupported")}"
  data-msg-scanning="${t("add.scanning")}"
  data-msg-notours="${t("add.not_ours")}">
  <video class="scanner-video" data-scanner-video playsinline muted hidden></video>
  <p class="hint" data-scanner-status>${t("add.camera_hint")}</p>
  <div class="actions">
    <button class="primary" type="button" data-scanner-start>${t("add.camera_start")}</button>
    <button type="button" data-scanner-stop hidden>${t("add.camera_stop")}</button>
  </div>
</div>
<form class="scan-manual" method="get" action="/add">
  <label for="code">${t("add.manual")}</label>
  <div class="row">
    <input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX">
    <button type="submit">${t("add.continue")}</button>
  </div>
</form>
<p class="hint">${t("add.https_hint")}</p>
<script src="${c.asset("/vendor/jsQR.js")}" defer></script>
<script src="${c.asset("/static/scan.js")}" defer></script>`,
  });
}

// --------------------------------------------------------- /codes print page (§8.7)

export function codesFormPage(c, { n }) {
  const { t } = c;
  return layout(c, {
    title: t("codes.title"),
    page: "codes",
    body: html`<h1>${t("codes.title")}</h1>
<form class="sheet-form" method="get" action="/codes">
  <div><label for="n">${t("codes.count")}</label><input id="n" name="n" type="number" min="1" max="${500}" value="${n}"></div>
  <button class="primary" type="submit">${t("codes.view")}</button>
</form>`,
  });
}

export function codesSheetPage(c, { stickers, n }) {
  const { t } = c;
  return layout(c, {
    title: t("codes.title"),
    page: "codes",
    body: html`<h1 class="no-print">${t("codes.title")}</h1>
<div class="no-print actions">
  <button class="primary" type="button" data-print>${t("codes.print")}</button>
  <a class="button" href="/codes/svg?n=${n}">${t("codes.download_svg")}</a>
  <a class="button" href="/codes?n=${n}">${t("codes.new_sheet")}</a>
</div>
<div class="sheet">
${stickers.map(
  (s) => html`<div class="sticker" data-code="${s.code.toLowerCase()}">
  ${raw(matrixToSvg(qrMatrix(s.url, "M"), { px: 96, quiet: 0 }))}
  <div>
    <div class="text">${stickerLines(s.code)[0]}
${stickerLines(s.code)[1]}</div>
    <div class="host">${hostOf(s.url)}</div>
  </div>
</div>`,
)}
</div>`,
  });
}

/** API token management (§8.13): create, see the list, revoke. Admins only. */
export function tokensPage(c) {  const { t, admin, tokenList = [], createdToken, createdRow, tokenError, revokedId, setupPayload } = c;
  const api = "/api/v1";
  const created = createdToken
    ? html`<section class="panel token-created">
<h2>${t("tokens.created")}</h2>
<p class="hint">${t("tokens.created_hint")}</p>
<div class="code-panel">
  <code class="code" data-token>${createdToken}</code>
  <button type="button" class="primary" data-copy="${createdToken}" data-copied-label="${t("tokens.copied")}">${t("tokens.copy")}</button>
</div>
<p class="hint">${t("tokens.auth_hint")}</p>
<div class="code-panel"><code class="code readonly">curl -H "Authorization: Bearer ${createdToken}" /api/v1/me</code></div>
${setupPayload ? html`<div class="token-setup">
  <h3>${t("tokens.setup_title")}</h3>
  <p class="hint">${t("tokens.setup_hint")}</p>
  <div class="token-qr" data-setup-qr>${raw(matrixToSvg(qrMatrix(setupPayload, "M"), { px: 180, quiet: 4, title: t("tokens.setup_title") }))}</div>
  <p class="warning">${t("tokens.setup_warning")}</p>
  <p class="hint">${t("tokens.setup_text")}</p>
  <div class="code-panel">
    <code class="code readonly" data-setup-payload>${setupPayload}</code>
    <button type="button" class="primary" data-copy="${setupPayload}" data-copied-label="${t("tokens.copied")}">${t("tokens.copy")}</button>
  </div>
</div>` : raw("")}
</section>`
    : raw("");

  const rows = tokenList.map((row) => {
    const dead = Boolean(row.revoked_at);
    return html`<tr>
  <td data-label="${t("tokens.col_name")}">${row.name}${dead ? html`<div class="hint">${t("tokens.revoked_at", { when: fmtDate(c.lang, row.revoked_at) })}</div>` : raw("")}</td>
  <td data-label="${t("tokens.col_prefix")}"><code>${row.prefix}…</code></td>
  <td data-label="${t("tokens.col_scope")}"><span class="badge">${t(`tokens.scope_${row.scope}`)}</span></td>
  <td data-label="${t("tokens.col_created")}">${fmtDate(c.lang, row.created_at)}</td>
  <td data-label="${t("tokens.col_used")}">${row.last_used_at ? fmtDate(c.lang, row.last_used_at) : t("tokens.never_used")}</td>
  <td>${dead
    ? raw("")
    : html`<form method="post" action="/admin/tokens/${row.id}/revoke">${csrfField(c)}<button class="danger" type="submit">${t("tokens.revoke")}</button></form>`}</td>
</tr>`;
  });

  const form = admin
    ? html`<form class="panel token-form" method="post" action="/admin/tokens">
${csrfField(c)}
<h2>${t("tokens.create")}</h2>
${tokenError ? html`<p class="error">${t(tokenError)}</p>` : raw("")}
<div><label for="token-name">${t("tokens.name")}</label><input id="token-name" name="name" maxlength="100" value="${c.name || ""}" required></div>
<p class="hint">${t("tokens.name_hint")}</p>
<fieldset><legend>${t("tokens.scope")}</legend>
  <label class="radio"><input type="radio" name="scope" value="read"${(c.scope || "read") === "read" ? raw(" checked") : raw("")}> ${t("tokens.scope_read")}</label>
  <label class="radio"><input type="radio" name="scope" value="write"${c.scope === "write" ? raw(" checked") : raw("")}> ${t("tokens.scope_write")}</label>
  <label class="radio"><input type="radio" name="scope" value="kiosk"${c.scope === "kiosk" ? raw(" checked") : raw("")}> ${t("tokens.scope_kiosk")}</label>
</fieldset>
<p class="hint">${t("tokens.scope_kiosk_hint")}</p>
<div class="form-submit"><button class="primary" type="submit">${t("tokens.create_submit")}</button></div>
</form>`
    : html`<p class="readonly">${t("tokens.readonly")}</p>`;

  const list = tokenList.length
    ? html`<table class="list tokens">
<thead><tr>
  <th>${t("tokens.col_name")}</th><th>${t("tokens.col_prefix")}</th><th>${t("tokens.col_scope")}</th>
  <th>${t("tokens.col_created")}</th><th>${t("tokens.col_used")}</th><th></th>
</tr></thead>
<tbody>${rows}</tbody>
</table>`
    : html`<p class="hint">${t("tokens.empty")}</p>`;

  return layout(c, {
    title: t("tokens.title"),
    page: "tokens",
    body: html`<h1>${t("tokens.title")}</h1>
<p class="hint">${t("tokens.intro")} <a href="${api}/docs">${t("tokens.docs")}</a></p>
${revokedId ? html`<p class="notice">${t("tokens.revoked_flash")}</p>` : raw("")}
${created}
${form}
<h2>${t("tokens.list")}</h2>
${list}`,
  });
}

/** §8.14: the admin loans page — what is out, what is late, what came back. */
export function leasesPage(c) {
  const { t, admin } = c;
  const state = c.leaseState || "open";
  const q = c.leaseQuery || "";
  const rows = c.leases || [];
  const overdue = c.overdueCount || 0;
  const link = (want) => {
    const u = new URLSearchParams();
    if (want !== "open") u.set("state", want);
    if (q) u.set("q", q);
    const s = u.toString();
    return s ? `/leases?${s}` : "/leases";
  };
  const tab = (want, label) =>
    html`<a class="button${state === want ? " primary" : ""}" href="${link(want)}"${state === want ? raw(' aria-current="page"') : raw("")}>${label}</a>`;
  const pageLink = (p) => {
    const u = new URLSearchParams();
    if (state !== "open") u.set("state", state);
    if (q) u.set("q", q);
    if (p > 1) u.set("page", String(p));
    const s = u.toString();
    return s ? `/leases?${s}` : "/leases";
  };
  const now = Date.now();
  const channel = (ch) => t(`leases.channel_${ch === "web" || ch === "kiosk" ? ch : "api"}`);
  const table = rows.length
    ? html`<table class="list leases">
<thead><tr>
  <th>${t("leases.col_item")}</th><th>${t("leases.col_borrower")}</th><th>${t("leases.col_qty")}</th>
  <th>${t("leases.col_started")}</th><th>${t("leases.col_due")}</th><th>${t("leases.col_returned")}</th><th>${t("leases.col_channel")}</th><th></th>
</tr></thead>
<tbody>${rows.map((l) => {
  const late = !l.returned_at && Date.parse(l.due_at) < now;
  return html`<tr>
  <td data-label="${t("leases.col_item")}"><a href="/r/${String(l.code).toLowerCase()}">${l.item_name || prettyCode(l.code)}</a></td>
  <td data-label="${t("leases.col_borrower")}">${l.borrower}</td>
  <td data-label="${t("leases.col_qty")}">${l.qty}</td>
  <td data-label="${t("leases.col_started")}">${fmtDate(c.lang, l.started_at)}</td>
  <td data-label="${t("leases.col_due")}"><span class="badge ${late ? "bad" : l.returned_at ? "available" : "busy"}">${late ? t("leases.overdue") : fmtDate(c.lang, l.due_at)}</span></td>
  <td data-label="${t("leases.col_returned")}">${l.returned_at ? fmtDate(c.lang, l.returned_at) : raw("")}</td>
  <td data-label="${t("leases.col_channel")}">${channel(l.channel)}</td>
  <td>${l.returned_at
    ? raw("")
    : html`<form method="post" action="/lease/${l.id}/return">${csrfField(c)}<button type="submit">${t("leases.return")}</button></form>`}</td>
</tr>`;
})}</tbody>
</table>`
    : html`<p class="hint">${t("leases.empty")}</p>`;
  const pager = c.leasePages > 1
    ? html`<div class="pager">
  ${c.leasePage > 1 ? html`<a class="button" href="${pageLink(c.leasePage - 1)}">${t("list.prev")}</a>` : raw("")}
  <span>${t("leases.pager", { page: c.leasePage, pages: c.leasePages })}</span>
  ${c.leasePage < c.leasePages ? html`<a class="button" href="${pageLink(c.leasePage + 1)}">${t("list.next")}</a>` : raw("")}
</div>`
    : raw("");
  const body = html`<h1>${t("leases.title")}${overdue ? html` <span class="badge bad">${t("leases.overdue_count", { count: overdue })}</span>` : raw("")}</h1>
<p class="hint">${t("leases.intro")}</p>
${c.leaseError ? html`<p class="error">${t(c.leaseError)}</p>` : raw("")}
${c.flash ? html`<p class="notice">${t(c.flash)}</p>` : raw("")}
<div class="actions lease-filters">
  ${tab("open", t("leases.filter_open"))}
  ${tab("overdue", t("leases.filter_overdue"))}
  ${tab("closed", t("leases.filter_closed"))}
  ${tab("all", t("leases.filter_all"))}
</div>
<form class="filters" method="get" action="/leases">
  ${state !== "open" ? html`<input type="hidden" name="state" value="${state}">` : raw("")}
  <div><label for="lease-q">${t("leases.search")}</label>
    <input id="lease-q" name="q" type="search" value="${q}"></div>
  <button class="primary" type="submit">${t("leases.search")}</button>
  ${q ? html`<a class="button" href="${link(state)}">${t("list.clean")}</a>` : raw("")}
</form>
${table}
${pager}`;
  return layout(c, { title: t("leases.title"), page: "leases", body });
}

/** The same sheet as one standalone SVG (§7.5), server-rendered from the matrices. */
export function sheetSvg(stickers, { host }) {
  // 50 x 25 mm, 4 per row x 11 rows = 44 per A4 page (200 x 275 mm inside 5 mm margins).
  const W = 50;
  const H = 25;
  const perRow = 4;
  const rows = Math.ceil(stickers.length / perRow);
  const width = perRow * W;
  const height = Math.max(1, rows) * H;
  const parts = [];
  stickers.forEach((s, i) => {
    const x = (i % perRow) * W;
    const y = Math.floor(i / perRow) * H;
    const m = qrMatrix(s.url, "M");
    // The sheet viewBox is in mm, so scaling the module grid by 24/size gives a 24 mm QR.
    const qr = matrixToSvg(m, { bodyOnly: true, quiet: 0, dark: "#000", unit: 20 / m.size });
    const lines = stickerLines(s.code);
    parts.push(
      `<g transform="translate(${x + 1.5} ${y + 1.5})">` +
        `<rect x="-0.1" y="-0.1" width="${W - 3}" height="${H - 3}" fill="none" stroke="#bbb" stroke-width="0.2"/>` +
        `<g shape-rendering="crispEdges">${qr}</g>` +
        `<text x="22" y="8.5" font-family="monospace" font-size="2.4">${esc(lines[0])}</text>` +
        `<text x="22" y="12" font-family="monospace" font-size="2.4">${esc(lines[1])}</text>` +
        `<text x="22" y="17" font-family="monospace" font-size="1.7">${esc(host)}</text>` +
        `</g>`,
    );
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}mm" height="${height}mm" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#fff"/>${parts.join("")}</svg>`;
}


// -------------------------------------------------------------- planner (§8.17)

function plannerPhotos(item) {
  if (Array.isArray(item.photos) && item.photos.length) return item.photos;
  return item.photo_url ? [item.photo_url] : [];
}

function plannerCardPhoto(c, item) {
  const photos = plannerPhotos(item);
  if (photos.length) {
    const title = photos.length > 1 ? c.t("planner.gallery_view") : "";
    return html`<img class="planner-card-photo${photos.length > 1 ? " planner-photo-gallery" : ""}" src="${photos[0]}" alt="" draggable="false" loading="lazy" title="${title}">`;
  }
  const label = c.t("list.photo_placeholder");
  return html`<span class="planner-card-photo planner-card-photo-empty" role="img" aria-label="${label}" title="${label}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-5-5L5 19"/></svg></span>`;
}

function plannerBoxMarkup(c, box) {
  const { t } = c;
  return html`<div class="planner-box" data-box data-box-id="${box.id}" data-x="${box.x}" data-y="${box.y}" data-w="${box.w}" data-h="${box.h}">
  <div class="planner-box-header" data-box-handle>
    <input class="planner-box-label" data-box-label value="${box.label}" maxlength="120" aria-label="${t("planner.box_label")}" autocomplete="off">
    <button type="button" class="planner-box-remove" data-box-remove aria-label="${t("planner.remove_box")}">×</button>
  </div>
  <span class="planner-box-handle" data-box-resize aria-hidden="true"></span>
</div>`;
}

function plannerCardMarkup(c, item) {
  const { t } = c;
  const photos = plannerPhotos(item);
  return html`<div class="planner-card" data-plan-item data-plan-item-id="${item.id}" data-item-id="${item.item_id}" data-box-id="${item.box_id ?? ""}" data-x="${item.x}" data-y="${item.y}" data-code="${item.code}" data-name="${item.name}" data-photo="${photos[0] || ""}" data-photos="${JSON.stringify(photos)}">
  ${plannerCardPhoto(c, item)}
  <div class="planner-card-info"><span class="planner-card-name">${item.name || item.code}</span><span class="planner-card-code">${item.code}</span></div>
  <button type="button" class="planner-card-remove" data-card-remove aria-label="${t("planner.remove_item")}">×</button>
</div>`;
}

function plannerPaletteMarkup(c, items, onPlanIds) {
  const { t } = c;
  if (!items.length) return html`<p class="hint" data-palette-empty>${t("planner.no_items")}</p>`;
  return items.map((item) => {
    const id = item.item_id ?? item.id;
    const added = onPlanIds.has(id);
    const photos = plannerPhotos(item);
    const thumbTitle = photos.length > 1 ? t("planner.gallery_view") : "";
    const thumb = photos.length
      ? html`<img class="planner-palette-thumb${photos.length > 1 ? " planner-photo-gallery" : ""}" src="${photos[0]}" alt="" draggable="false" loading="lazy" title="${thumbTitle}">`
      : html`<span class="planner-palette-thumb planner-palette-thumb-empty" role="img" aria-label="${t("list.photo_placeholder")}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-5-5L5 19"/></svg></span>`;
    return html`<div class="planner-palette-row" data-palette-row data-photos="${JSON.stringify(photos)}">
  ${thumb}
  <div class="planner-palette-text">
    <strong class="planner-palette-name">${item.name || item.code}</strong>
    <span class="planner-palette-code">${item.code}</span>
    ${item.category ? html`<span class="planner-palette-cat">${item.category}</span>` : raw("")}
  </div>
  <button type="button" class="planner-palette-add" data-palette-add="${id}"${added ? raw(" disabled") : raw("")}>${added ? t("planner.added") : t("planner.add")}</button>
</div>`;
  });
}

function plannerPlanListMarkup(c, plans) {
  const { t } = c;
  if (!plans.length) return html`<li class="planner-plans-empty">${t("planner.no_plans")}</li>`;
  return plans.map((p) => html`<li class="planner-plan-row">
  <div class="planner-plan-info">
    <a class="planner-plan-name" href="/planner/${p.id}">${p.name}</a>
    <span class="planner-plan-meta">${t("planner.plan_counts", { boxes: p.box_count || 0, items: p.item_count || 0 })} · ${t("planner.plan_updated", { when: p.updated_label || formatDateTime(c.lang, p.updated_at) })}</span>
  </div>
  <a class="button planner-plan-open" href="/planner/${p.id}">${t("planner.open")}</a>
</li>`);
}

/** Planner page; `plan` is null for the empty starting board. */
export function plannerPage(c, { plan = null, plans = [], palette = [] }) {
  const { t } = c;
  const boxes = plan ? plan.boxes : [];
  const items = plan ? plan.items : [];
  const onPlanIds = new Set(items.map((it) => it.item_id));
  const planName = plan ? plan.name : t("planner.untitled");
  const rootAttrs = [
    ["untitled", t("planner.untitled")],
    ["saving", t("planner.status_saving")],
    ["saved", t("planner.status_saved")],
    ["error", t("planner.status_error")],
    ["conflict", t("planner.conflict")],
    ["deleted", t("planner.deleted")],
    ["already-in-plan", t("planner.err_already_in_plan")],
    ["item-deleted", t("planner.err_item_deleted")],
    ["box-not-found", t("planner.err_box_not_found")],
    ["item-not-found", t("planner.err_item_not_found")],
    ["name-required", t("planner.err_name_required")],
    ["box-label-required", t("planner.err_box_label_required")],
    ["save-failed", t("planner.err_save_failed")],
    ["add", t("planner.add")],
    ["added", t("planner.added")],
    ["search-empty", t("planner.search_empty")],
    ["search-error", t("planner.search_error")],
    ["no-items", t("planner.no_items")],
    ["box-default", t("planner.box_default")],
    ["box-label", t("planner.box_label")],
    ["remove-box", t("planner.remove_box")],
    ["remove-item", t("planner.remove_item")],
    ["delete-confirm", t("planner.delete_confirm")],
    ["plan-counts", t("planner.plan_counts")],
    ["plan-updated", t("planner.plan_updated")],
    ["no-plans", t("planner.no_plans")],
    ["open", t("planner.open")],
    ["gallery-view", t("planner.gallery_view")],
    ["gallery-prev", t("planner.gallery_prev")],
    ["gallery-next", t("planner.gallery_next")],
    ["gallery-count", t("planner.gallery_count")],
  ].map(([k, v]) => ` data-msg-${k}="${esc(v)}"`).join("");
  const body = html`<section class="planner-app" data-planner-app data-plan-id="${plan ? plan.id : 0}" data-revision="${plan ? plan.revision : 0}"${raw(rootAttrs)}>
${csrfField(c)}
<div class="planner-head">
  <div class="planner-title-row">
    <label class="sr-only" for="plan-name">${t("planner.plan_name")}</label>
    <input id="plan-name" class="planner-name" data-plan-name value="${planName}" maxlength="120" autocomplete="off">
    <span class="planner-status" data-planner-status role="status" aria-live="polite"></span>
  </div>
  <div class="planner-toolbar" role="toolbar" aria-label="${t("planner.toolbar")}">
    <button type="button" data-planner-new>${t("planner.new")}</button>
    <button type="button" data-planner-open>${t("planner.open")}</button>
    <button type="button" data-planner-rename>${t("planner.rename")}</button>
    <button type="button" class="danger" data-planner-delete>${t("planner.delete")}</button>
    <button type="button" data-planner-add-box>${t("planner.add_box")}</button>
    <button type="button" data-planner-add-item>${t("planner.add_item")}</button>
    <button type="button" data-planner-reload>${t("planner.reload")}</button>
  </div>
</div>
<p class="hint planner-hint">${t("planner.hint")}</p>
<div class="notice planner-conflict" data-planner-conflict hidden role="alert">
  <p data-planner-conflict-text></p>
  <div class="planner-conflict-actions">
    <button type="button" data-planner-conflict-reload>${t("planner.reload")}</button>
    <a href="/planner" data-planner-back hidden>${t("planner.back_plans")}</a>
  </div>
</div>
<p class="notice planner-error" data-planner-error hidden role="alert"></p>
<div class="planner-workspace">
  <aside class="planner-palette" aria-label="${t("planner.palette")}">
    <div class="planner-palette-head">
      <h2>${t("planner.palette")}</h2>
      <p class="hint">${t("planner.palette_hint")}</p>
    </div>
    <label class="planner-search-label" for="planner-search">${t("planner.search")}</label>
    <input id="planner-search" class="planner-search" type="search" data-palette-search placeholder="${t("planner.search_placeholder")}" autocomplete="off">
    <div class="planner-palette-list" data-palette-list>${plannerPaletteMarkup(c, palette, onPlanIds)}</div>
    <p class="hint planner-palette-status" data-palette-status role="status" aria-live="polite"></p>
  </aside>
  <div class="planner-viewport" data-planner-viewport tabindex="0" aria-label="${t("planner.canvas")}">
    <div class="planner-canvas" data-planner-canvas>
      <div class="planner-board" data-planner-board>
        ${boxes.map((box) => plannerBoxMarkup(c, box))}
        ${items.map((item) => plannerCardMarkup(c, item))}
      </div>
    </div>
    <div class="planner-zoombar" role="group" aria-label="${t("planner.zoom")}">
      <button type="button" data-zoom-out aria-label="${t("planner.zoom_out")}">−</button>
      <span class="planner-zoom-level" data-zoom-level>100%</span>
      <button type="button" data-zoom-in aria-label="${t("planner.zoom_in")}">+</button>
      <button type="button" data-zoom-fit>${t("planner.zoom_fit")}</button>
      <button type="button" data-zoom-100>${t("planner.zoom_100")}</button>
    </div>
  </div>
</div>
<dialog class="planner-dialog" data-plan-dialog aria-labelledby="plan-dialog-title">
  <div class="planner-dialog-head">
    <h2 id="plan-dialog-title">${t("planner.plans_list")}</h2>
    <button type="button" class="planner-dialog-close" data-plan-dialog-close aria-label="${t("planner.close")}">×</button>
  </div>
  <ul class="planner-plan-list" data-plan-list>${plannerPlanListMarkup(c, plans)}</ul>
</dialog>
<dialog class="planner-dialog planner-gallery-dialog" data-gallery-dialog aria-labelledby="gallery-dialog-title">
  <div class="planner-dialog-head">
    <h2 id="gallery-dialog-title" data-gallery-title></h2>
    <button type="button" class="planner-dialog-close" data-gallery-close aria-label="${t("planner.close")}">×</button>
  </div>
  <div class="planner-gallery-stage">
    <button type="button" class="planner-gallery-nav" data-gallery-prev aria-label="${t("planner.gallery_prev")}">‹</button>
    <img class="planner-gallery-img" data-gallery-img alt="">
    <button type="button" class="planner-gallery-nav" data-gallery-next aria-label="${t("planner.gallery_next")}">›</button>
  </div>
  <p class="planner-gallery-count" data-gallery-count></p>
</dialog>
<noscript><p class="notice">${t("planner.requires_js")}</p></noscript>
</section>`;
  return layout(c, { title: t("planner.title"), body, page: "planner", wide: true, planner: true });
}

export function plannerMissingPage(c) {
  const { t } = c;
  return layout(c, {
    title: t("planner.not_found"),
    page: "planner",
    wide: true,
    body: html`<h1>${t("planner.not_found")}</h1>
<p>${t("planner.not_found_detail")}</p>
<p><a href="/planner">${t("planner.back_plans")}</a></p>`,
  });
}
