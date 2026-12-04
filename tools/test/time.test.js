// La Paz wall time (SPEC.md §6.4): stored UTC, parsed and shown at UTC−4.
import test from "node:test";
import assert from "node:assert/strict";
import { dateInZone, formatDateTime, localInput, parseDateTime } from "../../time.js";

test("datetime-local values are interpreted as La Paz wall time", () => {
  assert.equal(new Date(parseDateTime("2026-06-01T09:00")).toISOString(), "2026-06-01T13:00:00.000Z");
  assert.equal(new Date(parseDateTime("2026-06-01T09:00:30")).toISOString(), "2026-06-01T13:00:30.000Z");
});

test("ISO timestamps keep their explicit offset", () => {
  assert.equal(new Date(parseDateTime("2026-06-01T09:00:00-04:00")).toISOString(), "2026-06-01T13:00:00.000Z");
  assert.equal(new Date(parseDateTime("2026-06-01T09:00:00Z")).toISOString(), "2026-06-01T09:00:00.000Z");
});

test("form values and display convert through La Paz", () => {
  assert.equal(localInput("2026-06-01T13:00:00.000Z"), "2026-06-01T09:00");
  assert.equal(formatDateTime("en", "2026-06-01T13:00:00.000Z"), "Jun 1, 2026, 9:00 AM");
  assert.equal(formatDateTime("es", "2026-06-01T13:00:00.000Z"), "1 jun 2026, 9:00");
});

test("the calendar day is the La Paz day, not UTC", () => {
  assert.equal(dateInZone("2026-06-02T02:00:00.000Z"), "2026-06-01");
  assert.equal(dateInZone("2026-06-02T04:00:00.000Z"), "2026-06-02");
});

test("invalid wall dates are rejected", () => {
  assert.ok(Number.isNaN(parseDateTime("2026-02-30T10:00")));
  assert.ok(Number.isNaN(parseDateTime("2026-06-01T25:00")));
  assert.ok(Number.isNaN(parseDateTime("not a date")));
});
