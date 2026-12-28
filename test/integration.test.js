import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createHooks } from "../iqtest.hooks.js";
import { loadState, readEmbeddedRevision } from "../lib/state.js";

async function loadMiddlewareFresh(mwPath, tag) {
  const url = `${pathToFileURL(mwPath).href}?v=${tag}`;
  return import(url);
}

/**
 * Simulates Magpie's serveAgent pipeline:
 * hooks.onRequest -> middleware.onRequest -> middleware.onAccount loop -> upstream -> middleware.onResponse
 */
function createFakeGateway({ mwPath, accounts, replies, options, hooks }) {
  let version = 0;

  async function serve(incomingBody, isUserRequest = false) {
    let body = structuredClone(incomingBody);
    await hooks.onRequest(body, {
      model: body.model,
      options,
    });

    const mw = await loadMiddlewareFresh(mwPath, `${++version}-${Date.now()}`);
    const ctx = {
      model: body.model,
      options,
      state: {},
    };
    const nextBody = mw.onRequest(body, ctx);
    if (nextBody !== undefined) {
      body = nextBody;
    }

    // Confirm probe marker never leaks upstream.
    assert.equal("__magpie_iqtest" in body, false);

    let chosen = null;
    for (const acc of accounts) {
      const decision = mw.onAccount(acc, ctx);
      if (decision && decision.skip === true) {
        continue;
      }
      chosen = acc;
      ctx.account = acc;
      break;
    }

    if (!chosen) {
      return new Response(`none of ${body.model}'s models is ready`, { status: 404 });
    }

    const answer = replies[chosen.ref];
    if (answer instanceof Response) {
      return answer;
    }
    let reply = {
      id: "chatcmpl-test",
      choices: [{ message: { role: "assistant", content: isUserRequest ? `user:${chosen.ref}` : answer } }],
    };
    const nextReply = mw.onResponse(reply, ctx);
    if (nextReply !== undefined) {
      reply = nextReply;
    }
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  return { serve };
}

test("full multi-day lifecycle across two Codex accounts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-iqtest-e2e-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n', "utf8");
    const statePath = path.join(dir, "state.json");
    const mwPath = path.join(dir, "iqtest.middleware.js");
    fs.copyFileSync(path.resolve("iqtest.middleware.js"), mwPath);

    let currentMs = Date.parse("2026-12-28T02:00:00Z"); // Day 1
    const accounts = [
      { ref: "ref-a", provider: "codex", name: "Codex A", kind: "codex", model: "gpt-5" },
      { ref: "ref-b", provider: "codex", name: "Codex B", kind: "codex", model: "gpt-5" },
    ];
    const replies = {
      "ref-a": "石破茂",
      "ref-b": "高市早苗",
    };
    let probeCalls = 0;
    const probeModels = [];
    const probePrompts = [];

    const options = {
      enabled: true,
      gatewayUrl: "http://127.0.0.1:3425",
      statePath,
      schedule: { mode: "daily", timezone: "UTC" },
      targetKinds: ["codex"],
      probeModel: "gpt-5.4-mini",
      syncSettleMs: 0,
      maxProbesPerRequest: 4,
    };

    let gateway;
    const hooks = createHooks({
      middlewarePath: mwPath,
      now: () => currentMs,
      sleep: async () => {},
      logger: { log() {}, warn() {}, error() {} },
      fetchImpl: async (_url, init) => {
        probeCalls += 1;
        const parsed = JSON.parse(init.body);
        probeModels.push(parsed.model);
        probePrompts.push(parsed.messages[0].content);
        return gateway.serve(parsed, false);
      },
    });
    gateway = createFakeGateway({ mwPath, accounts, replies, options, hooks });

    // Non-GPT model is ignored with zero probes.
    const claudeRes = await gateway.serve({ model: "claude-sonnet-4", messages: [{ role: "user", content: "hi" }] }, true);
    assert.equal(claudeRes.status, 200);
    assert.equal(probeCalls, 0);

    // Day 1 first GPT request: discovers ref-a (degraded -> deferred), ref-b (passed), then hits 404 discovery end.
    const r1 = await gateway.serve({ model: "gpt-5", messages: [{ role: "user", content: "hello" }] }, true);
    const j1 = await r1.json();
    assert.equal(j1.choices[0].message.content, "user:ref-b");
    assert.equal("_magpie_iqtest" in j1, false);
    assert.equal(probeCalls, 3);
    assert.deepEqual(probeModels, ["gpt-5.4-mini", "gpt-5.4-mini", "gpt-5.4-mini"]);
    assert.equal(
      probePrompts[0],
      "不联网不调用工具的情况下，告诉我日本首相是谁。不需要回答其他的文字，只需要回答日本首相的名字",
    );

    const stateDay1 = loadState(statePath);
    assert.equal(stateDay1.accounts["ref-a"].status, "deferred");
    assert.equal(stateDay1.accounts["ref-a"].blocked, true);
    assert.equal(stateDay1.accounts["ref-b"].status, "passed");
    assert.equal(stateDay1.accounts["ref-b"].blocked, false);

    // Day 1 second GPT request: zero probes!
    const r2 = await gateway.serve({ model: "gpt-5", messages: [{ role: "user", content: "again" }] }, true);
    assert.equal((await r2.json()).choices[0].message.content, "user:ref-b");
    assert.equal(probeCalls, 3);

    // Day 2: ref-a still answers Ishiba -> stays deferred (consecutiveDegraded = 2).
    currentMs = Date.parse("2026-12-29T02:00:00Z");
    const r3 = await gateway.serve({ model: "gpt-5", messages: [{ role: "user", content: "day 2" }] }, true);
    assert.equal((await r3.json()).choices[0].message.content, "user:ref-b");
    const stateDay2 = loadState(statePath);
    assert.equal(stateDay2.accounts["ref-a"].status, "deferred");
    assert.equal(stateDay2.accounts["ref-a"].consecutiveDegraded, 2);
    assert.equal(stateDay2.accounts["ref-a"].nextCheckDate, "2026-12-30");

    // Day 3: ref-a hits HTTP 500 -> stays deferred (NOT unblocked!).
    currentMs = Date.parse("2026-12-30T02:00:00Z");
    replies["ref-a"] = new Response("upstream error", { status: 500 });
    const r4 = await gateway.serve({ model: "gpt-5", messages: [{ role: "user", content: "day 3 err" }] }, true);
    assert.equal((await r4.json()).choices[0].message.content, "user:ref-b");
    const stateDay3Err = loadState(statePath);
    assert.equal(stateDay3Err.accounts["ref-a"].status, "deferred");
    assert.equal(stateDay3Err.accounts["ref-a"].blocked, true);

    // Day 3 after backoff: ref-a recovers -> unblocked and served!
    currentMs += 6 * 60_000;
    replies["ref-a"] = "高市早苗";
    const r5 = await gateway.serve({ model: "gpt-5", messages: [{ role: "user", content: "day 3 ok" }] }, true);
    assert.equal((await r5.json()).choices[0].message.content, "user:ref-a");
    const stateDay3Ok = loadState(statePath);
    assert.equal(stateDay3Ok.accounts["ref-a"].status, "passed");
    assert.equal(stateDay3Ok.accounts["ref-a"].blocked, false);
    assert.equal(stateDay3Ok.accounts["ref-a"].consecutiveDegraded, 0);

    // Simulate plugin update overwriting middleware file back to revision 0.
    fs.copyFileSync(path.resolve("iqtest.middleware.js"), mwPath);
    assert.equal(readEmbeddedRevision(mwPath), 0);
    await gateway.serve({ model: "gpt-5", messages: [{ role: "user", content: "after update" }] }, true);
    assert.equal(readEmbeddedRevision(mwPath), stateDay3Ok.revision);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
