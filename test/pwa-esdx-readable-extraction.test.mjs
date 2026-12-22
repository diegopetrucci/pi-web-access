import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { extractContent } from "../extract.ts";
import { resetRequestOperations } from "../request-budget.ts";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const page = (body, head = "") => `<!doctype html><html><head><title>T</title>${head}</head><body>${body}</body></html>`;
const run = (html) => extractContent("https://example.com/p", undefined, {
	lookup,
	fetch: async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
});

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir;
before(async () => {
	agentDir = await mkdtemp(join(tmpdir(), "pi-web-access-esdx-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
});
after(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	await rm(agentDir, { recursive: true, force: true });
});
beforeEach(() => resetRequestOperations());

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

test("Defuddle replaces a partial Readability result", async () => {
	// Readability keeps only the longest section of this guide.
	const section = (topic, n) => `<div class="section"><h2>${topic}</h2><div class="field">${Array.from({ length: n }, (_, i) => `<p>${topic} part ${i + 1}: range, charging speed, and running costs all change with this choice, so compare them before you buy.</p>`).join("")}</div></div>`;
	const guide = [section("Battery size", 4), section("Charging at home", 4), section("Financing", 10), section("Public charging", 4), section("Insurance", 4)].join("");
	const result = await run(page(`<main><div class="guide">${guide}</div></main>`));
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

test("partial page keeps Readability when Defuddle is not clearly better", async () => {
	const section = (tag, count) => `<div class="s"><h2>${tag}</h2><div>${Array.from({ length: count }, (_, i) => para(i, tag)).join("")}</div></div>`;
	const body = `<main>${section("One", 3)}${section("Two", 3)}${section("Three", 12)}${section("Four", 3)}${section("Five", 3)}</main>`;
	const result = await run(page(body));
	assert.equal(result.error, null);
	assert.match(result.content, /Three 11:/);
});

test("partial page keeps Readability when Defuddle is not 1.5x better, and malformed JSON-LD does not leak", async () => {
	const section = (tag, count) => `<div class="s"><h2>${tag}</h2><div>${Array.from({ length: count }, (_, i) => para(i, tag)).join("")}</div></div>`;
	const body = `<main>${section("One", 3)}${section("Two", 3)}${section("Three", 12)}${section("Four", 3)}${section("Five", 3)}</main><script type="application/ld+json">{bad</script>`;
	const result = await run(page(body));
	assert.equal(result.error, null);
	assert.match(result.content, /Three 11:/);
	assert.doesNotMatch(result.content, /One 0:/);
	assert.doesNotMatch(JSON.stringify(result), /Defuddle|SyntaxError|position 1/);
});

// Real Defuddle failure: a child process redirects `defuddle/node` to a throwing stub.
function runWithDefuddleStub(abortCaller) {
	const extractUrl = new URL("../extract.ts", import.meta.url).href;
	const stub = `export async function Defuddle() { ${abortCaller ? "globalThis.__abort();" : ""} throw new Error("STUB_DEFUDDLE_BOOM"); }`;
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
			process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(process.cwd())};
			const { extractContent } = await import(${JSON.stringify(extractUrl)});
			const section = (t, n) => '<div class="section"><h2>' + t + '</h2><div class="field">' + Array.from({ length: n }, (_, i) => "<p>" + t + " part " + (i + 1) + ": range, charging speed, and running costs all change with this choice, so compare them before you buy.</p>").join("") + "</div></div>";
			const body = '<main><div class="guide">' + [section("Battery size", 4), section("Charging at home", 4), section("Financing", 10), section("Public charging", 4), section("Insurance", 4)].join("") + "</div></main>";
			const ac = new AbortController();
			globalThis.__abort = () => ac.abort();
			const result = await extractContent("https://example.com/p", ac.signal, {
				lookup: async () => [{ address: "93.184.216.34", family: 4 }],
				fetch: async () => new Response("<html><head><title>T</title></head><body>" + body + "</body></html>", { headers: { "content-type": "text/html" } }),
			});
			console.log(JSON.stringify(result));
		`,
	});
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout.trim().split("\n").pop());
}

test("a Defuddle failure on the partial-page path keeps the Readability result", () => {
	const result = runWithDefuddleStub(false);
	assert.equal(result.error, null);
	assert.match(result.content, /Financing part 10:/);
	assert.doesNotMatch(result.content, /Battery size part/);
	assert.doesNotMatch(JSON.stringify(result), /STUB_DEFUDDLE_BOOM|Defuddle/);
});

test("a caller abort during the Defuddle retry still propagates", () => {
	const result = runWithDefuddleStub(true);
	assert.ok(result.error);
	assert.equal(result.content, "");
	assert.doesNotMatch(JSON.stringify(result), /STUB_DEFUDDLE_BOOM/);
});
