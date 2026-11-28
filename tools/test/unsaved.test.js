// §8.8: a picked photo stays on the page (`photo_data` in the form) until the form
// is submitted, so a link, the back button or a reload throws it away. The guard is
// `public/app.js`'s beforeunload listener. This runs the real file against a stub
// DOM — no browser, no dependency — and checks when the listener stops a navigation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../../public/app.js", import.meta.url), "utf8");

// Just the parts of the DOM app.js touches at load time. Every page-level query is
// empty, so the wiring runs its "nothing on this page" path; the staged photo fields
// are the one list a test can fill in.
function page() {
  const listeners = { window: {}, document: {} };
  const staged = [];
  const on = (store) => (type, fn) => {
    (store[type] = store[type] || []).push(fn);
  };
  const sandbox = {
    document: {
      querySelectorAll: (sel) =>
        sel === 'input[name="photo_data"]' ? staged : [],
      querySelector: () => null,
      getElementById: () => null,
      createElement: () => ({ style: {}, classList: { add() {}, toggle() {} } }),
      body: { appendChild() {}, dataset: {} },
      addEventListener: on(listeners.document),
    },
    navigator: {},
    // Nothing new: Chromium 83 has these, and they keep the page-level wiring quiet.
    URL: { createObjectURL() {} },
    Image: function () {},
    HTMLCanvasElement: function () {},
    FileReader: function () {},
    HTMLDialogElement: function () {},
    setTimeout,
    console,
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = on(listeners.window);
  runInNewContext(SOURCE, sandbox, { filename: "public/app.js" });

  const [guard] = listeners.window.beforeunload || [];
  assert.ok(guard, "app.js registers a beforeunload listener");

  function leave() {
    const ev = { prevented: false, returnValue: undefined };
    ev.preventDefault = () => {
      ev.prevented = true;
    };
    guard(ev);
    return ev;
  }

  function submit(form) {
    for (const fn of listeners.document.submit || []) fn({ target: form });
  }

  return { staged, leave, submit };
}

const field = (form = {}) => ({ name: "photo_data", form });

test("no staged photo: leaving the page is not questioned (§8.8)", () => {
  const p = page();
  const ev = p.leave();
  assert.equal(ev.prevented, false);
  assert.equal(ev.returnValue, undefined, "an unset returnValue is what lets the navigation through");
});

test("a staged photo arms the guard, and it survives a second look", () => {
  const p = page();
  p.staged.push(field());
  const first = p.leave();
  assert.equal(first.prevented, true);
  // Chromium 83 decides on a non-empty string: "" would be treated as not set.
  assert.equal(typeof first.returnValue, "string");
  assert.ok(first.returnValue.length > 0, "returnValue must be non-empty for Chromium 83");
  // Removing the tile drops the field, and the guard goes quiet again.
  p.staged.length = 0;
  assert.equal(p.leave().prevented, false);
});

test("submitting the form lifts the guard for that form only", () => {
  const p = page();
  const register = { id: "register" };
  const panel = { id: "panel" };
  p.staged.push(field(register), field(panel));
  p.submit(register);
  const ev = p.leave();
  assert.equal(ev.prevented, true, "the item panel still holds an unsubmitted photo");

  p.submit(panel);
  assert.equal(p.leave().prevented, false, "both forms are on their way: do not block the navigation they started");
});
