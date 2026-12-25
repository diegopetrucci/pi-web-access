import assert from "node:assert/strict";
import { profile } from "../test-support/profile.mjs";
import { beforeEach, test } from "node:test";

import { storeResult } from "../storage.ts";
import { runtime } from "../test-support/runtime.mjs";

beforeEach(() => profile({ exaApiKey: "test-key" }));

const theme = { fg: (_c, t) => t, bold: (t) => t };
const rendered = (component) => component.render(200).join("\n");

function mockFetch({ results = [], searchFails = () => false } = {}) {
	return async (url, init) => {
		const target = String(url);
		if (target === "https://api.exa.ai/search") {
			if (searchFails(String(init?.body ?? ""))) return new Response("nope", { status: 500 });
			return new Response(JSON.stringify({ results }), { status: 200 });
		}
		if (target.includes("/failure")) return new Response("nope", { status: 500 });
		return new Response("page body", { status: 200, headers: { "content-type": "text/plain" } });
	};
}

test("error paths set isError", async () => {
	const { tools } = runtime(mockFetch({ searchFails: () => true }));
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
	const empty = runtime(mockFetch());
	assert.equal((await empty.tools.get("web_search").execute("c", { query: "none" })).isError, undefined);
	const { tools } = runtime(mockFetch({ searchFails: (body) => body.includes("bad") }));
	assert.equal((await tools.get("web_search").execute("c", { queries: ["good", "bad"] })).isError, undefined);
	const batch = await tools.get("fetch_content").execute("c", { urls: ["https://example.com/ok", "https://example.com/failure"] });
	assert.equal(batch.isError, undefined);
	assert.equal(batch.details.successful, 1);
});

test("empty queries array falls back to query in execute and renderCall", async () => {
	const { tools } = runtime(mockFetch({ results: [{ title: "T", url: "https://example.com/a" }] }));
	const result = await tools.get("web_search").execute("c", { queries: [], query: "fallback" });
	assert.equal(result.isError, undefined);
	assert.deepEqual(result.details.queries, ["fallback"]);
	assert.match(rendered(tools.get("web_search").renderCall({ queries: [], query: "fallback" }, theme)), /fallback/);
});

test("sole stored query needs no selector; multi-query still does", async () => {
	const { tools } = runtime();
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

test("continuation hints point to the first retrievable material in a mixed batch", async () => {
	const { tools } = runtime(mockFetch({ searchFails: body => body.includes("bad"), results: [
		{ title: "Good", url: "https://example.com/ok", text: "omitted passage" },
	] }));
	for (const [name, args, indexKey, expected] of [
		["fetch_content", { urls: ["https://example.com/failure", "https://example.com/ok"] }, "urlIndex", /page body/],
		["web_search", { queries: ["bad", "good"] }, "queryIndex", /omitted passage/],
	]) {
		const batch = await tools.get(name).execute("c", args);
		const index = Number(batch.content[0].text.match(new RegExp(indexKey + ":(\\d+)"))[1]);
		assert.equal(index, 1);
		const page = await tools.get("get_search_content").execute("c", { responseId: batch.details.responseId, [indexKey]: index });
		assert.match(page.content[0].text, expected);
	}
});

test("collapsed web_search distinguishes all failed queries from zero results", async () => {
	const tool = runtime(mockFetch({ searchFails: body => body.includes("bad") })).tools.get("web_search");
	const colored = { ...theme, fg: (color, t) => color + " " + t };
	const summary = async query => rendered(tool.renderResult(await tool.execute("c", { query }), { expanded: false }, colored));
	assert.match(await summary("bad"), /error .*failed/i);
	assert.match(await summary("empty"), /success 0 sources/);
});

test("when a later summary overflows, the hint retrieves its missing results", async () => {
	const { tools } = runtime(async (_url, init) => {
		const { query } = JSON.parse(init.body);
		const results = query === "small" ? [{ url: "https://example.com/visible" }]
			: Array.from({ length: 10 }, (_, i) => ({ title: "Long " + i, url: "https://example.com/" + i + "a".repeat(1950) }));
		return Response.json({ results });
	});
	const batch = await tools.get("web_search").execute("c", { queries: ["small", "large"], numResults: 10 });
	assert.equal(batch.details.truncated, true);
	assert.doesNotMatch(batch.content[0].text, /Long 9/);
	const queryIndex = Number(batch.content[0].text.match(/queryIndex:(\d+)/)[1]);
	const page = await tools.get("get_search_content").execute("c", { responseId: batch.details.responseId, queryIndex });
	assert.equal(page.details.query, "large");
	assert.ok(page.details.nextOffset);
});

async function assertFirstCitationRetrievable(padding, trailingResults) {
	const { tools } = runtime(async (_url, init) => {
		const { query } = JSON.parse(init.body);
		const results = query === "last" ? trailingResults : Array.from({ length: 8 }, (_, i) => ({
			title: `T${i}`, url: `https://example.com/${i}${"x".repeat(padding)}END${i}`,
		}));
		return Response.json({ results });
	});
	const batch = await tools.get("web_search").execute("c", { queries: ["first", "last"], numResults: 10 });
	assert.equal(batch.details.truncated, true);
	assert.doesNotMatch(batch.content[0].text, /END7/);
	assert.match(batch.content[0].text, /queryIndex:0/);
	const page = await tools.get("get_search_content").execute("c", {
		responseId: batch.details.responseId, queryIndex: 0, offset: 12000,
	});
	assert.match(page.content[0].text, /END7/);
	return batch.details.originalChars;
}

test("an empty trailing query cannot strand a citation cut from the preceding summary", async () => {
	assert.ok(await assertFirstCitationRetrievable(1961, []) > 16_000);
});

test("a hint for a later snippet must account for the citation it displaces", async () => {
	const length = await assertFirstCitationRetrievable(1954, [{ title: "B", url: "https://example.com/b", text: "hidden" }]);
	assert.ok(length <= 16_000);
});
