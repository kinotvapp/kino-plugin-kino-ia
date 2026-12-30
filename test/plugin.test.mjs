import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { aiAnswer } from "../plugin.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const AUTO = "kilo-auto/free";

let now, store, calls, perModel, models;

Date.now = () => now;

const res = (status, body = "", headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers,
  text: () => body,
  json: () => JSON.parse(body),
});
const chat = (message) => res(200, JSON.stringify({ choices: [{ message }] }));
const model = (id, extra = {}) => ({ id, pricing: { prompt: "0" }, supported_parameters: ["tools"], ...extra });
const catalogOf = (...list) => res(200, JSON.stringify({ data: list }));

beforeEach(() => {
  now = 1_000_000;
  store = new Map();
  calls = [];
  perModel = {};
  models = catalogOf(...["a", "b", "c", "d", "e"].map((m) => model(m)));
  globalThis.kino = {
    storage: {
      get: (k) => store.get(k) ?? null,
      set: (k, v) => void store.set(k, String(v)),
    },
    error: (code, message) => Object.assign(new Error(message), { code }),
    fetch: async (url, options = {}) => {
      const body = options.body?.json;
      calls.push({ url, options, body });
      // A function reply may move the clock or throw.
      const reply = url.endsWith("/models") ? models : perModel[body.model] ?? chat({ content: "hi from " + body.model });
      return typeof reply === "function" ? reply() : reply;
    },
  };
});

const throws = (code) => () => { throw Object.assign(new Error(code), { code }); };
const user = { role: "user", content: "hi" };
const ask = (extra = {}) => aiAnswer({ messages: [user], from: "kino", live: false, timeoutMs: 45_000, tried: [], ...extra });
const tools = [{ name: "find", description: "finds", parameters: { type: "object" } }];
const askTools = (extra = {}) => ask({ tools, ...extra });
const asked = () => calls.filter((c) => c.body).map((c) => c.body.model);
const catalogFetches = () => calls.filter((c) => c.url.endsWith("/models")).length;
const memory = (from = "kino") => JSON.parse(store.get("memory:" + from) ?? "{}");
const failed = (id, extra = {}) => ({ model: id, error: "http", status: 500, ...extra });
/** The model a fresh ask hands out. */
const next = async (extra) => (await ask(extra)).model;

// --- the request handed out ---

test("hands out a streamed request for the first model, in OpenAI's shape", async () => {
  const r = await ask({ messages: [{ role: "system", content: "S" }, user] });
  assert.equal(r.format, "sse");
  assert.equal(r.pick, "choices.0.delta.content");
  assert.equal(r.model, "a");
  assert.equal(r.request.url, "https://api.kilo.ai/api/gateway/chat/completions");
  assert.equal(r.request.method, "POST");
  assert.deepEqual(r.request.headers, { "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(r.request.body), { model: "a", stream: true, messages: [{ role: "system", content: "S" }, user] });
});

test("tool turns are written as OpenAI writes them", async () => {
  const r = await ask({
    messages: [
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "find", arguments: "{}" }] },
      { role: "tool", content: "{\"r\":1}", toolCallId: "c1" },
    ],
  });
  assert.deepEqual(JSON.parse(r.request.body).messages, [
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "find", arguments: "{}" } }] },
    { role: "tool", content: "{\"r\":1}", tool_call_id: "c1" },
  ]);
});

test("live hands out the auto model twice without the list, then the ranked list", async () => {
  const tried = [];
  for (let i = 0; i < 2; i++) {
    const r = await ask({ live: true, tried });
    assert.equal(r.model, AUTO);
    tried.push({ model: r.model, error: "empty" });
  }
  assert.equal(catalogFetches(), 0);
  assert.equal(await next({ live: true, tried }), "a");
});

test("a non-live ask never uses a model twice", async () => {
  models = catalogOf(model(AUTO), model("a"));
  assert.equal(await next(), AUTO);
  assert.equal(await next({ tried: [{ model: AUTO, error: "empty" }] }), "a");
});

// --- booking ---

test("a request handed out counts as a success, and tried takes it back", async () => {
  await ask();
  assert.deepEqual(memory().a, { e: 1, f: 0, h: 0 });
  await ask({ tried: [failed("a")] });
  assert.deepEqual(memory().a, { e: 0, f: 1, h: now + 5 * MIN });
});

test("tried books the last entry only", async () => {
  await ask({ tried: [failed("c"), failed("a")] });
  assert.equal(memory().c, undefined);
  assert.equal(memory().a.f, 1);
});

