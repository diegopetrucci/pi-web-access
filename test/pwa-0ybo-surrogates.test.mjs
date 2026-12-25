import assert from "node:assert/strict";
import { profile, setSettings } from "../test-support/profile.mjs";
import { test } from "node:test";

import { storeResult } from "../storage.ts";
import { runtime } from "../test-support/runtime.mjs";

async function setup(body = "", results = []) {
	await profile({ exaApiKey: "test-key" });
	const fetch = async (url) => String(url) === "https://api.exa.ai/search"
		? Response.json({ results })
		: new Response(body, { headers: { "content-type": "text/plain" } });
	return runtime(fetch).tools;
}

const emojiBody = (pad) => "x".repeat(pad) + "😀".repeat(8000);
const bodyOf = (text) => text.replace(/\n*\[(More|Showing)[^\]]*\]\s*$/, "");

test("fetch_content first page and continuation pages keep surrogate pairs whole", async () => {
	for (const pad of [0, 1]) {
		const content = emojiBody(pad);
		const tools = await setup(content);
		const first = await tools.get("fetch_content").execute("c", { url: "https://example.com/p" + pad });
		const text = first.content[0].text;
		assert.ok(text.isWellFormed());
		assert.ok(text.length <= 12000);
		const responseId = first.details.responseId;
		const urlIndex = 0;
		let assembled = bodyOf(text);
		let next = Number([...text.matchAll(/offset:(\d+)/g)].pop()?.[1]);
		assert.equal(assembled.length, next);
		for (let guard = 0; guard < 50 && next < content.length; guard += 1) {
			const page = await tools.get("get_search_content").execute("c", { responseId, urlIndex, offset: next, limit: 512 });
			const pageText = page.content[0].text;
			assert.ok(pageText.isWellFormed());
			const end = page.details.nextOffset ?? content.length;
			assert.ok(end - next <= 512);
			assert.ok(end > next);
			assert.equal(page.details.returnedChars, end - next);
			assembled += bodyOf(pageText).slice(-page.details.returnedChars);
			next = end;
		}
		assert.equal(assembled, content);
	}
});

test("provider title truncation keeps surrogate pairs whole", async () => {
	const tools = await setup("", [{ title: "T" + "😀".repeat(9000), url: "https://example.com/a" }]);
	const result = await tools.get("web_search").execute("c", { query: "q" });
	assert.equal(result.details.successfulQueries, 1);
	assert.match(result.content[0].text, /T😀/);
	assert.ok(result.content[0].text.isWellFormed());
});

test("the aggregate search summary really reaches its cap without splitting a pair", async () => {
	const results = Array.from({ length: 10 }, (_, index) => ({
		title: "Item " + index + "😀".repeat(245),
		url: "https://example.com/" + index + "a".repeat(1950),
	}));
	const tools = await setup("", results);
	const result = await tools.get("web_search").execute("c", { query: "q", numResults: 10 });
	assert.equal(result.details.totalResults, 10);
	assert.equal(result.details.truncated, true);
	assert.ok(result.details.originalChars > 16000);
	assert.match(result.content[0].text, /Item 0😀/);
	assert.match(result.content[0].text, /Truncated; get_search_content/);
	assert.ok(result.content[0].text.length <= 16000);
	assert.ok(result.content[0].text.isWellFormed());
});

test("offsets inside a pair are invalid and matching uses original source indices", async () => {
	const tools = await setup();
	const content = "😀" + "İ".repeat(500) + "NEEDLE [a+b]";
	storeResult("s", { id: "s", type: "fetch", timestamp: Date.now(), urls: [{ url: "https://example.com/s", title: "", content, error: null }] });
	const get = args => tools.get("get_search_content").execute("c", { responseId: "s", ...args });
	assert.equal((await get({ offset: 1 })).details.error, "Invalid offset");
	const match = await get({ findText: "needle [a+b]" });
	assert.equal(match.details.matchCount, 1);
	assert.ok(match.content[0].text.includes("NEEDLE [a+b]"));
});

test("a continuation offset growing by a digit still fills the page", async () => {
	const tools = await setup();
	const content = "a".repeat(150000);
	storeResult("abcdef", { id: "abcdef", type: "fetch", timestamp: Date.now(), urls: [{ url: "https://example.com/s", title: "", content, error: null }] });
	for (const offset of [88072, 88073, 88074]) {
		const page = await tools.get("get_search_content").execute("c", { responseId: "abcdef", offset });
		assert.ok(page.details.returnedChars > 11900);
		assert.equal(page.details.nextOffset, offset + page.details.returnedChars);
		assert.ok(page.content[0].text.endsWith("offset:" + page.details.nextOffset + "})]"));
		assert.ok(page.content[0].text.length <= 12000);
	}
});

test("findText excerpt edges do not split a surrogate pair", async () => {
	const tools = await setup();
	for (let pad = 0; pad < 3; pad += 1) {
		const content = "😀".repeat(300 + pad) + "x".repeat(pad) + "NEEDLE" + "😀".repeat(300 + pad) + "y".repeat(pad);
		storeResult("f" + pad, { id: "f" + pad, type: "fetch", timestamp: Date.now(), urls: [{ url: "https://example.com/f", title: "", content, error: null }] });
		const result = await tools.get("get_search_content").execute("c", { responseId: "f" + pad, urlIndex: 0, findText: "needle" });
		assert.match(result.content[0].text, /NEEDLE/);
		assert.ok(result.content[0].text.isWellFormed());
		assert.ok(result.content[0].text.length <= 8000);
	}
});

test("page with a visible title never exceeds the output limit when it starts on a surrogate pair", async () => {
	const tools = await setup();
	await setSettings({ maxInlineContentChars: 512 });
	storeResult("m", { id: "m", type: "fetch", timestamp: Date.now(), urls: [{ url: "https://example.com/m", title: "t".repeat(440), content: "😀".repeat(3000), error: null }] });
	const result = await tools.get("get_search_content").execute("c", { responseId: "m", urlIndex: 0, offset: 1000, limit: 512 });
	const text = result.content[0].text;
	assert.ok(text.length <= 512, String(text.length));
	assert.ok(text.isWellFormed());
});
