/**
 * Tests for the web tools' logic (extensions/lib/web/*.ts). Tavily is replaced
 * by a fake fetch that records requests; everything else is the real code that
 * extensions/web.ts calls.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  TavilyError,
  WebConfigError,
  createTavilyClient,
  resolveTavilyKey,
  saveTavilyKey,
  tavilyKeyFile,
} from "../extensions/lib/web/tavily.ts";
import { runFetch, runSearch, runVerify, runWatch, watchName, WebInputError } from "../extensions/lib/web/tools.ts";

const KEY = "tvly-test";

const result = (n, over = {}) => ({
  title: `Title ${n}`,
  url: `https://site${n}.example/page${n}`,
  content: `Content ${n} `.repeat(60),
  score: 0.9 - n / 100,
  ...over,
});

function fakeTavily(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const endpoint = new URL(url).pathname.slice(1);
    const body = JSON.parse(init.body);
    calls.push({ endpoint, body, headers: init.headers });
    const handler = routes[endpoint];
    if (!handler) throw new Error(`unexpected endpoint ${endpoint}`);
    const out = await handler(body, calls.filter((c) => c.endpoint === endpoint).length - 1);
    const status = out?.__status ?? 200;
    const payload = out?.__status ? out.body : out;
    return { ok: status < 300, status, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
  return { client: createTavilyClient({ fetch, apiKey: KEY }), calls };
}

const searchRoute = (results = [result(1), result(2)], extra = {}) => ({
  search: (body) => ({ query: body.query, results, ...extra }),
});

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sp-web-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe("Tavily key", () => {
  it("prefers TAVILY_API_KEY", () => {
    assert.equal(resolveTavilyKey({ TAVILY_API_KEY: " tvly-env " }, join(dir, "none.env")), "tvly-env");
  });

  it("falls back to the key file", () => {
    const file = tavilyKeyFile(dir);
    mkdirSync(join(dir, "superpowers"), { recursive: true });
    writeFileSync(file, "# c\nTAVILY_API_KEY='tvly-file'\n");
    assert.equal(resolveTavilyKey({}, file), "tvly-file");
  });

  it("explains how to configure it when missing", () => {
    assert.throws(() => resolveTavilyKey({}, join(dir, "none.env")), (e) =>
      e instanceof WebConfigError && /\/web-key/.test(e.message) && /TAVILY_API_KEY/.test(e.message));
  });

  it("saveTavilyKey writes a private file the resolver reads back", () => {
    const file = tavilyKeyFile(dir);
    saveTavilyKey(file, "tvly-saved");
    assert.equal(resolveTavilyKey({}, file), "tvly-saved");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "superpowers")).mode & 0o777, 0o700);
  });

  it("an empty quoted key in the file is a configuration error, not an empty Bearer token", () => {
    const file = tavilyKeyFile(dir);
    mkdirSync(join(dir, "superpowers"), { recursive: true });
    for (const v of ['""', "''", '"  "']) {
      writeFileSync(file, `TAVILY_API_KEY=${v}\n`);
      assert.throws(() => resolveTavilyKey({}, file), WebConfigError, v);
    }
    writeFileSync(file, `TAVILY_API_KEY=""\nTAVILY_API_KEY="tvly-second"\n`);
    assert.equal(resolveTavilyKey({}, file), "tvly-second");
  });

  it("saveTavilyKey replaces an existing, looser file atomically (temp file + rename)", () => {
    const file = tavilyKeyFile(dir);
    mkdirSync(join(dir, "superpowers"), { recursive: true });
    writeFileSync(file, "TAVILY_API_KEY=tvly-old\n", { mode: 0o644 });
    const before = statSync(file).ino;
    saveTavilyKey(file, "tvly-rotated");
    assert.notEqual(statSync(file).ino, before, "the key must land in a new file, never in the old 0644 one");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(resolveTavilyKey({}, file), "tvly-rotated");
    assert.deepEqual(readdirSync(join(dir, "superpowers")), ["tavily.env"]);
  });

  it("rejects keys that are not Tavily keys", () => {
    assert.throws(() => saveTavilyKey(tavilyKeyFile(dir), "sk-something"), WebConfigError);
  });
});

describe("Tavily client", () => {
  it("authenticates with a Bearer token", async () => {
    const { client, calls } = fakeTavily(searchRoute());
    await client.search({ query: "q" });
    assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
  });

  const rawClient = (respond) =>
    createTavilyClient({ apiKey: KEY, fetch: async () => respond() });
  const okText = (text) => ({ ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text });

  for (const [label, body] of [["HTML", "<html><body>Captive portal</body></html>"], ["empty", ""], ["null", "null"], ["a JSON array", "[1,2]"], ["a JSON string", '"hi"']]) {
    it(`a 200 with ${label} body raises a TavilyError naming the endpoint and quoting the body`, async () => {
      const client = rawClient(() => okText(body));
      await assert.rejects(client.search({ query: "q" }), (e) =>
        e instanceof TavilyError && e.status === 200 && e.message === `Tavily search returned an invalid response (HTTP 200): ${body.slice(0, 200)}` && !/API error/.test(e.message));
    });
  }

  it("a 200 whose body cannot be read is not reported as an API error", async () => {
    const client = rawClient(() => ({ ok: true, status: 200, text: async () => { throw new Error("socket hang up"); } }));
    await assert.rejects(client.search({ query: "q" }), (e) =>
      e instanceof TavilyError && e.status === 200 && e.message === "Tavily search request failed while reading the response (HTTP 200): socket hang up");
  });

  it("quotes at most the first 200 characters of an invalid body", async () => {
    const body = "<html>" + "x".repeat(500);
    const client = rawClient(() => okText(body));
    await assert.rejects(client.extract({ urls: ["u"] }), (e) =>
      e instanceof TavilyError && /Tavily extract/.test(e.message) && e.message.includes(body.slice(0, 200)) && !e.message.includes(body.slice(0, 201)));
  });

  it("a failed body read is a TavilyError naming the endpoint", async () => {
    const client = rawClient(() => ({ ok: true, status: 200, json: async () => { throw new Error("timeout"); }, text: async () => { throw new Error("timeout"); } }));
    await assert.rejects(client.search({ query: "q" }), (e) => e instanceof TavilyError && /Tavily search/.test(e.message) && /timeout/.test(e.message));
  });

  it("turns HTTP errors into TavilyError with status and message", async () => {
    const { client } = fakeTavily({ search: () => ({ __status: 401, body: { detail: { error: "Unauthorized: missing or invalid API key." } } }) });
    await assert.rejects(client.search({ query: "q" }), (e) => e instanceof TavilyError && e.status === 401 && /invalid API key/.test(e.message));
  });
});

describe("web_search", () => {
  it("maps defaults", async () => {
    const { client, calls } = fakeTavily(searchRoute());
    await runSearch(client, { query: "rust async" });
    assert.deepEqual(calls[0].body, { query: "rust async", search_depth: "basic", max_results: 5, topic: "general", include_answer: false });
  });

  it("maps every option", async () => {
    const { client, calls } = fakeTavily(searchRoute());
    await runSearch(client, {
      query: "q", depth: "advanced", max_results: 10, include_answer: true, topic: "news", since: "week",
      include_domains: ["a.com"], exclude_domains: ["b.com"],
    });
    assert.deepEqual(calls[0].body, {
      query: "q", search_depth: "advanced", max_results: 10, topic: "news", include_answer: true,
      time_range: "week", include_domains: ["a.com"], exclude_domains: ["b.com"],
    });
  });

  it("formats title, url, score and a snippet capped by max_chars (default 300)", async () => {
    const { client } = fakeTavily(searchRoute(undefined, { answer: "Forty-two." }));
    const { text, details } = await runSearch(client, { query: "q", include_answer: true });
    assert.match(text, /\*\*Answer:\*\* Forty-two\./);
    assert.match(text, /\[Title 1\]\(https:\/\/site1\.example\/page1\) — score 0\.89/);
    const snippet = text.split("\n").find((l) => l.includes("Content 1"));
    assert.ok(snippet.trim().length <= 301);
    assert.equal(details.results.length, 2);
    assert.equal(details.results[0].url, "https://site1.example/page1");
  });

  it("max_chars 0 hides snippets", async () => {
    const { client } = fakeTavily(searchRoute());
    const { text } = await runSearch(client, { query: "q", max_chars: 0 });
    assert.doesNotMatch(text, /Content 1/);
    assert.ok(!text.split("\n").some((l) => l.startsWith("   ")), "no snippet lines at all");
  });

  it("several queries run in parallel, merge by url and show domain consensus", async () => {
    const shared = result(5, { url: "https://consensus.example/x" });
    const { client, calls } = fakeTavily({
      search: (body) => ({ results: body.query === "q1" ? [result(1), shared] : [result(2), shared] }),
    });
    const { text, details } = await runSearch(client, { queries: ["q1", "q2"] });
    assert.deepEqual(calls.map((c) => c.body.query).sort(), ["q1", "q2"]);
    assert.equal(text.split("https://consensus.example/x").length - 1, 1, "merged url listed once");
    assert.match(text, /found by: q1, q2/);
    assert.equal(details.results.length, 3);
    const consensus = text.slice(text.indexOf("Domain consensus"));
    assert.ok(consensus.indexOf("consensus.example — 2/2") < consensus.indexOf("site1.example"), text);
  });

  it("extract_top also extracts the top results' full text", async () => {
    const { client, calls } = fakeTavily({
      ...searchRoute([result(1), result(2), result(3)]),
      extract: (body) => ({ results: body.urls.map((u) => ({ url: u, raw_content: `FULL ${u}` })), failed_results: [] }),
    });
    const { text, details } = await runSearch(client, { query: "q", extract_top: 2, depth: "advanced" });
    const ex = calls.find((c) => c.endpoint === "extract").body;
    assert.deepEqual(ex.urls, ["https://site1.example/page1", "https://site2.example/page2"]);
    assert.equal(ex.extract_depth, "advanced");
    assert.match(text, /FULL https:\/\/site1\.example\/page1/);
    assert.equal(details.extracted.length, 2);
  });

  it("rejects missing or too many queries", async () => {
    const { client, calls } = fakeTavily(searchRoute());
    await assert.rejects(runSearch(client, {}), WebInputError);
    await assert.rejects(runSearch(client, { queries: ["a", "b", "c", "d", "e", "f"] }), WebInputError);
    await assert.rejects(runSearch(client, { query: "   " }), WebInputError);
    assert.equal(calls.length, 0);
  });
});

describe("web_fetch", () => {
  it("passes urls and intent (Tavily rerank query), caps pages, lists failures", async () => {
    const long = "x".repeat(10_000);
    const { client, calls } = fakeTavily({
      extract: () => ({
        results: [{ url: "https://a.example", raw_content: `API docs here ${long}` }],
        failed_results: [{ url: "https://b.example", error: "timeout" }],
      }),
    });
    const { text, details } = await runFetch(client, { urls: ["https://a.example", "https://b.example"], intent: "API docs" });
    assert.deepEqual(calls[0].body.urls, ["https://a.example", "https://b.example"]);
    assert.equal(calls[0].body.query, "API docs");
    assert.match(text, /API docs here/);
    assert.ok(text.length < 6000, "page capped at max_chars (default 4000)");
    assert.match(text, /https:\/\/b\.example — timeout/);
    assert.deepEqual(details.failed, [{ url: "https://b.example", error: "timeout" }]);
  });

  it("requires urls", async () => {
    const { client } = fakeTavily({});
    await assert.rejects(runFetch(client, { urls: [] }), WebInputError);
  });
});

describe("web_verify", () => {
  it("searches each side with an evidence summary", async () => {
    const { client, calls } = fakeTavily({
      search: (body) => ({ results: [result(body.query === "claim A" ? 1 : 2)], answer: `about ${body.query}` }),
    });
    const { text } = await runVerify(client, { claim: "claim A", counter: "counter B" });
    assert.deepEqual(calls.map((c) => c.body.query), ["claim A", "counter B"]);
    assert.ok(calls.every((c) => c.body.include_answer === true));
    assert.match(text, /Claim: claim A[\s\S]*about claim A[\s\S]*Counter: counter B[\s\S]*about counter B/);
  });
});

describe("web_watch", () => {
  const now = (iso) => () => new Date(iso);

  it("records a baseline, then reports only unseen sources", async () => {
    const stateDir = join(dir, "watch");
    let t = fakeTavily(searchRoute([result(1), result(2)]));
    const first = await runWatch(t.client, { query: "topic", name: "w1" }, { stateDir, now: now("2026-01-01T00:00:00Z") });
    assert.match(first.text, /baseline — 2 sources/);
    assert.ok(existsSync(join(stateDir, "w1.json")));

    t = fakeTavily(searchRoute([result(2), result(3)]));
    const second = await runWatch(t.client, { query: "topic", name: "w1" }, { stateDir, now: now("2026-01-02T00:00:00Z") });
    assert.match(second.text, /1 new source since 2026-01-01/);
    assert.match(second.text, /site3\.example/);
    assert.doesNotMatch(second.text, /site2\.example/);

    t = fakeTavily(searchRoute([result(1), result(3)]));
    const third = await runWatch(t.client, { query: "topic", name: "w1" }, { stateDir, now: now("2026-01-03T00:00:00Z") });
    assert.match(third.text, /No new sources/);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(stateDir, "w1.json"), "utf8")).seen).sort(), [
      "https://site1.example/page1", "https://site2.example/page2", "https://site3.example/page3",
    ]);
  });

  it("derives a safe name from the query and rejects unsafe ones", async () => {
    const stateDir = join(dir, "watch");
    const t = fakeTavily(searchRoute());
    const { details } = await runWatch(t.client, { query: "AI Act / news!" }, { stateDir, now: () => new Date() });
    assert.match(details.name, /^ai-act-news-[0-9a-f]{8}$/);
    assert.ok(existsSync(join(stateDir, `${details.name}.json`)));
    await assert.rejects(runWatch(t.client, { query: "x", name: "../evil" }, { stateDir, now: () => new Date() }), WebInputError);
  });

  it("derived names carry a hash of the normalised query, so different queries never share a baseline", () => {
    const names = ["Новости Молдовы", "日本のニュース", "x".repeat(70) + " one", "x".repeat(70) + " two"].map((q) => watchName(q));
    assert.equal(new Set(names).size, names.length, names.join(" "));
    for (const n of names) assert.match(n, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    assert.match(names[0], /^watch-[0-9a-f]{8}$/);
    // The same query, differently spaced or cased, keeps its name.
    assert.equal(watchName("  AI   act news "), watchName("ai act NEWS"));
    // An explicit name is used as given.
    assert.equal(watchName("anything", "mine"), "mine");
  });

  for (const [label, content] of [["truncated JSON", '{"name":"w","query":"topic","seen":{"https://a'], ["{}", "{}"], ["seen missing", '{"name":"w","query":"topic","lastRun":"x"}'], ["an array", "[]"]]) {
    it(`moves a state file holding ${label} aside and says so, instead of re-baselining silently or throwing`, async () => {
      const stateDir = join(dir, "watch");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "w.json"), content);
      const t = fakeTavily(searchRoute([result(1)]));
      const out = await runWatch(t.client, { query: "topic", name: "w" }, { stateDir, now: now("2026-01-02T03:04:05Z") });
      assert.equal(out.details.baseline, true);
      const aside = "w.json.corrupt-2026-01-02T03-04-05.000Z";
      assert.equal(readFileSync(join(stateDir, aside), "utf8"), content);
      assert.match(out.text, /could not be read/i);
      assert.ok(out.text.includes(aside), out.text);
      assert.equal(JSON.parse(readFileSync(join(stateDir, "w.json"), "utf8")).query, "topic");
    });
  }

  it("treats only a missing file as a first run; other read errors are raised", async () => {
    const stateDir = join(dir, "watch");
    mkdirSync(join(stateDir, "w.json"), { recursive: true }); // EISDIR
    const t = fakeTavily(searchRoute([result(1)]));
    await assert.rejects(runWatch(t.client, { query: "topic", name: "w" }, { stateDir, now: () => new Date() }), /w\.json/);
    assert.equal(t.calls.length, 0);
  });

  it("writes the state atomically and leaves no temp file behind", async () => {
    const stateDir = join(dir, "watch");
    const t = fakeTavily(searchRoute([result(1)]));
    await runWatch(t.client, { query: "topic", name: "w" }, { stateDir, now: () => new Date() });
    // A pre-existing, longer file must be replaced whole, not overwritten in place.
    const file = join(stateDir, "w.json");
    const padded = JSON.parse(readFileSync(file, "utf8"));
    padded.seen = { ...padded.seen, ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`https://old${i}`, "x"])) };
    writeFileSync(file, JSON.stringify(padded, null, 2) + " ".repeat(5000));
    const inode = statSync(file).ino;
    await runWatch(t.client, { query: "topic", name: "w" }, { stateDir, now: () => new Date() });
    assert.notEqual(statSync(file).ino, inode, "state must be written to a new file and renamed into place");
    assert.ok(JSON.parse(readFileSync(file, "utf8")).seen["https://old49"]);
    assert.ok(!readFileSync(file, "utf8").endsWith(" "));
    assert.deepEqual(readdirSync(stateDir), ["w.json"]);
  });

  it("migrates a legacy derived-name file holding the same query and runs a normal follow-up", async () => {
    const stateDir = join(dir, "watch");
    mkdirSync(stateDir, { recursive: true });
    const legacy = { name: "ai-act-news", query: "AI Act news", created: "2026-01-01T00:00:00.000Z", lastRun: "2026-01-01T00:00:00.000Z", seen: { "https://site1.example/page1": "2026-01-01T00:00:00.000Z" } };
    writeFileSync(join(stateDir, "ai-act-news.json"), JSON.stringify(legacy));
    const t = fakeTavily(searchRoute([result(1), result(2)]));
    const out = await runWatch(t.client, { query: "AI Act news" }, { stateDir, now: now("2026-01-02T00:00:00Z") });
    assert.equal(out.details.baseline, false);
    assert.match(out.text, /1 new source since 2026-01-01/);
    assert.match(out.text, /site2\.example/);
    assert.ok(!existsSync(join(stateDir, "ai-act-news.json")));
    const stored = JSON.parse(readFileSync(join(stateDir, `${watchName("AI Act news")}.json`), "utf8"));
    assert.deepEqual(Object.keys(stored.seen).sort(), ["https://site1.example/page1", "https://site2.example/page2"]);
    assert.equal(stored.created, "2026-01-01T00:00:00.000Z");
  });

  it("leaves a legacy derived-name file holding a different query untouched and records a baseline", async () => {
    const stateDir = join(dir, "watch");
    mkdirSync(stateDir, { recursive: true });
    const content = JSON.stringify({ name: "watch", query: "Новости Молдовы", created: "x", lastRun: "x", seen: { "https://a": "x" } });
    writeFileSync(join(stateDir, "watch.json"), content);
    const t = fakeTavily(searchRoute([result(1)]));
    const out = await runWatch(t.client, { query: "日本のニュース" }, { stateDir, now: () => new Date() });
    assert.equal(out.details.baseline, true);
    assert.equal(readFileSync(join(stateDir, "watch.json"), "utf8"), content);
  });

  it("concurrent calls with the same name are serialised, so every URL lands in seen", async () => {
    const stateDir = join(dir, "watch");
    let n = 0;
    const t = fakeTavily({ search: async () => { const i = ++n; await new Promise((r) => setTimeout(r, i === 1 ? 30 : 0)); return { results: [result(i)] }; } });
    const env = { stateDir, now: () => new Date() };
    const [a, b] = await Promise.all([runWatch(t.client, { query: "topic", name: "w" }, env), runWatch(t.client, { query: "topic", name: "w" }, env)]);
    assert.equal(a.details.baseline, true);
    assert.equal(b.details.baseline, false);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(stateDir, "w.json"), "utf8")).seen).sort(), ["https://site1.example/page1", "https://site2.example/page2"]);
  });

  it("a failed call does not block later calls on the same watch", async () => {
    const stateDir = join(dir, "watch");
    let n = 0;
    const t = fakeTavily({ search: () => (++n === 1 ? { __status: 500, body: { error: "boom" } } : { results: [result(1)] }) });
    const env = { stateDir, now: () => new Date() };
    const [a, b] = await Promise.allSettled([runWatch(t.client, { query: "topic", name: "w" }, env), runWatch(t.client, { query: "topic", name: "w" }, env)]);
    assert.equal(a.status, "rejected");
    assert.equal(b.status, "fulfilled");
  });

  it("a corrupt state file that cannot be moved aside fails before any Tavily call, naming the file", async () => {
    const stateDir = join(dir, "watch");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "w.json"), "{ broken");
    chmodSync(stateDir, 0o555);
    try {
      const t = fakeTavily(searchRoute([result(1)]));
      await assert.rejects(runWatch(t.client, { query: "topic", name: "w" }, { stateDir, now: () => new Date() }), /w\.json/);
      assert.equal(t.calls.length, 0, "no credits may be spent when the corrupt file cannot be moved");
    } finally {
      chmodSync(stateDir, 0o755);
    }
  });

  it("a call still waiting in the queue honours its abort signal and leaves the queue healthy", async () => {
    const stateDir = join(dir, "watch");
    let release;
    const gate = new Promise((r) => (release = r));
    let n = 0;
    const t = fakeTavily({ search: async () => { const i = ++n; if (i === 1) await gate; return { results: [result(i)] }; } });
    const env = { stateDir, now: () => new Date() };
    const first = runWatch(t.client, { query: "topic", name: "w" }, env);
    const ac = new AbortController();
    const waiting = runWatch(t.client, { query: "topic", name: "w" }, env, ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await assert.rejects(waiting, (err) => err.name === "AbortError");
    release();
    assert.equal((await first).details.baseline, true);
    assert.equal(t.calls.length, 1, "the aborted call must not run");
    const later = await runWatch(t.client, { query: "topic", name: "w" }, env);
    assert.equal(later.details.baseline, false);
    assert.equal(t.calls.length, 2);
  });

  it("a different query under an existing name starts a fresh baseline and says so", async () => {
    const stateDir = join(dir, "watch");
    let t = fakeTavily(searchRoute([result(1)]));
    await runWatch(t.client, { query: "first topic", name: "shared" }, { stateDir, now: now("2026-01-01T00:00:00Z") });
    t = fakeTavily(searchRoute([result(1), result(2)]));
    const out = await runWatch(t.client, { query: "second topic", name: "shared" }, { stateDir, now: now("2026-01-02T00:00:00Z") });
    assert.equal(out.details.baseline, true);
    assert.match(out.text, /query changed/i);
    assert.match(out.text, /first topic/);
    assert.match(out.text, /baseline — 2 sources/);
    const stored = JSON.parse(readFileSync(join(stateDir, "shared.json"), "utf8"));
    assert.equal(stored.query, "second topic");
    assert.deepEqual(Object.keys(stored.seen).sort(), ["https://site1.example/page1", "https://site2.example/page2"]);
    assert.equal(stored.created, "2026-01-02T00:00:00.000Z");
    const aside = "shared.json.query-changed-2026-01-02T00-00-00.000Z";
    assert.equal(JSON.parse(readFileSync(join(stateDir, aside), "utf8")).query, "first topic");
    assert.ok(out.text.includes(aside), out.text);
  });
});