test("an empty answer carries no penalty", async () => {
  await ask();
  assert.equal(await next({ tried: [{ model: "a", error: "empty" }] }), "b");
  assert.deepEqual(memory().a, { e: 0, f: 0, h: 0 });
});

test("a 429 puts the model on hold for ten minutes without counting against it", async () => {
  await ask();
  await ask({ tried: [failed("a", { status: 429 })] });
  assert.deepEqual(memory().a, { e: 0, f: 0, h: now + 10 * MIN });
});

test("a 429 with a Retry-After holds the model that long, one hour at most", async () => {
  await ask();
  await ask({ tried: [failed("a", { status: 429, retryAfterMs: 1000 })] });
  assert.equal(memory().a.h, now + 1000);
  await ask({ tried: [failed("b", { status: 429, retryAfterMs: 24 * HOUR })] });
  assert.equal(memory().b.h, now + HOUR);
});

test("a 5xx waits five minutes", async () => {
  await ask({ tried: [failed("a")] });
  now += 4 * MIN;
  assert.notEqual(await next(), "a");
  now += 2 * MIN;
  assert.equal(await next({ tried: ["b", "c", "d", "e"].map((m) => ({ model: m, error: "empty" })).concat({ error: "empty" }) }), "a");
});

test("the two memories never touch each other", async () => {
  await ask({ tried: [failed("a")] });
  const kinos = store.get("memory:kino");
  assert.equal(await next({ from: "plugin" }), "a");
  assert.equal(store.get("memory:kino"), kinos);
  assert.equal(memory("plugin").a.e, 1);
});

// --- ranking ---

test("the model that answered well is tried first next time, across calls", async () => {
  store.set("memory:kino", JSON.stringify({ c: { e: 1, f: 0, h: 0 } }));
  assert.equal(await next(), "c");
});

test("the one that failed moves down", async () => {
  models = catalogOf(model("a"), model("b"));
  store.set("memory:kino", JSON.stringify({ a: { e: 1, f: 1, h: 0 } }));
  assert.equal(await next(), "b");
});

test("counts are capped at 20", async () => {
  store.set("memory:kino", JSON.stringify({ a: { e: 20, f: 0, h: 0 }, b: { e: 0, f: 20, h: 0 } }));
  await ask();
  assert.equal(memory().a.e, 20);
  await ask({ tried: [failed("b")] });
  assert.equal(memory().b.f, 20);
});

test("unreadable storage counts as empty", async () => {
  store.set("memory:kino", "{this is not json");
  store.set("catalog", "null");
  assert.equal(await next(), "a");
});

test("storage that refuses to write does not bring the answer down", async () => {
  kino.storage.set = () => { throw kino.error("too_large", "full"); };
  assert.equal(await next(), "a");
});

// --- nobody free ---

test("everything on hold answers retryAfterMs until the first one is back", async () => {
  store.set("memory:kino", JSON.stringify(Object.fromEntries(["a", "b", "c", "d", "e"].map((m, i) => [m, { h: now + (i + 1) * 10_000 }]))));
  assert.deepEqual(await ask(), { retryAfterMs: 10_000 });
  assert.deepEqual(await askTools(), { retryAfterMs: 10_000 });
  assert.deepEqual(asked(), []);
});

test("with no catalog it throws unavailable", async () => {
  models = res(503);
  await assert.rejects(ask(), { code: "unavailable" });
  await assert.rejects(askTools(), { code: "unavailable" });
});

// --- the model list ---

test("only free chat models with tools get in, in the list's order", async () => {
  models = catalogOf(
    model("paid", { pricing: { prompt: "0.0000015" } }),
    model("no-price", { pricing: {} }),
    model("blank-price", { pricing: { prompt: "" } }),
    model("no-tools", { supported_parameters: ["temperature"] }),
    model("guard", { description: "A content safety classifier that flags unsafe prompts" }),
    model("router", { description: "Rotates through available free models" }),
    model("emb", { name: "Text Embeddings Small" }),
    model("decimals", { pricing: { prompt: "0.0000" } }),
    model("number", { pricing: { prompt: 0 } }),
  );
  await ask();
  assert.deepEqual(JSON.parse(store.get("catalog")).ids, ["decimals", "number"]);
});

test("a list with no data gives no model", async () => {
  models = res(200, "{}");
  await assert.rejects(ask(), { code: "unavailable" });
});

