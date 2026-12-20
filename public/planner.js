// Planner canvas script (SPEC.md §8.17). Loaded only on /planner pages, with the
// server-rendered board as its starting state. Every edit goes through the
// revision-checked JSON endpoint; changes are queued one at a time and coalesced
// for the same target so drags never race the database. Chromium 83 baseline:
// no optional chaining, no nullish coalescing, no flex gap in styles.
(function () {
  "use strict";

  var root = document.querySelector("[data-planner-app]");
  if (!root || !window.fetch) return;

  var P = {
    W: 4000,
    H: 3000,
    CARD_W: 190,
    CARD_H: 140,
    BOX_MIN_W: 220,
    BOX_MIN_H: 190,
    BOX_HEADER_H: 36,
    BOX_PAD: 8,
    BOX_DEFAULT_W: 340,
    BOX_DEFAULT_H: 260,
  };

  var board = root.querySelector("[data-planner-board]");
  var canvas = root.querySelector("[data-planner-canvas]");
  var viewport = root.querySelector("[data-planner-viewport]");
  var nameInput = root.querySelector("[data-plan-name]");
  var statusEl = root.querySelector("[data-planner-status]");
  var errorEl = root.querySelector("[data-planner-error]");
  var conflictEl = root.querySelector("[data-planner-conflict]");
  var conflictText = root.querySelector("[data-planner-conflict-text]");
  var conflictReload = root.querySelector("[data-planner-conflict-reload]");
  var backLink = root.querySelector("[data-planner-back]");
  var palette = root.querySelector(".planner-palette");
  var paletteList = root.querySelector("[data-palette-list]");
  var paletteSearch = root.querySelector("[data-palette-search]");
  var paletteStatus = root.querySelector("[data-palette-status]");
  var zoomLevel = root.querySelector("[data-zoom-level]");
  var dialog = root.querySelector("[data-plan-dialog]");
  var planListEl = root.querySelector("[data-plan-list]");
  var galleryDialog = root.querySelector("[data-gallery-dialog]");
  var galleryImg = root.querySelector("[data-gallery-img]");
  var galleryTitle = root.querySelector("[data-gallery-title]");
  var galleryCount = root.querySelector("[data-gallery-count]");
  var galleryPrev = root.querySelector("[data-gallery-prev]");
  var galleryNext = root.querySelector("[data-gallery-next]");
  var galleryClose = root.querySelector("[data-gallery-close]");
  var csrfInput = root.querySelector('input[name="_csrf"]');
  var csrf = csrfInput ? csrfInput.value : "";

  var state = {
    id: Number(root.getAttribute("data-plan-id")) || 0,
    name: nameInput ? nameInput.value : "",
    revision: Number(root.getAttribute("data-revision")) || 0,
    boxes: [],
    items: [],
  };

  var placeholderLabel = "";
  var ph = root.querySelector(".planner-card-photo-empty, .planner-palette-thumb-empty");
  if (ph) placeholderLabel = ph.getAttribute("aria-label") || "";

  function msg(key) {
    return root.getAttribute("data-msg-" + key) || key;
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function findBox(id) {
    for (var i = 0; i < state.boxes.length; i++) {
      if (state.boxes[i].id === id) return state.boxes[i];
    }
    return null;
  }

  function findItem(id) {
    for (var i = 0; i < state.items.length; i++) {
      if (state.items[i].id === id) return state.items[i];
    }
    return null;
  }

  // ---------------------------------------------------------- photos / state

  function cleanPhotos(list) {
    var out = [];
    if (!list || !list.length) return out;
    for (var i = 0; i < list.length; i++) {
      if (typeof list[i] === "string" && list[i]) out.push(list[i]);
    }
    return out;
  }

  function normalizePhotos(obj) {
    var out = cleanPhotos(obj && obj.photos);
    if (!out.length && obj && obj.photo_url) out.push(obj.photo_url);
    return out;
  }

  function parsePhotosAttr(el) {
    if (!el) return [];
    var out = [];
    var raw = el.getAttribute("data-photos");
    if (raw) {
      try {
        out = cleanPhotos(JSON.parse(raw));
      } catch (err) {
        out = [];
      }
    }
    if (!out.length) {
      var one = el.getAttribute("data-photo") || "";
      if (one) out.push(one);
    }
    return out;
  }

  // ------------------------------------------------------------- initial DOM

  function parseInitialState() {
    var boxEls = board.querySelectorAll("[data-box]");
    for (var i = 0; i < boxEls.length; i++) {
      var b = boxEls[i];
      var label = b.querySelector("[data-box-label]");
      state.boxes.push({
        id: Number(b.getAttribute("data-box-id")),
        label: label ? label.value : "",
        x: Number(b.getAttribute("data-x")) || 0,
        y: Number(b.getAttribute("data-y")) || 0,
        w: Number(b.getAttribute("data-w")) || P.BOX_DEFAULT_W,
        h: Number(b.getAttribute("data-h")) || P.BOX_DEFAULT_H,
      });
    }
    var cardEls = board.querySelectorAll("[data-plan-item]");
    for (var j = 0; j < cardEls.length; j++) {
      var c = cardEls[j];
      var img = c.querySelector(".planner-card-photo");
      var photo = img && img.tagName === "IMG" ? img.getAttribute("src") || "" : "";
      var photos = parsePhotosAttr(c);
      if (!photos.length && photo) photos = [photo];
      var nameEl = c.querySelector(".planner-card-name");
      var codeEl = c.querySelector(".planner-card-code");
      var boxAttr = c.getAttribute("data-box-id");
      state.items.push({
        id: Number(c.getAttribute("data-plan-item-id")),
        item_id: Number(c.getAttribute("data-item-id")),
        box_id: boxAttr ? Number(boxAttr) : null,
        x: Number(c.getAttribute("data-x")) || 0,
        y: Number(c.getAttribute("data-y")) || 0,
        code: c.getAttribute("data-code") || (codeEl ? codeEl.textContent : ""),
        name: c.getAttribute("data-name") || (nameEl ? nameEl.textContent : ""),
        photo_url: photos[0] || "",
        photos: photos,
      });
    }
  }

  function parsePaletteRow(row) {
    var btn = row.querySelector("[data-palette-add]");
    if (!btn) return null;
    var img = row.querySelector("img.planner-palette-thumb");
    var photos = parsePhotosAttr(row);
    if (!photos.length && img) {
      var src = img.getAttribute("src") || "";
      if (src) photos = [src];
    }
    var nameEl = row.querySelector(".planner-palette-name");
    var codeEl = row.querySelector(".planner-palette-code");
    var catEl = row.querySelector(".planner-palette-cat");
    return {
      id: Number(btn.getAttribute("data-palette-add")),
      name: nameEl ? nameEl.textContent : "",
      code: codeEl ? codeEl.textContent : "",
      category: catEl ? catEl.textContent : "",
      photo_url: photos[0] || "",
      photos: photos,
    };
  }

  function parseInitialPalette() {
    var out = [];
    var rows = paletteList.querySelectorAll("[data-palette-row]");
    for (var i = 0; i < rows.length; i++) {
      var item = parsePaletteRow(rows[i]);
      if (item) out.push(item);
    }
    return out;
  }

  function normalizePaletteItem(item) {
    var photos = normalizePhotos(item);
    return {
      id: Number(item.id || item.item_id),
      name: item.name || "",
      code: item.code || "",
      category: item.category || "",
      photo_url: photos[0] || "",
      photos: photos,
    };
  }

  function normalizePlan(plan) {
    var boxes = [];
    var items = [];
    var rawBoxes = plan.boxes || [];
    var rawItems = plan.items || [];
    var i;
    for (i = 0; i < rawBoxes.length; i++) {
      var b = rawBoxes[i];
      boxes.push({
        id: Number(b.id),
        label: b.label || "",
        x: Number(b.x) || 0,
        y: Number(b.y) || 0,
        w: Number(b.w) || P.BOX_DEFAULT_W,
        h: Number(b.h) || P.BOX_DEFAULT_H,
      });
    }
    for (i = 0; i < rawItems.length; i++) {
      var it = rawItems[i];
      var photos = normalizePhotos(it);
      items.push({
        id: Number(it.id),
        item_id: Number(it.item_id),
        box_id: it.box_id == null ? null : Number(it.box_id),
        x: Number(it.x) || 0,
        y: Number(it.y) || 0,
        code: it.code || "",
        name: it.name || "",
        photo_url: photos[0] || "",
        photos: photos,
      });
    }
    return {
      id: Number(plan.id),
      name: plan.name || "",
      revision: Number(plan.revision) || 0,
      boxes: boxes,
      items: items,
    };
  }

  var paletteItems = parseInitialPalette();
  parseInitialState();

  // ------------------------------------------------------------- status / ui

  function setStatus(key) {
    if (statusEl) statusEl.textContent = msg(key);
  }

  function clearError() {
    if (errorEl) errorEl.hidden = true;
  }

  function showError(key) {
    if (errorEl) {
      errorEl.textContent = msg(key);
      errorEl.hidden = false;
    }
    setStatus("error");
  }

  function errorKey(err) {
    if (err === "already_in_plan") return "already-in-plan";
    if (err === "item_deleted") return "item-deleted";
    if (err === "box_not_found") return "box-not-found";
    if (err === "item_not_found") return "item-not-found";
    if (err === "name_required") return "name-required";
    if (err === "box_label_required") return "box-label-required";
    return "save-failed";
  }

  function setConflict(kind) {
    stopped = true;
    queue.length = 0;
    busy = false;
    setStatus("error");
    if (conflictEl) conflictEl.hidden = false;
    if (conflictText) conflictText.textContent = msg(kind === "deleted" ? "deleted" : "conflict");
    if (conflictReload) conflictReload.hidden = kind === "deleted";
    if (backLink) backLink.hidden = kind !== "deleted";
  }

  function postForm(url, fields) {
    var params = new URLSearchParams();
    for (var k in fields) {
      if (Object.prototype.hasOwnProperty.call(fields, k)) params.set(k, fields[k]);
    }
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body: params.toString(),
    });
  }

  function readJson(res) {
    return res.json().catch(function () {
      return {};
    }).then(function (data) {
      return { res: res, data: data || {} };
    });
  }

  // -------------------------------------------------------------- rendering

  function makeIcon() {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", "3");
    rect.setAttribute("y", "5");
    rect.setAttribute("width", "18");
    rect.setAttribute("height", "14");
    rect.setAttribute("rx", "2");
    var circle = document.createElementNS(ns, "circle");
    circle.setAttribute("cx", "8.5");
    circle.setAttribute("cy", "10");
    circle.setAttribute("r", "1.5");
    var path = document.createElementNS(ns, "path");
    path.setAttribute("d", "m21 15-5-5L5 19");
    svg.appendChild(rect);
    svg.appendChild(circle);
    svg.appendChild(path);
    return svg;
  }

  function photoPlaceholder(kind) {
    var span = document.createElement("span");
    span.className = (kind === "palette" ? "planner-palette-thumb planner-palette-thumb-empty" : "planner-card-photo planner-card-photo-empty");
    span.setAttribute("role", "img");
    span.setAttribute("aria-label", placeholderLabel);
    if (placeholderLabel) span.setAttribute("title", placeholderLabel);
    span.appendChild(makeIcon());
    return span;
  }

  function buildBox(b) {
    var el = document.createElement("div");
    el.className = "planner-box";
    el.setAttribute("data-box", "");
    el.setAttribute("data-box-id", String(b.id));
    el.setAttribute("data-x", String(b.x));
    el.setAttribute("data-y", String(b.y));
    el.setAttribute("data-w", String(b.w));
    el.setAttribute("data-h", String(b.h));
    el.style.left = b.x + "px";
    el.style.top = b.y + "px";
    el.style.width = b.w + "px";
    el.style.height = b.h + "px";

    var header = document.createElement("div");
    header.className = "planner-box-header";
    header.setAttribute("data-box-handle", "");

    var input = document.createElement("input");
    input.className = "planner-box-label";
    input.setAttribute("data-box-label", "");
    input.setAttribute("aria-label", msg("box-label"));
    input.setAttribute("autocomplete", "off");
    input.maxLength = 120;
    input.value = b.label;
    header.appendChild(input);

    var remove = document.createElement("button");
    remove.type = "button";
    remove.className = "planner-box-remove";
    remove.setAttribute("data-box-remove", "");
    remove.setAttribute("aria-label", msg("remove-box"));
    remove.textContent = "×";
    header.appendChild(remove);

    var handle = document.createElement("span");
    handle.className = "planner-box-handle";
    handle.setAttribute("data-box-resize", "");
    handle.setAttribute("aria-hidden", "true");

    el.appendChild(header);
    el.appendChild(handle);
    return el;
  }

  function buildCard(it) {
    var photos = normalizePhotos(it);
    var el = document.createElement("div");
    el.className = "planner-card";
    el.setAttribute("data-plan-item", "");
    el.setAttribute("data-plan-item-id", String(it.id));
    el.setAttribute("data-item-id", String(it.item_id));
    el.setAttribute("data-box-id", it.box_id == null ? "" : String(it.box_id));
    el.setAttribute("data-x", String(it.x));
    el.setAttribute("data-y", String(it.y));
    el.setAttribute("data-code", it.code);
    el.setAttribute("data-name", it.name);
    el.setAttribute("data-photo", photos[0] || "");
    el.setAttribute("data-photos", JSON.stringify(photos));
    el.style.left = it.x + "px";
    el.style.top = it.y + "px";

    if (photos.length) {
      var img = document.createElement("img");
      img.className = "planner-card-photo" + (photos.length > 1 ? " planner-photo-gallery" : "");
      img.src = photos[0];
      img.alt = "";
      img.draggable = false;
      img.loading = "lazy";
      if (photos.length > 1) img.title = msg("gallery-view");
      el.appendChild(img);
    } else {
      el.appendChild(photoPlaceholder("card"));
    }

    var info = document.createElement("div");
    info.className = "planner-card-info";
    var name = document.createElement("span");
    name.className = "planner-card-name";
    name.textContent = it.name || it.code;
    var code = document.createElement("span");
    code.className = "planner-card-code";
    code.textContent = it.code;
    info.appendChild(name);
    info.appendChild(code);
    el.appendChild(info);

    var remove = document.createElement("button");
    remove.type = "button";
    remove.className = "planner-card-remove";
    remove.setAttribute("data-card-remove", "");
    remove.setAttribute("aria-label", msg("remove-item"));
    remove.textContent = "×";
    el.appendChild(remove);
    return el;
  }

  function renderBoard() {
    board.textContent = "";
    var i;
    for (i = 0; i < state.boxes.length; i++) board.appendChild(buildBox(state.boxes[i]));
    for (i = 0; i < state.items.length; i++) board.appendChild(buildCard(state.items[i]));
  }

  function renderPalette(emptyKey) {
    paletteList.textContent = "";
    if (!paletteItems.length) {
      var p = document.createElement("p");
      p.className = "hint";
      p.setAttribute("data-palette-empty", "");
      p.textContent = msg(emptyKey || "no-items");
      paletteList.appendChild(p);
      return;
    }
    var inPlan = {};
    for (var i = 0; i < state.items.length; i++) inPlan[state.items[i].item_id] = true;
    for (var j = 0; j < paletteItems.length; j++) {
      var item = paletteItems[j];
      var photos = normalizePhotos(item);
      var row = document.createElement("div");
      row.className = "planner-palette-row";
      row.setAttribute("data-palette-row", "");
      row.setAttribute("data-photos", JSON.stringify(photos));

      if (photos.length) {
        var img = document.createElement("img");
        img.className = "planner-palette-thumb" + (photos.length > 1 ? " planner-photo-gallery" : "");
        img.src = photos[0];
        img.alt = "";
        img.draggable = false;
        img.loading = "lazy";
        if (photos.length > 1) img.title = msg("gallery-view");
        row.appendChild(img);
      } else {
        row.appendChild(photoPlaceholder("palette"));
      }

      var text = document.createElement("div");
      text.className = "planner-palette-text";
      var name = document.createElement("strong");
      name.className = "planner-palette-name";
      name.textContent = item.name || item.code;
      var code = document.createElement("span");
      code.className = "planner-palette-code";
      code.textContent = item.code;
      text.appendChild(name);
      text.appendChild(code);
      if (item.category) {
        var cat = document.createElement("span");
        cat.className = "planner-palette-cat";
        cat.textContent = item.category;
        text.appendChild(cat);
      }
      row.appendChild(text);

      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "planner-palette-add";
      btn.setAttribute("data-palette-add", String(item.id));
      btn.disabled = Boolean(inPlan[item.id]);
      btn.textContent = inPlan[item.id] ? msg("added") : msg("add");
      row.appendChild(btn);
      paletteList.appendChild(row);
    }
  }

  // ---------------------------------------------------------- plan mutations

  var queue = [];
  var busy = false;
  var creating = null;
  var stopped = false;
  var renderDeferred = false;

  function isEditing() {
    var a = document.activeElement;
    if (!a) return false;
    if (a === nameInput) return true;
    return Boolean(a.hasAttribute && a.hasAttribute("data-box-label"));
  }

  function deferOrRender() {
    if (drag || isEditing()) {
      renderDeferred = true;
    } else {
      renderDeferred = false;
      renderBoard();
    }
  }

  function flushDeferred() {
    if (renderDeferred && !drag && !isEditing()) {
      renderDeferred = false;
      renderBoard();
    }
  }

  function applyPlan(plan) {
    state = normalizePlan(plan);
    root.setAttribute("data-plan-id", String(state.id));
    root.setAttribute("data-revision", String(state.revision));
    if (nameInput && document.activeElement !== nameInput) nameInput.value = state.name;
    if (drag && drag.kind === "palette") renderDeferred = true;
    else renderPalette();
    deferOrRender();
  }

  function ensurePlan(nameOverride) {
    if (state.id) return Promise.resolve(state.id);
    if (creating) return creating;
    setStatus("saving");
    clearError();
    var name = nameOverride || (nameInput && nameInput.value ? nameInput.value.trim() : "") || msg("untitled");
    creating = postForm("/planner/new", { _csrf: csrf, name: name })
      .then(readJson)
      .then(function (result) {
        creating = null;
        if (!result.res.ok || !result.data || !result.data.plan) {
          showError("save-failed");
          return Promise.reject(new Error("save-failed"));
        }
        stopped = false;
        renderDeferred = false;
        applyPlan(result.data.plan);
        if (window.history && window.history.replaceState) {
          window.history.replaceState(null, "", "/planner/" + state.id);
        }
        return state.id;
      })
      .catch(function () {
        creating = null;
        showError("save-failed");
        throw new Error("save-failed");
      });
    return creating;
  }

  function enqueue(job) {
    if (stopped) {
      if (job.onError) job.onError("stopped");
      return;
    }
    if (job.key) {
      for (var i = 0; i < queue.length; i++) {
        if (queue[i].key === job.key) {
          queue[i] = job;
          setStatus("saving");
          pump();
          return;
        }
      }
    }
    queue.push(job);
    setStatus("saving");
    pump();
  }

  function pump() {
    if (busy || stopped || !queue.length) return;
    var job = queue.shift();
    busy = true;
    clearError();
    setStatus("saving");
    var payload = {
      plan_id: state.id,
      revision: state.revision,
      action: job.action,
      input: job.input,
    };
    postForm("/planner/api/mutate", { _csrf: csrf, payload: JSON.stringify(payload) })
      .then(readJson)
      .then(function (result) {
        busy = false;
        var res = result.res;
        var data = result.data || {};
        if (res.ok && data.ok) {
          if (data.deleted) {
            stopped = true;
            queue.length = 0;
            setStatus("saved");
            if (job.onSuccess) job.onSuccess(data);
            window.location.href = "/planner";
            return;
          }
          applyPlan(data.plan);
          if (job.onSuccess) job.onSuccess(data);
          if (!queue.length && !busy && !stopped) setStatus("saved");
          pump();
          return;
        }
        var err = data.error || "";
        if (err === "stale_revision") {
          setConflict("conflict");
        } else if (err === "plan_deleted") {
          setConflict("deleted");
        } else {
          showError(errorKey(err));
        }
        if (job.onError) job.onError(err);
        if (!stopped) pump();
      })
      .catch(function () {
        busy = false;
        showError("save-failed");
        if (job.onError) job.onError("save-failed");
        pump();
      });
  }

  function mutate(action, input, key, opts) {
    opts = opts || {};
    if (stopped) {
      if (opts.onError) opts.onError("stopped");
      return;
    }
    ensurePlan().then(function () {
      enqueue({
        action: action,
        input: input,
        key: key || "",
        onSuccess: opts.onSuccess,
        onError: opts.onError,
      });
    }).catch(function () {
      if (opts.onError) opts.onError("save-failed");
    });
  }

  // ------------------------------------------------------------------ drag

  var drag = null;
  var dragGhost = null;
  var suppressClick = false;
  var zoom = 1;

  function findCardEl(id) {
    return board.querySelector('[data-plan-item-id="' + id + '"]');
  }

  function findBoxEl(id) {
    return board.querySelector('[data-box-id="' + id + '"]');
  }

  function clearDropHighlight() {
    var els = board.querySelectorAll(".drop-target");
    for (var i = 0; i < els.length; i++) els[i].classList.remove("drop-target");
    if (palette) palette.classList.remove("drop-target");
  }

  function boxAtPoint(cx, cy) {
    var found = null;
    for (var i = 0; i < state.boxes.length; i++) {
      var b = state.boxes[i];
      if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) found = b;
    }
    return found;
  }

  function highlightDrop(x, y) {
    var target = boxAtPoint(x, y);
    var els = board.querySelectorAll(".drop-target");
    for (var i = 0; i < els.length; i++) els[i].classList.remove("drop-target");
    if (target) {
      var el = findBoxEl(target.id);
      if (el) el.classList.add("drop-target");
    }
  }

  function insideRect(rect, x, y) {
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function isOverPalette(x, y) {
    if (!palette) return false;
    return insideRect(palette.getBoundingClientRect(), x, y);
  }

  function isOverViewport(x, y) {
    return insideRect(viewport.getBoundingClientRect(), x, y);
  }

  function boardPointAt(x, y) {
    var rect = canvas.getBoundingClientRect();
    return {
      x: (x - rect.left) / zoom,
      y: (y - rect.top) / zoom,
    };
  }

  function showDragGhost(photos, name, code, x, y) {
    if (!dragGhost) {
      dragGhost = document.createElement("div");
      dragGhost.className = "planner-drag-ghost";
      dragGhost.setAttribute("aria-hidden", "true");
      var list = cleanPhotos(photos);
      if (list.length) {
        var img = document.createElement("img");
        img.className = "planner-drag-ghost-thumb";
        img.src = list[0];
        img.alt = "";
        img.draggable = false;
        dragGhost.appendChild(img);
      }
      var label = document.createElement("span");
      label.className = "planner-drag-ghost-name";
      label.textContent = name || code || "";
      dragGhost.appendChild(label);
      document.body.appendChild(dragGhost);
    }
    dragGhost.style.left = x + "px";
    dragGhost.style.top = y + "px";
  }

  function removeDragGhost() {
    if (dragGhost && dragGhost.parentNode) dragGhost.parentNode.removeChild(dragGhost);
    dragGhost = null;
  }

  function markDragStarted(e) {
    if (!drag) return;
    if (!drag.moved) {
      drag.moved = true;
      if (e.preventDefault) e.preventDefault();
      root.classList.add("planner-drag-active");
      if (drag.captureEl && drag.pointerId !== undefined) {
        try {
          drag.captureEl.setPointerCapture(drag.pointerId);
        } catch (err) {
          // Old browsers without pointer capture still receive window events.
        }
      }
    }
  }

  function suppressNextClick() {
    suppressClick = true;
    window.setTimeout(function () {
      suppressClick = false;
    }, 0);
  }

  function bindDrag(e) {
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  }

  function onPointerDown(e) {
    if (stopped || (e.button !== undefined && e.button !== 0)) return;
    var target = e.target;
    if (!target || !target.closest) return;
    if (target.closest("button, input, textarea, select")) return;

    var cardEl = target.closest("[data-plan-item]");
    if (cardEl) {
      var itemId = Number(cardEl.getAttribute("data-plan-item-id"));
      var item = findItem(itemId);
      if (!item) return;
      drag = {
        kind: "card",
        id: itemId,
        el: cardEl,
        startX: e.clientX,
        startY: e.clientY,
        origX: item.x,
        origY: item.y,
        x: item.x,
        y: item.y,
        moved: false,
        overPalette: false,
        pointerId: e.pointerId,
        captureEl: board,
      };
      cardEl.classList.add("dragging");
      bindDrag(e);
      return;
    }

    var resizeEl = target.closest("[data-box-resize]");
    if (resizeEl) {
      var boxElR = resizeEl.closest("[data-box]");
      if (!boxElR) return;
      var boxR = findBox(Number(boxElR.getAttribute("data-box-id")));
      if (!boxR) return;
      drag = {
        kind: "resize",
        id: boxR.id,
        el: boxElR,
        startX: e.clientX,
        startY: e.clientY,
        origW: boxR.w,
        origH: boxR.h,
        w: boxR.w,
        h: boxR.h,
        moved: false,
        pointerId: e.pointerId,
        captureEl: board,
      };
      boxElR.classList.add("dragging");
      bindDrag(e);
      return;
    }

    var headerEl = target.closest("[data-box-handle]");
    if (headerEl) {
      var boxElM = headerEl.closest("[data-box]");
      if (!boxElM) return;
      var boxM = findBox(Number(boxElM.getAttribute("data-box-id")));
      if (!boxM) return;
      drag = {
        kind: "movebox",
        id: boxM.id,
        el: boxElM,
        startX: e.clientX,
        startY: e.clientY,
        origX: boxM.x,
        origY: boxM.y,
        lastX: boxM.x,
        lastY: boxM.y,
        x: boxM.x,
        y: boxM.y,
        moved: false,
        pointerId: e.pointerId,
        captureEl: board,
      };
      boxElM.classList.add("dragging");
      bindDrag(e);
    }
  }

  function onPointerMove(e) {
    if (!drag) return;
    if (drag.kind === "palette") {
      onPaletteDragMove(e);
      return;
    }
    var dx = (e.clientX - drag.startX) / zoom;
    var dy = (e.clientY - drag.startY) / zoom;
    if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    markDragStarted(e);
    if (e.preventDefault) e.preventDefault();

    if (drag.kind === "card") {
      if (isOverPalette(e.clientX, e.clientY)) {
        drag.overPalette = true;
        drag.el.classList.add("drag-away");
        clearDropHighlight();
        if (palette) palette.classList.add("drop-target");
        var awayItem = findItem(drag.id);
        if (awayItem) {
          showDragGhost(awayItem.photos, awayItem.name, awayItem.code, e.clientX, e.clientY);
        }
        return;
      }
      drag.overPalette = false;
      drag.el.classList.remove("drag-away");
      removeDragGhost();
      if (palette) palette.classList.remove("drop-target");
      var x = clamp(Math.round(drag.origX + dx), 0, P.W - P.CARD_W);
      var y = clamp(Math.round(drag.origY + dy), 0, P.H - P.CARD_H);
      drag.x = x;
      drag.y = y;
      var item = findItem(drag.id);
      if (item) {
        item.x = x;
        item.y = y;
      }
      drag.el.style.left = x + "px";
      drag.el.style.top = y + "px";
      highlightDrop(x + P.CARD_W / 2, y + P.CARD_H / 2);
      return;
    }

    if (drag.kind === "movebox") {
      var box = findBox(drag.id);
      var bw = box ? box.w : P.BOX_DEFAULT_W;
      var bh = box ? box.h : P.BOX_DEFAULT_H;
      var nx = clamp(Math.round(drag.origX + dx), 0, P.W - bw);
      var ny = clamp(Math.round(drag.origY + dy), 0, P.H - bh);
      var ddx = nx - drag.lastX;
      var ddy = ny - drag.lastY;
      drag.lastX = nx;
      drag.lastY = ny;
      drag.x = nx;
      drag.y = ny;
      if (box) {
        box.x = nx;
        box.y = ny;
      }
      drag.el.style.left = nx + "px";
      drag.el.style.top = ny + "px";
      if (ddx || ddy) {
        for (var i = 0; i < state.items.length; i++) {
          var child = state.items[i];
          if (child.box_id === drag.id) {
            child.x += ddx;
            child.y += ddy;
            var childEl = findCardEl(child.id);
            if (childEl) {
              childEl.style.left = child.x + "px";
              childEl.style.top = child.y + "px";
            }
          }
        }
      }
      return;
    }

    if (drag.kind === "resize") {
      var rbox = findBox(drag.id);
      var minW = P.BOX_MIN_W;
      var minH = P.BOX_MIN_H;
      if (rbox) {
        for (var k = 0; k < state.items.length; k++) {
          var ci = state.items[k];
          if (ci.box_id === rbox.id) {
            minW = Math.max(minW, ci.x + P.CARD_W + P.BOX_PAD - rbox.x);
            minH = Math.max(minH, ci.y + P.CARD_H + P.BOX_PAD - rbox.y);
          }
        }
      }
      var bx = rbox ? rbox.x : 0;
      var by = rbox ? rbox.y : 0;
      var maxW = P.W - bx;
      var maxH = P.H - by;
      var nw = clamp(Math.round(drag.origW + dx), Math.min(minW, maxW), maxW);
      var nh = clamp(Math.round(drag.origH + dy), Math.min(minH, maxH), maxH);
      drag.w = nw;
      drag.h = nh;
      if (rbox) {
        rbox.w = nw;
        rbox.h = nh;
      }
      drag.el.style.width = nw + "px";
      drag.el.style.height = nh + "px";
    }
  }

  function onPaletteDragMove(e) {
    if (!drag) return;
    var dx = e.clientX - drag.startX;
    var dy = e.clientY - drag.startY;
    if (!drag.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
    markDragStarted(e);
    if (e.preventDefault) e.preventDefault();
    if (drag.row) drag.row.classList.add("row-dragging");
    showDragGhost(drag.photos, drag.name, drag.code, e.clientX, e.clientY);
    if (isOverViewport(e.clientX, e.clientY)) {
      var p = boardPointAt(e.clientX, e.clientY);
      var px = clamp(p.x, 0, P.W);
      var py = clamp(p.y, 0, P.H);
      drag.overBoard = true;
      highlightDrop(px, py);
    } else {
      drag.overBoard = false;
      clearDropHighlight();
    }
  }

  function finishPaletteDrag(d, e, cancelled) {
    if (d.row) d.row.classList.remove("row-dragging");
    removeDragGhost();
    clearDropHighlight();
    if (d.moved) suppressNextClick();
    if (d.moved && !cancelled && !stopped && isOverViewport(e.clientX, e.clientY)) {
      var p = boardPointAt(e.clientX, e.clientY);
      var px = clamp(p.x, 0, P.W);
      var py = clamp(p.y, 0, P.H);
      var x = clamp(Math.round(px - P.CARD_W / 2), 0, P.W - P.CARD_W);
      var y = clamp(Math.round(py - P.CARD_H / 2), 0, P.H - P.CARD_H);
      var box = boxAtPoint(px, py);
      var boxId = box ? box.id : null;
      mutate(
        "add_item",
        { item_id: d.id, box_id: boxId, x: x, y: y },
        "add_item:" + d.id,
        {
          onError: function () {
            renderPalette();
          },
        },
      );
    }
    if (renderDeferred) {
      renderDeferred = false;
      renderPalette();
      renderBoard();
    } else if (!d.moved) {
      flushDeferred();
    }
  }

  function onPointerUp(e) {
    if (!drag) return;
    var d = drag;
    drag = null;
    var cancelled = e.type === "pointercancel";
    if (d.captureEl && d.pointerId !== undefined) {
      try {
        d.captureEl.releasePointerCapture(d.pointerId);
      } catch (err) {
        // Already released.
      }
    }
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    root.classList.remove("planner-drag-active");
    if (d.el) d.el.classList.remove("dragging");

    if (d.kind === "palette") {
      finishPaletteDrag(d, e, cancelled);
      return;
    }

    clearDropHighlight();
    removeDragGhost();
    if (d.el) d.el.classList.remove("drag-away");
    if (d.moved) suppressNextClick();

    if (d.kind === "card") {
      if (cancelled) {
        flushDeferred();
        return;
      }
      if (d.moved && !stopped && isOverPalette(e.clientX, e.clientY)) {
        mutate("remove_item", { plan_item_id: d.id }, "remove_item:" + d.id, {
          onError: function () {
            renderBoard();
          },
        });
        return;
      }
      if (d.moved && !stopped) {
        var x = clamp(Math.round(d.origX + (e.clientX - d.startX) / zoom), 0, P.W - P.CARD_W);
        var y = clamp(Math.round(d.origY + (e.clientY - d.startY) / zoom), 0, P.H - P.CARD_H);
        d.x = x;
        d.y = y;
        var box = boxAtPoint(x + P.CARD_W / 2, y + P.CARD_H / 2);
        var boxId = box ? box.id : null;
        var item = findItem(d.id);
        if (item) {
          item.box_id = boxId;
          item.x = x;
          item.y = y;
        }
        var cardEl = findCardEl(d.id);
        if (cardEl) {
          cardEl.style.left = x + "px";
          cardEl.style.top = y + "px";
          cardEl.setAttribute("data-x", String(x));
          cardEl.setAttribute("data-y", String(y));
        }
        mutate(
          "move_item",
          { plan_item_id: d.id, box_id: boxId, x: x, y: y },
          "move_item:" + d.id,
        );
      } else {
        flushDeferred();
      }
    } else if (d.kind === "movebox") {
      if (d.moved && !cancelled && !stopped) {
        mutate("move_box", { box_id: d.id, x: d.x, y: d.y }, "move_box:" + d.id);
      } else {
        flushDeferred();
      }
    } else if (d.kind === "resize") {
      if (d.moved && !cancelled && !stopped) {
        mutate("resize_box", { box_id: d.id, w: d.w, h: d.h }, "resize_box:" + d.id);
      } else {
        flushDeferred();
      }
    }
  }

  // ------------------------------------------------------------ board events

  board.addEventListener("pointerdown", onPointerDown);

  board.addEventListener("click", function (e) {
    if (stopped) return;
    if (suppressClick) return;
    var target = e.target;
    if (!target || !target.closest) return;

    var photo = target.closest("img.planner-card-photo");
    if (photo) {
      var photoCard = photo.closest("[data-plan-item]");
      if (photoCard) {
        var photos = parsePhotosAttr(photoCard);
        if (photos.length > 1) {
          openGallery(photos, photoCard.getAttribute("data-name") || photoCard.getAttribute("data-code") || "", 0);
        }
      }
      return;
    }

    var cardRemove = target.closest("[data-card-remove]");
    if (cardRemove) {
      var cardEl = cardRemove.closest("[data-plan-item]");
      if (!cardEl) return;
      var itemId = Number(cardEl.getAttribute("data-plan-item-id"));
      mutate("remove_item", { plan_item_id: itemId }, "remove_item:" + itemId);
      return;
    }

    var boxRemove = target.closest("[data-box-remove]");
    if (boxRemove) {
      var boxEl = boxRemove.closest("[data-box]");
      if (!boxEl) return;
      var boxId = Number(boxEl.getAttribute("data-box-id"));
      mutate("delete_box", { box_id: boxId }, "delete_box:" + boxId);
    }
  });

  board.addEventListener("change", function (e) {
    if (stopped) return;
    var target = e.target;
    if (!target || !target.closest) return;
    var input = target.closest("[data-box-label]");
    if (!input) return;
    var boxEl = input.closest("[data-box]");
    if (!boxEl) return;
    var boxId = Number(boxEl.getAttribute("data-box-id"));
    var box = findBox(boxId);
    if (!box) return;
    var label = (input.value || "").trim();
    if (!label) {
      showError("box-label-required");
      input.value = box.label;
      return;
    }
    if (label === box.label) {
      input.value = label;
      return;
    }
    box.label = label;
    input.value = label;
    mutate("rename_box", { box_id: boxId, label: label }, "rename_box:" + boxId, {
      onError: function () {
        deferOrRender();
      },
    });
  });

  board.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" || !e.target || !e.target.matches) return;
    if (e.target.matches("[data-box-label]")) {
      e.preventDefault();
      e.target.blur();
    }
  });

  root.addEventListener("focusout", function () {
    window.setTimeout(flushDeferred, 0);
  });

  // ---------------------------------------------------------- palette / search

  var searchTimer = null;
  var searchSeq = 0;

  function visibleCenter() {
    var cw = viewport.clientWidth || 800;
    var ch = viewport.clientHeight || 500;
    return {
      x: (viewport.scrollLeft + cw / 2) / zoom,
      y: (viewport.scrollTop + ch / 2) / zoom,
    };
  }

  function addItemFromPalette(id, btn) {
    if (stopped) return;
    if (btn) btn.disabled = true;
    var c = visibleCenter();
    var x = clamp(Math.round(c.x - P.CARD_W / 2), 0, P.W - P.CARD_W);
    var y = clamp(Math.round(c.y - P.CARD_H / 2), 0, P.H - P.CARD_H);
    var offset = (state.items.length % 5) * 18;
    x = clamp(x + offset, 0, P.W - P.CARD_W);
    y = clamp(y + offset, 0, P.H - P.CARD_H);
    mutate("add_item", { item_id: id, x: x, y: y }, "add_item:" + id, {
      onError: function () {
        renderPalette();
      },
    });
  }

  function onPalettePointerDown(e) {
    if (stopped || drag || (e.button !== undefined && e.button !== 0)) return;
    var target = e.target;
    if (!target || !target.closest) return;
    if (target.closest("button, input, textarea, select, a")) return;
    var row = target.closest("[data-palette-row]");
    if (!row) return;
    var btn = row.querySelector("[data-palette-add]");
    if (!btn || btn.disabled) return;
    var thumb = target.closest(".planner-palette-thumb");
    if ((e.pointerType === "touch" || e.pointerType === "pen") && !thumb) return;
    var id = Number(btn.getAttribute("data-palette-add"));
    var item = null;
    for (var i = 0; i < paletteItems.length; i++) {
      if (paletteItems[i].id === id) {
        item = paletteItems[i];
        break;
      }
    }
    if (!item) item = parsePaletteRow(row);
    if (!item) return;
    drag = {
      kind: "palette",
      id: id,
      row: row,
      photos: normalizePhotos(item),
      name: item.name,
      code: item.code,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      overBoard: false,
      pointerId: e.pointerId,
      captureEl: row,
    };
    bindDrag(e);
  }

  paletteList.addEventListener("pointerdown", onPalettePointerDown);

  paletteList.addEventListener("click", function (e) {
    if (stopped) return;
    if (suppressClick) return;
    var target = e.target;
    if (!target || !target.closest) return;
    var thumb = target.closest("img.planner-palette-thumb");
    if (thumb) {
      var thumbRow = thumb.closest("[data-palette-row]");
      if (thumbRow) {
        var photos = parsePhotosAttr(thumbRow);
        if (photos.length > 1) {
          var nameEl = thumbRow.querySelector(".planner-palette-name");
          openGallery(photos, nameEl ? nameEl.textContent : "", 0);
        }
      }
      return;
    }
    var btn = target.closest("[data-palette-add]");
    if (!btn || btn.disabled) return;
    var id = Number(btn.getAttribute("data-palette-add"));
    addItemFromPalette(id, btn);
  });

  function doSearch() {
    var q = paletteSearch ? paletteSearch.value.trim() : "";
    var seq = ++searchSeq;
    if (paletteStatus) paletteStatus.textContent = "";
    postForm("/planner/api/search", { _csrf: csrf, q: q })
      .then(function (res) {
        if (!res.ok) throw new Error("search");
        return res.json();
      })
      .then(function (data) {
        if (seq !== searchSeq) return;
        var rows = data && data.items ? data.items : [];
        var normalized = [];
        for (var i = 0; i < rows.length; i++) normalized.push(normalizePaletteItem(rows[i]));
        paletteItems = normalized;
        renderPalette(rows.length ? null : "search-empty");
      })
      .catch(function () {
        if (seq !== searchSeq) return;
        if (paletteStatus) paletteStatus.textContent = msg("search-error");
      });
  }

  if (paletteSearch) {
    paletteSearch.addEventListener("input", function () {
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        searchTimer = null;
        doSearch();
      }, 250);
    });
  }

  // ------------------------------------------------------------- toolbar

  var addBoxBtn = root.querySelector("[data-planner-add-box]");
  var addItemBtn = root.querySelector("[data-planner-add-item]");
  var newBtn = root.querySelector("[data-planner-new]");
  var openBtn = root.querySelector("[data-planner-open]");
  var renameBtn = root.querySelector("[data-planner-rename]");
  var deleteBtn = root.querySelector("[data-planner-delete]");
  var reloadBtn = root.querySelector("[data-planner-reload]");

  if (addBoxBtn) {
    addBoxBtn.addEventListener("click", function () {
      if (stopped) return;
      var c = visibleCenter();
      var x = clamp(Math.round(c.x - P.BOX_DEFAULT_W / 2), 0, P.W - P.BOX_DEFAULT_W);
      var y = clamp(Math.round(c.y - P.BOX_DEFAULT_H / 2), 0, P.H - P.BOX_DEFAULT_H);
      var off = (state.boxes.length % 5) * 24;
      x = clamp(x + off, 0, P.W - P.BOX_DEFAULT_W);
      y = clamp(y + off, 0, P.H - P.BOX_DEFAULT_H);
      mutate(
        "add_box",
        { label: msg("box-default"), x: x, y: y, w: P.BOX_DEFAULT_W, h: P.BOX_DEFAULT_H },
        "add_box",
      );
    });
  }

  if (addItemBtn) {
    addItemBtn.addEventListener("click", function () {
      if (!paletteSearch) return;
      paletteSearch.focus();
      if (paletteSearch.scrollIntoView) paletteSearch.scrollIntoView({ block: "nearest" });
    });
  }

  function whenIdle(fn) {
    if (!busy && !queue.length) {
      fn();
      return;
    }
    window.setTimeout(function () {
      whenIdle(fn);
    }, 60);
  }

  if (newBtn) {
    newBtn.addEventListener("click", function () {
      whenIdle(function () {
        var form = document.createElement("form");
        form.method = "post";
        form.action = "/planner/new";
        form.hidden = true;
        var token = document.createElement("input");
        token.type = "hidden";
        token.name = "_csrf";
        token.value = csrf;
        var name = document.createElement("input");
        name.type = "hidden";
        name.name = "name";
        name.value = msg("untitled");
        form.appendChild(token);
        form.appendChild(name);
        document.body.appendChild(form);
        form.submit();
      });
    });
  }

  function renamePlan() {
    if (stopped) return;
    var name = nameInput ? nameInput.value.trim() : "";
    if (!name) {
      showError("name-required");
      if (nameInput) nameInput.focus();
      return;
    }
    if (!state.id) {
      ensurePlan(name)
        .then(function () {
          setStatus("saved");
        })
        .catch(function () {
          // ensurePlan already showed the error.
        });
      return;
    }
    if (name === state.name) {
      nameInput.value = name;
      return;
    }
    state.name = name;
    mutate("rename_plan", { name: name }, "rename_plan", {
      onError: function () {
        deferOrRender();
      },
    });
  }

  if (renameBtn) renameBtn.addEventListener("click", renamePlan);
  if (nameInput) {
    nameInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        renamePlan();
      }
    });
  }

  if (deleteBtn) {
    deleteBtn.addEventListener("click", function () {
      if (stopped || !state.id) return;
      if (!window.confirm(msg("delete-confirm"))) return;
      mutate("delete_plan", {}, "delete_plan");
    });
  }

  if (reloadBtn) {
    reloadBtn.addEventListener("click", function () {
      window.location.reload();
    });
  }
  if (conflictReload) {
    conflictReload.addEventListener("click", function () {
      window.location.reload();
    });
  }

  // --------------------------------------------------------------- dialog

  function renderPlanList(plans) {
    if (!planListEl) return;
    planListEl.textContent = "";
    if (!plans || !plans.length) {
      var li = document.createElement("li");
      li.className = "planner-plans-empty";
      li.textContent = msg("no-plans");
      planListEl.appendChild(li);
      return;
    }
    for (var i = 0; i < plans.length; i++) {
      var p = plans[i];
      var row = document.createElement("li");
      row.className = "planner-plan-row";
      var info = document.createElement("div");
      info.className = "planner-plan-info";
      var a = document.createElement("a");
      a.className = "planner-plan-name";
      a.href = "/planner/" + p.id;
      a.textContent = p.name;
      info.appendChild(a);
      var meta = document.createElement("span");
      meta.className = "planner-plan-meta";
      var counts = p.counts_label || "";
      var updated = p.updated_label || p.updated_at || "";
      meta.textContent = counts + (counts && updated ? " · " : "") + updated;
      info.appendChild(meta);
      row.appendChild(info);
      var open = document.createElement("a");
      open.className = "button planner-plan-open";
      open.href = "/planner/" + p.id;
      open.textContent = msg("open");
      row.appendChild(open);
      planListEl.appendChild(row);
    }
  }

  function openPlans() {
    if (!dialog) return;
    if (dialog.showModal) {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    fetch("/planner/api/plans", {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    })
      .then(function (res) {
        if (!res.ok) throw new Error("plans");
        return res.json();
      })
      .then(function (data) {
        if (data && data.plans) renderPlanList(data.plans);
      })
      .catch(function () {
        // The server-rendered list stays usable.
      });
  }

  if (openBtn) openBtn.addEventListener("click", openPlans);
  if (dialog) {
    var closeBtn = dialog.querySelector("[data-plan-dialog-close]");
    if (closeBtn) {
      closeBtn.addEventListener("click", function () {
        if (dialog.close) dialog.close();
        else dialog.removeAttribute("open");
      });
    }
    dialog.addEventListener("click", function (e) {
      if (e.target === dialog) {
        if (dialog.close) dialog.close();
        else dialog.removeAttribute("open");
      }
    });
  }

  // --------------------------------------------------------------- gallery

  var gallery = { photos: [], index: 0, title: "" };

  function renderGallery() {
    if (!galleryImg) return;
    galleryImg.src = gallery.photos[gallery.index] || "";
    galleryImg.alt = gallery.title;
    if (galleryTitle) galleryTitle.textContent = gallery.title;
    if (galleryCount) {
      var text = msg("gallery-count");
      text = text.replace("{current}", String(gallery.index + 1));
      text = text.replace("{total}", String(gallery.photos.length));
      galleryCount.textContent = text;
    }
    if (galleryPrev) galleryPrev.disabled = gallery.photos.length < 2;
    if (galleryNext) galleryNext.disabled = gallery.photos.length < 2;
  }

  function openGallery(photos, title, index) {
    if (!galleryDialog || !galleryImg) return;
    var list = cleanPhotos(photos);
    if (list.length < 2) return;
    gallery.photos = list;
    gallery.title = title || "";
    gallery.index = index || 0;
    if (gallery.index < 0 || gallery.index >= list.length) gallery.index = 0;
    renderGallery();
    if (galleryDialog.showModal) {
      if (!galleryDialog.open) galleryDialog.showModal();
    } else {
      galleryDialog.setAttribute("open", "");
    }
  }

  function stepGallery(delta) {
    if (gallery.photos.length < 2) return;
    gallery.index = (gallery.index + delta + gallery.photos.length) % gallery.photos.length;
    renderGallery();
  }

  function closeGallery() {
    if (!galleryDialog) return;
    if (galleryDialog.close) galleryDialog.close();
    else galleryDialog.removeAttribute("open");
  }

  if (galleryDialog) {
    if (galleryClose) {
      galleryClose.addEventListener("click", closeGallery);
    }
    if (galleryPrev) {
      galleryPrev.addEventListener("click", function () {
        stepGallery(-1);
      });
    }
    if (galleryNext) {
      galleryNext.addEventListener("click", function () {
        stepGallery(1);
      });
    }
    galleryDialog.addEventListener("click", function (e) {
      if (e.target === galleryDialog) closeGallery();
    });
    galleryDialog.addEventListener("keydown", function (e) {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepGallery(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepGallery(1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeGallery();
      }
    });
  }

  // ---------------------------------------------------------------- zoom

  function applyZoom(z, keepCenter) {
    var cx = (viewport.scrollLeft + viewport.clientWidth / 2) / zoom;
    var cy = (viewport.scrollTop + viewport.clientHeight / 2) / zoom;
    zoom = clamp(z, 0.1, 2);
    if (canvas) {
      canvas.style.width = Math.round(P.W * zoom) + "px";
      canvas.style.height = Math.round(P.H * zoom) + "px";
    }
    board.style.transform = "scale(" + zoom + ")";
    if (zoomLevel) zoomLevel.textContent = Math.round(zoom * 100) + "%";
    if (keepCenter) {
      viewport.scrollLeft = Math.max(0, Math.round(cx * zoom - viewport.clientWidth / 2));
      viewport.scrollTop = Math.max(0, Math.round(cy * zoom - viewport.clientHeight / 2));
    }
  }

  function zoomToFit() {
    var cw = Math.max(1, viewport.clientWidth - 16);
    var ch = Math.max(1, viewport.clientHeight - 16);
    var z = Math.min(cw / P.W, ch / P.H, 1);
    applyZoom(z, false);
    viewport.scrollLeft = 0;
    viewport.scrollTop = 0;
  }

  root.addEventListener("click", function (e) {
    var target = e.target;
    if (!target || !target.closest) return;
    if (target.closest("[data-zoom-in]")) {
      applyZoom(zoom * 1.25, true);
    } else if (target.closest("[data-zoom-out]")) {
      applyZoom(zoom / 1.25, true);
    } else if (target.closest("[data-zoom-fit]")) {
      zoomToFit();
    } else if (target.closest("[data-zoom-100]")) {
      applyZoom(1, true);
    }
  });

  // -------------------------------------------------------------- start

  renderBoard();
  renderPalette();
  applyZoom(1, false);
})();
