import { isTargetAccount } from "./config.js";

export const PROBE_FIELD = "__magpie_iqtest";
export const PROBE_REPLY_FIELD = "_magpie_iqtest";

export function matchesProbeAccount(meta, options, expectedRef) {
  if (!meta || typeof meta.ref !== "string" || !meta.ref.trim()) return false;
  if (expectedRef && meta.ref !== expectedRef) return false;
  if (meta.kind || meta.provider || meta.name) return isTargetAccount(meta, options);
  return Boolean(expectedRef);
}

export function buildProbeBody({
  model,
  prompt,
  maxTokens = 512,
  nonce,
  targetRef = "any-due",
  excludeRefs = [],
  includeMarker = true,
}) {
  const body = {
    model,
    messages: [
      {
        role: "user",
        content: prompt,
      },
    ],
    stream: false,
    max_tokens: maxTokens,
  };
  if (includeMarker) {
    body[PROBE_FIELD] = {
      nonce,
      targetRef,
      excludeRefs: Array.isArray(excludeRefs) ? excludeRefs : [],
    };
  }
  return body;
}

function textFromParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      if (typeof item.text === "string") parts.push(item.text);
      else if (typeof item.content === "string") parts.push(item.content);
    }
  }
  return parts.join("");
}

export function extractProbeText(payload) {
  if (!payload || typeof payload !== "object") return "";

  // OpenAI Chat Completions
  if (Array.isArray(payload.choices) && payload.choices.length > 0) {
    const choice = payload.choices[0];
    if (choice?.message) {
      const text = textFromParts(choice.message.content);
      if (text) return text;
    }
    if (typeof choice?.text === "string" && choice.text) return choice.text;
    if (choice?.delta) {
      const text = textFromParts(choice.delta.content);
      if (text) return text;
    }
  }

  // OpenAI Responses API
  if (typeof payload.output_text === "string" && payload.output_text) {
    return payload.output_text;
  }
  if (Array.isArray(payload.output)) {
    const chunks = [];
    for (const item of payload.output) {
      if (item && item.type === "message") {
        const text = textFromParts(item.content);
        if (text) chunks.push(text);
      }
    }
    if (chunks.length > 0) return chunks.join("\n");
  }

  // Anthropic Messages API
  if (Array.isArray(payload.content)) {
    const text = textFromParts(payload.content);
    if (text) return text;
  }

  // Gemini generateContent
  if (Array.isArray(payload.candidates) && payload.candidates.length > 0) {
    const parts = payload.candidates[0]?.content?.parts;
    const text = textFromParts(parts);
    if (text) return text;
  }

  return "";
}

function parseSseText(raw) {
  const chunks = [];
  let meta = null;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const ev = JSON.parse(data);
      if (ev && typeof ev === "object") {
        if (ev[PROBE_REPLY_FIELD]) meta = ev[PROBE_REPLY_FIELD];
        if (ev.type === "response.completed" && ev.response) {
          const text = extractProbeText(ev.response);
          if (text) return { text, meta: ev.response[PROBE_REPLY_FIELD] || meta };
        }
        const deltaText = extractProbeText(ev);
        if (deltaText) chunks.push(deltaText);
      }
    } catch {
      // Ignore malformed SSE lines.
    }
  }
  return { text: chunks.join(""), meta };
}

function isNoCandidatesResponse(status, text) {
  if (status !== 404) return false;
  const lower = String(text || "").toLowerCase();
  return (
    lower.includes("none of") ||
    lower.includes("not ready") ||
    lower.includes("passed over") ||
    lower.includes("no model")
  );
}

export async function sendProbe({
  options,
  model,
  prompt,
  nonce,
  targetRef = "any-due",
  excludeRefs = [],
  includeMarker = true,
  timeoutMs,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "fetch is unavailable" };
  }

  const url = `${options.gatewayUrl}/v1/chat/completions`;
  const body = buildProbeBody({
    model,
    prompt,
    maxTokens: options.probeMaxTokens,
    nonce,
    targetRef,
    excludeRefs,
    includeMarker,
  });

  const effectiveTimeoutMs = Math.max(
    1000,
    Math.min(options.probeTimeoutMs, Number.isFinite(timeoutMs) ? timeoutMs : options.probeTimeoutMs),
  );
  const timeoutCtl = new AbortController();
  const timer = setTimeout(() => timeoutCtl.abort(), effectiveTimeoutMs);
  const combinedSignal =
    signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeoutCtl.signal])
      : timeoutCtl.signal;

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "identity",
        Authorization: `Bearer ${options.gatewayKey}`,
      },
      body: JSON.stringify(body),
      signal: combinedSignal,
    });

    const rawText = await res.text();
    if (!res.ok) {
      if (isNoCandidatesResponse(res.status, rawText)) {
        return { ok: false, noCandidates: true, status: res.status, error: rawText };
      }
      if (res.status === 400 && rawText.includes(PROBE_FIELD)) {
        return { ok: false, rejectedMarker: true, status: res.status, error: rawText };
      }
      let accountMeta = null;
      try {
        accountMeta = JSON.parse(rawText)?.[PROBE_REPLY_FIELD] || null;
      } catch {
        // Most gateway errors are plain text and carry no account identity.
      }
      return {
        ok: false,
        accountMeta,
        status: res.status,
        error: `HTTP ${res.status}: ${rawText.slice(0, 240)}`,
      };
    }

    const contentType = (res.headers?.get?.("content-type") || "").toLowerCase();
    if (contentType.includes("event-stream") || rawText.trimStart().startsWith("data:")) {
      const sse = parseSseText(rawText);
      return {
        ok: true,
        status: res.status,
        text: sse.text,
        accountMeta: sse.meta,
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { ok: false, status: res.status, error: "probe reply was not valid JSON" };
    }

    return {
      ok: true,
      status: res.status,
      text: extractProbeText(parsed),
      accountMeta: parsed && typeof parsed[PROBE_REPLY_FIELD] === "object"
        ? parsed[PROBE_REPLY_FIELD]
        : null,
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.name === "AbortError" ? "probe timed out" : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}
