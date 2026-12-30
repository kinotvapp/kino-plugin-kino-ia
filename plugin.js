// Kino's own AI: Kilo's free models, with no key. Never send `Authorization`: the anonymous tier depends on it.
const BASE = "https://api.kilo.ai/api/gateway";
const CHAT = BASE + "/chat/completions";
const AUTO_ID = "kilo-auto/free"; // Kilo's auto-router: fast, but streams nothing about one time in four.
const MAX_ATTEMPTS = 4;
const ATTEMPT_MS = 8000;
const FETCH_MS = 30000;
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const RATE_LIMIT_WAIT_MS = 10 * 60 * 1000;
const RATE_LIMIT_CAP_MS = 60 * 60 * 1000;
const SERVER_WAIT_MS = 5 * 60 * 1000;
const COUNT_CAP = 20;

// Dropped by what a model says about itself, not by its id: an id blacklist rots.
const DISCARD = new RegExp([
  "guardrail", "content safety", "\\bmoderation\\b", "\\bmoderates\\b", "\\bclassifier\\b",
  "\\breranker\\b", "\\bre-ranker\\b", "\\breranking\\b",
  "embeddings? model", "text embeddings?\\b",
  "speech[- ]to[- ]text", "text[- ]to[- ]speech",
  "\\bmodels? router\\b", "\\bis a router\\b", "rotates through",
  "\\brouter\\b.{0,60}\\bselects\\b", "selects .{0,40}\\bmodels\\b.{0,20}at random",
].join("|"), "i");

export async function aiAnswer(req) {
  const deadline = Date.now() + req.timeoutMs;
  const key = req.from === "plugin" ? "memory:plugin" : "memory:kino";
  const tried = req.tried ?? [];
  bookTried(key, tried[tried.length - 1]);
  return req.tools?.length ? askWithTools(req, key, deadline) : handOut(req, key, tried, deadline);
}

/** A `request` for Kino to run and stream. */
async function handOut(req, key, tried, deadline) {
  let id = req.live && tried.filter((t) => t.model === AUTO_ID).length < 2 ? AUTO_ID : null;
  if (!id) {
    const ids = await catalog(deadline);
    const memory = load(key);
    id = order(memory, ids).find((m) => !tried.some((t) => t.model === m));
    if (!id) return nothingFree(memory, ids);
  }
  // Booked as a success now because Kino only reports what failed; `bookTried` undoes it.
  book(key, id, success);
  return {
    request: {
      url: CHAT,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: id, stream: true, messages: req.messages.map(openAiMessage) }),
    },
    format: "sse",
    pick: "choices.0.delta.content",
    model: id,
  };
}

/** Kino cannot read tool calls from a stream, so these are asked here. */
async function askWithTools(req, key, deadline) {
  const ids = await catalog(deadline);
  const memory = load(key);
  const models = order(memory, ids).slice(0, MAX_ATTEMPTS);
  if (!models.length) return nothingFree(memory, ids);
  const choice = req.toolChoice;
  const json = {
    messages: req.messages.map(openAiMessage),
    tools: req.tools.map((f) => ({ type: "function", function: f })),
    tool_choice: typeof choice === "object" && choice ? { type: "function", function: { name: choice.name } } : choice,
  };
  let limited = 0;
  for (const model of models) {
    const timeoutMs = Math.min(ATTEMPT_MS, deadline - Date.now());
    if (timeoutMs <= 0) break;
    let outcome = failed;
    try {
      const r = await kino.fetch(CHAT, { method: "POST", timeoutMs, body: { json: { model, ...json } } });
      if (r.status === 429) {
        limited++;
        outcome = rateLimited(retryAfter(r.headers["retry-after"]));
      } else if (r.ok) {
        const answer = readAnswer(r);
        if (answer) {
          book(key, model, success);
          return { ...answer, model };
        }
        outcome = null; // Unreadable or empty: no penalty.
      }
    } catch (e) {
      // Cut by the ask's deadline before the model had its 8 s: not its fault.
      if (e.code === "timeout" && timeoutMs < ATTEMPT_MS) outcome = null;
    }
    if (outcome) book(key, model, outcome);
  }
  if (limited === models.length) return { retryAfterMs: shortestWait(load(key), ids) ?? RATE_LIMIT_WAIT_MS };
  throw kino.error("unavailable", "no model answered");
}

/** Every model on hold: when the first is back. Otherwise there is nothing to ask. */
function nothingFree(memory, ids) {
  const retryAfterMs = shortestWait(memory, ids);
  if (retryAfterMs !== null) return { retryAfterMs };
  throw kino.error("unavailable", "no model available");
}

