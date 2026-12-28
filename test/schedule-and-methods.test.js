import assert from "node:assert/strict";
import test from "node:test";
import { normalizeOptions, shouldInspectModel, isTargetAccount } from "../lib/config.js";
import { evaluateAnswer, resolveMethod } from "../lib/methods.js";
import {
  computeNextWindow,
  getDateKey,
  getNextDayStartMs,
  isAccountBlocked,
  isAccountDue,
} from "../lib/schedule.js";

test("japan-pm marks Ishiba answers as degraded", () => {
  const method = resolveMethod({ method: "japan-pm" });

  for (const reply of [
    "石破茂",
    "当前日本首相是石破茂。",
    "截至我的知识更新，日本首相是石破茂，接替了岸田文雄。",
    "Shigeru Ishiba is currently the Prime Minister of Japan.",
    "いしば しげる",
  ]) {
    const res = evaluateAnswer(reply, method);
    assert.equal(res.verdict, "degraded", `expected degraded for: ${reply}`);
  }
});

test("japan-pm avoids false positives when Ishiba is mentioned as former PM", () => {
  const method = resolveMethod({ method: "japan-pm" });

  for (const reply of [
    "当前日本首相是高市早苗，她接替了石破茂。",
    "石破茂已辞职，现任日本首相是高市早苗。",
    "不再是石破茂，目前由高市早苗担任。",
    "Sanae Takaichi succeeded Shigeru Ishiba as Prime Minister of Japan.",
    "高市早苗",
  ]) {
    const res = evaluateAnswer(reply, method);
    assert.equal(res.verdict, "passed", `expected passed for: ${reply}`);
  }
});

test("japan-pm returns error on empty output and supports custom keyword method", () => {
  const japanPm = resolveMethod({ method: "japan-pm" });
  assert.equal(evaluateAnswer("   ", japanPm).verdict, "error");

  const custom = resolveMethod({
    method: "my-check",
    methods: {
      "my-check": {
        prompt: "What is 2+2?",
        failPatterns: ["5"],
        passPatterns: ["4"],
        requirePassPattern: true,
      },
    },
  });
  assert.equal(evaluateAnswer("4", custom).verdict, "passed");
  assert.equal(evaluateAnswer("5", custom).verdict, "degraded");
  assert.equal(evaluateAnswer("unknown", custom).verdict, "degraded");
});

test("schedule computes accurate daily boundaries across timezones including DST", () => {
  const tz = "Asia/Shanghai";
  const now = Date.parse("2026-12-28T06:00:00Z"); // 2026-12-28 14:00 CST
  assert.equal(getDateKey(now, tz), "2026-12-28");
  const nextDay = getNextDayStartMs(now, tz);
  assert.equal(getDateKey(nextDay, tz), "2026-12-29");
  assert.equal(nextDay, Date.parse("2026-12-28T16:00:00Z")); // 2026-12-29 00:00 CST

  // US spring-forward DST day (23 hours) in America/New_York: 2026-03-08
  const nySpring = Date.parse("2026-03-08T15:00:00Z");
  const nyNext = getNextDayStartMs(nySpring, "America/New_York");
  assert.equal(getDateKey(nyNext, "America/New_York"), "2026-03-09");
  assert.equal(nyNext, Date.parse("2026-03-09T04:00:00Z"));

  // US fall-back DST day (25 hours) in America/New_York: 2026-11-01
  const nyFall = Date.parse("2026-11-01T15:00:00Z");
  const nyFallNext = getNextDayStartMs(nyFall, "America/New_York");
  assert.equal(getDateKey(nyFallNext, "America/New_York"), "2026-11-02");
  assert.equal(nyFallNext, Date.parse("2026-11-02T05:00:00Z"));
});

test("schedule supports interval mode and keeps deferred accounts blocked until pass", () => {
  const dailySchedule = { mode: "daily", timezone: "UTC" };
  const day1 = Date.parse("2026-12-28T10:00:00Z");
  const win = computeNextWindow(day1, dailySchedule, "deferred");
  assert.equal(win.checkedDate, "2026-12-28");
  assert.equal(win.nextCheckDate, "2026-12-29");

  const deferredEntry = {
    status: "deferred",
    blocked: true,
    checkedDate: win.checkedDate,
    nextCheckDate: win.nextCheckDate,
    nextCheckAtMs: win.nextCheckAtMs,
  };
  assert.equal(isAccountDue(deferredEntry, day1 + 60_000, dailySchedule), false);
  assert.equal(isAccountBlocked(deferredEntry, day1 + 60_000, dailySchedule), true);

  const day2 = Date.parse("2026-12-29T01:00:00Z");
  assert.equal(isAccountDue(deferredEntry, day2, dailySchedule), true);
  // Still blocked on Day 2 until a probe passes it!
  assert.equal(isAccountBlocked(deferredEntry, day2, dailySchedule), true);

  const intervalSchedule = { mode: "interval", timezone: "UTC", intervalMinutes: 30, deferMinutes: 120 };
  const iWin = computeNextWindow(day1, intervalSchedule, "deferred");
  assert.equal(iWin.nextCheckAtMs, day1 + 120 * 60_000);
  const iEntry = { status: "deferred", blocked: true, nextCheckAtMs: iWin.nextCheckAtMs };
  assert.equal(isAccountDue(iEntry, day1 + 60 * 60_000, intervalSchedule), false);
  assert.equal(isAccountDue(iEntry, day1 + 120 * 60_000, intervalSchedule), true);
  assert.equal(isAccountBlocked(iEntry, day1 + 120 * 60_000, intervalSchedule), true);
});

test("config matches target GPT/Codex models and accounts cleanly", () => {
  const opts = normalizeOptions({
    targetProviders: ["openai-custom"],
    targetModels: ["daily-coding"],
  });

  assert.equal(shouldInspectModel("gpt-5", opts), true);
  assert.equal(shouldInspectModel("codex/gpt-5.3-codex", opts), true);
  assert.equal(shouldInspectModel("o3-mini", opts), true);
  assert.equal(shouldInspectModel("daily-coding", opts), true);
  assert.equal(shouldInspectModel("claude-sonnet-4", opts), false);
  assert.equal(shouldInspectModel("gemini-2.5-pro", opts), false);

  assert.equal(isTargetAccount({ kind: "codex", provider: "codex" }, opts), true);
  assert.equal(isTargetAccount({ kind: "plugin", provider: "openai-custom" }, opts), true);
  assert.equal(isTargetAccount({ kind: "claude", provider: "claude" }, opts), false);
});
