const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const formatterCache = new Map();

function getFormatter(timezone) {
  const key = timezone || "__local__";
  if (formatterCache.has(key)) return formatterCache.get(key);
  const opts = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(timezone ? { timeZone: timezone } : {}),
  };
  const formatter = new Intl.DateTimeFormat("en-CA", opts);
  formatterCache.set(key, formatter);
  return formatter;
}

export function getDateKey(nowMs, timezone = "") {
  const parts = getFormatter(timezone).formatToParts(new Date(nowMs));
  let year = "";
  let month = "";
  let day = "";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/**
 * Find the UTC epoch ms where the next calendar day begins in `timezone`.
 * Uses coarse stepping plus binary search to handle 23h/25h DST days cleanly.
 */
export function getNextDayStartMs(nowMs, timezone = "") {
  const today = getDateKey(nowMs, timezone);
  let lo = nowMs;
  let hi = nowMs;

  for (let hour = 1; hour <= 30; hour++) {
    const candidate = nowMs + hour * HOUR_MS;
    if (getDateKey(candidate, timezone) !== today) {
      hi = candidate;
      lo = candidate - HOUR_MS;
      break;
    }
  }

  if (hi === nowMs) {
    return nowMs + 24 * HOUR_MS;
  }
  if (lo < nowMs) lo = nowMs;

  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (getDateKey(mid, timezone) !== today) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  // Round to the exact second boundary of the new day.
  const exact = Math.ceil(lo / 1000) * 1000;
  return getDateKey(exact, timezone) !== today ? exact : hi;
}

export function computeNextWindow(nowMs, schedule, outcome) {
  const mode = schedule && schedule.mode === "interval" ? "interval" : "daily";
  const timezone = schedule && typeof schedule.timezone === "string" ? schedule.timezone : "";
  const checkedDate = getDateKey(nowMs, timezone);

  if (mode === "interval") {
    const minutes = outcome === "deferred"
      ? Number(schedule.deferMinutes || 1440)
      : Number(schedule.intervalMinutes || 1440);
    const nextCheckAtMs = nowMs + Math.max(1, minutes) * MINUTE_MS;
    return {
      checkedDate,
      nextCheckDate: "",
      nextCheckAtMs,
    };
  }

  const nextCheckAtMs = getNextDayStartMs(nowMs, timezone);
  const nextCheckDate = getDateKey(nextCheckAtMs, timezone);
  return {
    checkedDate,
    nextCheckDate,
    nextCheckAtMs,
  };
}

export function isAccountDue(entry, nowMs, schedule) {
  if (!entry || typeof entry !== "object") return true;

  if (entry.retryAfterMs && nowMs < entry.retryAfterMs) {
    return false;
  }
  if (entry.status === "error") {
    return nowMs >= Number(entry.retryAfterMs || 0);
  }

  const mode = schedule && schedule.mode === "interval" ? "interval" : "daily";
  if (mode === "interval") {
    return nowMs >= Number(entry.nextCheckAtMs || 0);
  }

  const timezone = schedule && typeof schedule.timezone === "string" ? schedule.timezone : "";
  const today = getDateKey(nowMs, timezone);

  if (entry.nextCheckDate) {
    return today >= entry.nextCheckDate;
  }
  if (entry.nextCheckAtMs) {
    return nowMs >= Number(entry.nextCheckAtMs);
  }
  return entry.checkedDate !== today;
}

export function isAccountBlocked(entry, nowMs, schedule) {
  if (!entry || typeof entry !== "object") return false;
  // A deferred account stays blocked across day boundaries until a probe passes it.
  if (entry.status === "deferred") {
    if (schedule && schedule.mode === "interval" && entry.requirePassOnNext === false) {
      return nowMs < Number(entry.nextCheckAtMs || 0);
    }
    return true;
  }
  if (entry.status === "error" && entry.blocked === true) {
    return true;
  }
  return false;
}