test("the list is kept for six hours", async () => {
  await ask();
  await ask();
  assert.equal(catalogFetches(), 1);
  now += 6 * HOUR + 1;
  await ask();
  assert.equal(catalogFetches(), 2);
});

test("a list saved with the clock ahead is fetched again", async () => {
  await ask();
  now -= HOUR;
  await ask();
  assert.equal(catalogFetches(), 2);
});

test("if refreshing the list fails the last one stays", async () => {
  await ask();
  for (const bad of [res(503), res(200, "{broken"), throws("network")]) {
    now += 6 * HOUR + 1;
    models = bad;
    assert.ok((await ask()).request);
  }
});

test("the list fetch never goes past timeoutMs", async () => {
  await ask({ timeoutMs: 12_000 });
  assert.equal(calls[0].options.timeoutMs, 12_000);
});

// --- tools ---

test("tools are sent through kino.fetch and tool calls are read", async () => {
  perModel.a = chat({
    content: null,
    tool_calls: [
      { id: "c1", type: "function", function: { name: "find", arguments: "{\"q\":\"x\"}" } },
      { id: "c2", function: {} },
    ],
  });
  const r = await askTools({ toolChoice: "auto" });
  assert.deepEqual(r, { text: "", model: "a", toolCalls: [{ id: "c1", name: "find", arguments: "{\"q\":\"x\"}" }] });
  const sent = calls.at(-1);
  assert.equal(sent.options.method, "POST");
  assert.equal(sent.options.timeoutMs, 8_000);
  assert.equal(sent.body.stream, undefined);
  assert.deepEqual(sent.body.messages, [user]);
  assert.deepEqual(sent.body.tools, [{ type: "function", function: tools[0] }]);
  assert.equal(sent.body.tool_choice, "auto");
  assert.equal(memory().a.e, 1);
});

test("a toolChoice naming a function is written as OpenAI writes it", async () => {
  await askTools({ toolChoice: { name: "find" } });
  assert.deepEqual(calls.at(-1).body.tool_choice, { type: "function", function: { name: "find" } });
});

test("a 429 is skipped at once, honouring Retry-After", async () => {
  perModel.a = res(429, "", { "retry-after": "30" });
  assert.equal((await askTools()).model, "b");
  assert.deepEqual(memory().a, { e: 0, f: 0, h: now + 30_000 });
});

test("a huge Retry-After is capped at one hour", async () => {
  perModel.a = res(429, "", { "retry-after": "999999" });
  await askTools();
  assert.equal(memory().a.h, now + HOUR);
});

test("a 500, a dropped connection and a slow model move on and are penalized", async () => {
  perModel.a = res(500);
  perModel.b = throws("network");
  perModel.c = throws("timeout");
  assert.equal((await askTools()).model, "d");
  for (const m of ["a", "b", "c"]) assert.deepEqual(memory()[m], { e: 0, f: 1, h: now + 5 * MIN });
});

test("an empty or unreadable answer moves on without a penalty", async () => {
  perModel.a = chat({ content: "  " });
  perModel.b = res(200, "not json");
  assert.equal((await askTools()).model, "c");
  assert.equal(memory().a, undefined);
  assert.equal(memory().b, undefined);
});

test("tries at most four models", async () => {
  for (const m of ["a", "b", "c", "d"]) perModel[m] = res(500);
  await assert.rejects(askTools(), { code: "unavailable" });
  assert.deepEqual(asked(), ["a", "b", "c", "d"]);
});

test("four 429s answer retryAfterMs", async () => {
  for (const m of ["a", "b", "c", "d"]) perModel[m] = res(429);
  assert.deepEqual(await askTools(), { retryAfterMs: 10 * MIN });
});

test("tool attempts stop at the deadline, and the one it cut short is not blamed", async () => {
  const slow = (ms) => () => { now += ms; return throws("timeout")(); };
  perModel.a = slow(8_000);
  perModel.b = slow(2_000);
  await assert.rejects(askTools({ timeoutMs: 10_000 }), { code: "unavailable" });
  assert.deepEqual(asked(), ["a", "b"]);
  assert.equal(calls.at(-1).options.timeoutMs, 2_000);
  assert.equal(memory().a.f, 1);
  assert.equal(memory().b, undefined);
});

test("no Authorization header anywhere", async () => {
  const r = await ask();
  await askTools();
  const headers = [r.request.headers, ...calls.map((c) => c.options.headers ?? {})];
  assert.ok(headers.every((h) => !Object.keys(h).some((k) => k.toLowerCase() === "authorization")));
});
