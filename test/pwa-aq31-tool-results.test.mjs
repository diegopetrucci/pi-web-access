import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, test } from "node:test";

import { resetRequestOperations } from "../request-budget.ts";
import { clearResults, storeResult } from "../storage.ts";
import registerRuntime from "../web-tools.ts";

const originalFetch = globalThis.fetch;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

async function profile() {
	const root = await mkdtemp(join(tmpdir(), "pi-web-access-aq31-"));
	await mkdir(join(root, "extensions", "pi-web-access"), { recursive: true });
	await writeFile(join(root, "extensions", "pi-web-access", "settings.json"), JSON.stringify({ exaApiKey: "test-key" }));
	process.env.PI_CODING_AGENT_DIR = root;
}

function runtime() {
	const fetch = globalThis.fetch;
	const tools = new Map();
	registerRuntime({ registerTool(d) { tools.set(d.name, d); }, on() {}, appendEntry() {}, sendMessage() {} }, { fetch });
	return tools;
}

const theme = { fg: (_c, t) => t, bold: (t) => t };
const rendered = (component) => component.render(200).join("\n");

function mockFetch({ results = [], searchFails = (body) => false } = {}) {
	globalThis.fetch = async (url, init) => {
		const target = String(url);
		if (target === "https://api.exa.ai/search") {
			if (searchFails(String(init?.body ?? ""))) return new Response("nope", { status: 500 });
			return new Response(JSON.stringify({ results }), { status: 200 });
		}
		if (target.includes("/failure")) return new Response("nope", { status: 500 });
		return new Response("page body", { status: 200, headers: { "content-type": "text/plain" } });
	};
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	clearResults();
	resetRequestOperations();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

test("error paths set isError", async () => {
	await profile();
	mockFetch({ searchFails: () => true });
	const tools = runtime();
	const run = (name, args) => tools.get(name).execute("c", args);
	assert.equal((await run("web_search", {})).isError, true);
	assert.equal((await run("fetch_content", {})).isError, true);
	assert.equal((await run("fetch_content", { url: "https://example.com/failure" })).isError, true);
	assert.equal((await run("fetch_content", { urls: ["https://example.com/failure", "https://example.org/failure"] })).isError, true);
	assert.equal((await run("web_search", { queries: ["a", "b"] })).isError, true);
	assert.equal((await run("get_search_content", { responseId: "missing", queryIndex: 0 })).isError, true);
	storeResult("s", { id: "s", type: "search", timestamp: Date.now(), queries: [{ query: "q", error: null, results: [{ title: "t", url: "https://e.com", snippet: "x".repeat(2000) }] }] });
	assert.equal((await run("get_search_content", { responseId: "s", queryIndex: 0, limit: 1 })).isError, true);
});

test("zero-result searches and partial successes are not errors", async () => {
	await profile();
	mockFetch({ results: [] });
	let tools = runtime();
	assert.equal((await tools.get("web_search").execute("c", { query: "none" })).isError, undefined);
	mockFetch({ searchFails: (body) => body.includes("bad") });
	tools = runtime();
	assert.equal((await tools.get("web_search").execute("c", { queries: ["good", "bad"] })).isError, undefined);
	const batch = await tools.get("fetch_content").execute("c", { urls: ["https://example.com/ok", "https://example.com/failure"] });
	assert.equal(batch.isError, undefined);
	assert.equal(batch.details.successful, 1);
});

test("empty queries array falls back to query in execute and renderCall", async () => {
	await profile();
	mockFetch({ results: [{ title: "T", url: "https://example.com/a" }] });
	const tools = runtime();
	const result = await tools.get("web_search").execute("c", { queries: [], query: "fallback" });
	assert.equal(result.isError, undefined);
	assert.deepEqual(result.details.queries, ["fallback"]);
	assert.match(rendered(tools.get("web_search").renderCall({ queries: [], query: "fallback" }, theme)), /fallback/);
});

test("sole stored query needs no selector; multi-query still does", async () => {
	await profile();
	const tools = runtime();
	const entry = (query) => ({ query, error: null, results: [{ title: query, url: "https://example.com/" + query, snippet: "snip" }] });
	storeResult("one", { id: "one", type: "search", timestamp: Date.now(), queries: [entry("alpha")] });
	storeResult("two", { id: "two", type: "search", timestamp: Date.now(), queries: [entry("alpha"), entry("beta")] });
	const ok = await tools.get("get_search_content").execute("c", { responseId: "one" });
	assert.equal(ok.isError, undefined);
	assert.equal(ok.details.query, "alpha");
	const bad = await tools.get("get_search_content").execute("c", { responseId: "two" });
	assert.equal(bad.isError, true);
	assert.equal(bad.details.error, "No query specified");
});
