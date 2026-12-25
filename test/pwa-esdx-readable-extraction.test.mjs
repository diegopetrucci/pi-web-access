import assert from "node:assert/strict";
import { profile } from "../test-support/profile.mjs";
import { spawnSync } from "node:child_process";
import { beforeEach, test } from "node:test";

import { extractContent } from "../extract.ts";
import { resetRequestOperations } from "../request-budget.ts";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const page = (body, head = "") => `<!doctype html><html><head><title>T</title>${head}</head><body>${body}</body></html>`;
const run = (html) => extractContent("https://example.com/p", undefined, {
	lookup,
	fetch: async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
});

beforeEach(async () => {
	await profile();
	resetRequestOperations();
});

const shortBody = `<article><h1>Hello</h1><p>${"Short static page text. ".repeat(6)}</p></article>`;

test("short static page without scripts succeeds", async () => {
	const result = await run(page(shortBody));
	assert.equal(result.error, null);
	assert.match(result.content, /Short static page text/);
});

test("JSON-LD scripts do not count as executable", async () => {
	const ld = '<script type="application/ld+json">{"@type":"Thing"}</script>'.repeat(5);
	const result = await run(page(shortBody + ld));
	assert.equal(result.error, null);
});

test("short page with an executable script still errors", async () => {
	const result = await run(page(shortBody + "<script>window.x = 1;</script>"));
	assert.ok(result.error);
});

const para = (n, tag) => `<p>${tag} ${n}: ${"alpha beta gamma delta epsilon. ".repeat(5)}</p>`;

// Readability keeps only the longest section of this guide (1,200 text characters).
const guideSection = (topic, n) => `<div class="section"><h2>${topic}</h2><div class="field">${Array.from({ length: n }, (_, i) => `<p>${topic} part ${i + 1}: range, charging speed, and running costs all change with this choice, so compare them before you buy.</p>`).join("")}</div></div>`;
const guide = [guideSection("Battery size", 4), guideSection("Charging at home", 4), guideSection("Financing", 10), guideSection("Public charging", 4), guideSection("Insurance", 4)].join("");
const guidePage = page(`<main><div class="guide">${guide}</div></main>`);

test("Defuddle replaces a partial Readability result", async () => {
	const result = await run(guidePage);
	assert.equal(result.error, null);
	for (const topic of ["Battery size", "Charging at home", "Financing", "Public charging", "Insurance"]) {
		assert.match(result.content, new RegExp(`${topic} part 4:`));
	}
});

test("ordinary article keeps the Readability result", async () => {
	const body = `<article><h1>Article</h1>${Array.from({ length: 12 }, (_, i) => para(i, "Para")).join("")}</article>`;
	const result = await run(page(body));
	assert.equal(result.error, null);
	assert.match(result.content, /Para 11:/);
});

test("exactly half of the visible text skips the Defuddle retry, even with malformed JSON-LD", () => {
	const section = (tag, count) => `<div class="s"><h2>${tag}</h2><div>${Array.from({ length: count }, (_, i) => para(i, tag)).join("")}</div></div>`;
	const body = `<main>${section("One", 3)}${section("Two", 3)}${section("Three", 12)}${section("Four", 3)}${section("Five", 3)}</main><script type="application/ld+json">{bad</script>`;
	const result = runWithDefuddleStub({ html: page(body), expectedCalls: 0 });
	assert.equal(result.error, null);
	assert.match(result.content, /Three 11:/);
	assert.doesNotMatch(result.content, /One 0:/);
	assert.doesNotMatch(JSON.stringify(result), /Defuddle|SyntaxError|position 1/);
});

test("a Defuddle retry must recover at least 1.5 times as much text", () => {
	const below = runWithDefuddleStub({ length: 1799 });
	assert.equal(below.error, null);
	assert.match(below.content, /Financing part 10:/);
	const at = runWithDefuddleStub({ length: 1800 });
	assert.equal(at.error, null);
	assert.equal(at.content, "x".repeat(1800));
});

function runWithDefuddleStub({ html = guidePage, expectedCalls = 1, length = 0, abortCaller = false, expire = false } = {}) {
	const extractUrl = new URL("../extract.ts", import.meta.url).href;
	const stub = `export async function Defuddle() {
		globalThis.__calls++;
		if (${abortCaller}) globalThis.__abort();
		if (${expire}) Date.now = () => Number.MAX_SAFE_INTEGER;
		if (${length}) return { content: "x".repeat(${length}) };
		throw new Error("STUB_DEFUDDLE_BOOM");
	}`;
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		encoding: "utf8",
		input: `
			import { registerHooks } from "node:module";
			registerHooks({
				resolve(specifier, context, nextResolve) {
					if (specifier === "defuddle/node") {
						return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
					}
					return nextResolve(specifier, context);
				},
			});
			const { extractContent } = await import(${JSON.stringify(extractUrl)});
			const ac = new AbortController();
			globalThis.__calls = 0;
			globalThis.__abort = () => ac.abort();
			const result = await extractContent("https://example.com/p", ac.signal, {
				lookup: async () => [{ address: "93.184.216.34", family: 4 }],
				fetch: async () => new Response(${JSON.stringify(html)}, { headers: { "content-type": "text/html" } }),
			});
			console.log(JSON.stringify({ result, calls: globalThis.__calls }));
		`,
	});
	assert.equal(child.status, 0, child.stderr);
	const { result, calls } = JSON.parse(child.stdout.trim().split("\n").pop());
	assert.equal(calls, expectedCalls);
	return result;
}

test("a Defuddle failure on the partial-page path keeps the Readability result", () => {
	const result = runWithDefuddleStub();
	assert.equal(result.error, null);
	assert.match(result.content, /Financing part 10:/);
	assert.doesNotMatch(result.content, /Battery size part/);
	assert.doesNotMatch(JSON.stringify(result), /STUB_DEFUDDLE_BOOM|Defuddle/);
});

test("a caller abort during the Defuddle retry still propagates", () => {
	const result = runWithDefuddleStub({ abortCaller: true });
	assert.equal(result.error, "Aborted");
	assert.equal(result.content, "");
	assert.doesNotMatch(JSON.stringify(result), /STUB_DEFUDDLE_BOOM/);
});

test("a failing synchronous Defuddle retry cannot hide the elapsed extraction deadline", () => {
	const result = runWithDefuddleStub({ expire: true });
	assert.equal(result.error, "The operation was aborted.");
	assert.equal(result.content, "");
});
