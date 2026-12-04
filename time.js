// The building's wall clock (SPEC.md §6.4). Timestamps are stored as UTC ISO
// strings; humans read them in La Paz, and `datetime-local` form values are
// interpreted there, never in the server process's timezone.
export const TIME_ZONE = "America/La_Paz";

// Bolivia does not observe daylight saving time; the zone is a fixed UTC−4.
const OFFSET_MS = -4 * 60 * 60 * 1000;
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const pad2 = (n) => String(n).padStart(2, "0");

function partsOf(ms) {
  const out = {};
  for (const p of partsFmt.formatToParts(new Date(ms))) {
    if (p.type !== "literal") out[p.type] = p.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  };
}

/** Parse an ISO timestamp or a `datetime-local` value, treating no offset as La Paz. */
export function parseDateTime(value) {
  const s = String(value ?? "").trim();
  if (!s) return NaN;
  const m = LOCAL_RE.exec(s);
  if (!m) return Date.parse(s);

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6] || 0);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return NaN;
  }

  const ms = Date.UTC(year, month - 1, day, hour, minute, second) - OFFSET_MS;
  const p = partsOf(ms);
  if (p.year !== year || p.month !== month || p.day !== day || p.hour !== hour || p.minute !== minute || p.second !== second) {
    return NaN;
  }
  return ms;
}

/** ISO timestamp -> the `YYYY-MM-DDTHH:mm` value a datetime-local input expects. */
export function localInput(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const p = partsOf(ms);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Human-facing date and time in La Paz, in the active UI language. */
export function formatDateTime(lang, iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(lang, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: TIME_ZONE,
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

/** The calendar day in La Paz, used for export filenames and other day buckets. */
export function dateInZone(value = Date.now()) {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  const p = partsOf(ms);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}