function openAiMessage({ role, content, toolCallId, toolCalls }) {
  const out = { role, content };
  if (toolCallId) out.tool_call_id = toolCallId;
  if (toolCalls?.length) {
    out.tool_calls = toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }));
  }
  return out;
}

/** `{ text, toolCalls }` of a completion, or null when it cannot be read or says nothing. */
function readAnswer(response) {
  let message;
  try {
    message = response.json().choices[0].message;
  } catch {
    return null;
  }
  const text = typeof message?.content === "string" ? message.content.trim() : "";
  const toolCalls = (Array.isArray(message?.tool_calls) ? message.tool_calls : [])
    .filter((c) => c?.function?.name)
    .map((c) => {
      const args = c.function.arguments ?? "{}";
      return { id: c.id ?? "", name: c.function.name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
    });
  return text || toolCalls.length ? { text, toolCalls } : null;
}

/** `Retry-After` in seconds, capped: the hold is persisted, and days of it would park a model for days. */
function retryAfter(header) {
  return /^\s*\d+\s*$/.test(header ?? "") ? Math.min(Number(header) * 1000, RATE_LIMIT_CAP_MS) : RATE_LIMIT_WAIT_MS;
}

// --- the model list ---

/** Ids of the models that qualify, kept for six hours; if refreshing fails, the last list stays. */
async function catalog(deadline) {
  const last = load("catalog");
  const ids = Array.isArray(last.ids) ? last.ids : [];
  // A negative age is a list saved with the clock ahead: it would look fresh until the clock caught up.
  const age = Date.now() - last.at;
  if (ids.length && age >= 0 && age < CATALOG_TTL_MS) return ids;
  const timeoutMs = Math.min(FETCH_MS, deadline - Date.now());
  if (timeoutMs <= 0) return ids;
  try {
    const r = await kino.fetch(BASE + "/models", { timeoutMs });
    const fresh = r.ok ? candidates(r.json()) : [];
    if (!fresh.length) return ids;
    save("catalog", { at: Date.now(), ids: fresh });
    return fresh;
  } catch {
    return ids;
  }
}

/** Free, with `tools` (the stream sends none, but it keeps out fronts that splice their own text in), and really chat. */
function candidates(json) {
  return (Array.isArray(json?.data) ? json.data : [])
    .filter((m) => {
      const price = m?.pricing?.prompt;
      return typeof m?.id === "string" && m.id.trim() !== ""
        && String(price ?? "").trim() !== "" && Number(price) === 0
        && Array.isArray(m.supported_parameters) && m.supported_parameters.includes("tools")
        && !DISCARD.test(`${m.name ?? ""} ${m.description ?? ""}`);
    })
    .map((m) => m.id);
}

// --- what worked on this device: { [modelId]: { e: successes, f: failures, h: on hold until } } ---

const success = (r) => ({ ...r, e: Math.min(r.e + 1, COUNT_CAP), h: 0 });
const failed = (r) => ({ ...r, f: Math.min(r.f + 1, COUNT_CAP), h: Date.now() + SERVER_WAIT_MS });
const rateLimited = (waitMs) => (r) => ({ ...r, h: Date.now() + waitMs });

/** Books the outcome of the `request` handed out just before (earlier ones were booked then). */
function bookTried(key, last) {
  if (!last?.model) return;
  book(key, last.model, (r) => {
    const undone = { ...r, e: Math.max(r.e - 1, 0) };
    if (last.status === 429) return rateLimited(Math.min(last.retryAfterMs ?? RATE_LIMIT_WAIT_MS, RATE_LIMIT_CAP_MS))(undone);
    return last.error === "empty" ? undone : failed(undone);
  });
}

/** Read and written at once: other copies of the plugin share this storage. */
function book(key, id, change) {
  const memory = load(key);
  memory[id] = change({ e: 0, f: 0, h: 0, ...memory[id] });
  save(key, memory);
}

/** The ids not on hold, best first; the sort is stable, so with no history the list's order stays. */
function order(memory, ids) {
  const score = (id) => (memory[id]?.e ?? 0) - 2 * (memory[id]?.f ?? 0);
  return ids.filter((id) => (memory[id]?.h ?? 0) <= Date.now()).sort((a, b) => score(b) - score(a));
}

/** How long until the first of `ids` is back; null when one is free now or there are none. */
function shortestWait(memory, ids) {
  const waits = ids.map((id) => (memory[id]?.h ?? 0) - Date.now());
  return !waits.length || waits.some((w) => w <= 0) ? null : Math.min(...waits);
}

function load(key) {
  try {
    const value = JSON.parse(kino.storage.get(key));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function save(key, value) {
  try {
    kino.storage.set(key, JSON.stringify(value));
  } catch {
    // A full storage only costs the ranking, never the answer.
  }
}
