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
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

async function setup(body = "") {
	const root = await mkdtemp(join(tmpdir(), "pi-web-access-0ybo-"));
	await mkdir(join(root, "extensions", "pi-web-access"), { recursive: true });
	await writeFile(join(root, "extensions", "pi-web-access", "settings.json"), JSON.stringify({ exaApiKey: "test-key" }));
	process.env.PI_CODING_AGENT_DIR = root;
	globalThis.fetch = async (url) => String(url) === "https://api.exa.ai/search"
		? new Response(JSON.stringify({ results: [{ title: "T", url: "https://example.com/a", text: body }] }), { status: 200 })
		: new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
	const tools = new Map();
	registerRuntime({ registerTool(d) { tools.set(d.name, d); }, on() {}, appendEntry() {}, sendMessage() {} }, { fetch: globalThis.fetch });
	return tools;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	clearResults();
	resetRequestOperations();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const emojiBody = (pad) => "x".repeat(pad) + "😀".repeat(8000);
const bodyOf = (text) => text.replace(/\n*\[(More|Showing)[^\]]*\]\s*$/, "");

test("fetch_content first page and continuation pages keep surrogate pairs whole", async () => {
	for (const pad of [0, 1]) {
		const content = emojiBody(pad);
		const tools = await setup(content);
		const first = await tools.get("fetch_content").execute("c", { url: "https://example.com/p" + pad });
		const text = first.content[0].text;
		assert.equal(LONE.test(text), false);
		assert.ok(text.length <= 12000);
		const responseId = first.details.responseId;
		const urlIndex = 0;
		let assembled = bodyOf(text);
		let next = Number([...text.matchAll(/offset:(\d+)/g)].pop()?.[1]);
		assert.equal(assembled.length, next);
		for (let guard = 0; guard < 50 && next < content.length; guard += 1) {
			const page = await tools.get("get_search_content").execute("c", { responseId, urlIndex, offset: next, limit: 512 });
			const pageText = page.content[0].text;
			assert.equal(LONE.test(pageText), false);
			const end = page.details.nextOffset ?? content.length;
			assert.ok(end - next <= 512);
			assembled += content.slice(next, end);
			assert.equal(bodyOf(pageText).endsWith(content.slice(next, end)), true);
			assert.notEqual(end, next);
			next = end;
		}
		assert.equal(assembled, content);
	}
});

test("search output truncation does not split a surrogate pair", async () => {
	for (let pad = 0; pad < 4; pad += 1) {
		const tools = await setup();
		globalThis.fetch = async () => new Response(JSON.stringify({ results: [{ title: "T".repeat(pad) + "😀".repeat(9000), url: "https://example.com/a" }] }), { status: 200 });
		const result = await tools.get("web_search").execute("c", { query: "q" });
		const text = result.content[0].text;
		assert.equal(LONE.test(text), false);
		assert.ok(text.length <= 16000);
	}
});

test("findText excerpt edges do not split a surrogate pair", async () => {
	const tools = await setup();
	for (let pad = 0; pad < 3; pad += 1) {
		const content = "😀".repeat(300 + pad) + "x".repeat(pad) + "NEEDLE" + "😀".repeat(300 + pad) + "y".repeat(pad);
		storeResult("f" + pad, { id: "f" + pad, type: "fetch", timestamp: Date.now(), urls: [{ url: "https://example.com/f", title: "", content, error: null }] });
		const result = await tools.get("get_search_content").execute("c", { responseId: "f" + pad, urlIndex: 0, findText: "needle" });
		assert.match(result.content[0].text, /NEEDLE/);
		assert.equal(LONE.test(result.content[0].text), false);
		assert.ok(result.content[0].text.length <= 8000);
	}
});

test("page with a visible title never exceeds the output limit when it starts on a surrogate pair", async () => {
	const tools = await setup();
	await writeFile(join(process.env.PI_CODING_AGENT_DIR, "extensions", "pi-web-access", "settings.json"), JSON.stringify({ exaApiKey: "test-key", maxInlineContentChars: 512 }));
	storeResult("m", { id: "m", type: "fetch", timestamp: Date.now(), urls: [{ url: "https://example.com/m", title: "t".repeat(440), content: "😀".repeat(3000), error: null }] });
	const result = await tools.get("get_search_content").execute("c", { responseId: "m", urlIndex: 0, offset: 1000, limit: 512 });
	const text = result.content[0].text;
	assert.ok(text.length <= 512, String(text.length));
	assert.equal(LONE.test(text), false);
});
