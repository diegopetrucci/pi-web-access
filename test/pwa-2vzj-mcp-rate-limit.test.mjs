import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const exaUrl = new URL("../exa.ts", import.meta.url).href;
const budgetUrl = new URL("../request-budget.ts", import.meta.url).href;
const RATE = "Exa MCP rate limit reached (429). Retry later or configure exaApiKey.";

function run(body) {
	const env = { ...process.env };
	delete env.PI_CODING_AGENT_DIR;
	delete env.EXA_API_KEY;
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		input: `
			const { mkdtemp } = await import("node:fs/promises");
			const { tmpdir } = await import("node:os");
			const { join } = await import("node:path");
			process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(tmpdir(), "pwa-2vzj-"));
			const { callExaMcp } = await import(${JSON.stringify(exaUrl)});
			const { resetRequestOperations, remainingRequestOperations } = await import(${JSON.stringify(budgetUrl)});
			resetRequestOperations();
			const ok = () => new Response(JSON.stringify({ result: { content: [{ type: "text", text: "hello" }] } }), { status: 200 });
			const limited = (retryAfter) => new Response("secret-body", { status: 429, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } });
			const attempt = async (fn) => { try { return { value: await fn() }; } catch (e) { return { error: e.message }; } };
			${body}
		`,
		encoding: "utf8",
		env,
	});
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout.trim());
}

test("429 with short Retry-After retries and succeeds, consuming one operation per send", () => {
	const r = run(`
		let calls = 0; const waits = [];
		const fetch = async () => (++calls === 1 ? limited("1") : ok());
		const value = await callExaMcp("t", {}, undefined, fetch, async (ms) => { waits.push(ms); });
		console.log(JSON.stringify({ value, calls, waits, remaining: remainingRequestOperations() }));
	`);
	assert.equal(r.value, "hello");
	assert.equal(r.calls, 2);
	assert.equal(r.waits.length, 1);
	assert.ok(r.waits[0] >= 1000 && r.waits[0] < 1250);
	assert.equal(r.remaining, 4);
});

test("HTTP-date Retry-After is honored", () => {
	const r = run(`
		let calls = 0;
		const fetch = async () => (++calls === 1 ? limited(new Date(Date.now() + 3000).toUTCString()) : ok());
		const value = await callExaMcp("t", {}, undefined, fetch, async () => {});
		console.log(JSON.stringify({ value, calls }));
	`);
	assert.deepEqual(r, { value: "hello", calls: 2 });
});

test("three 429s fail after exactly two retries without echoing the body", () => {
	const r = run(`
		let calls = 0;
		const fetch = async () => (calls++, limited("1"));
		const out = await attempt(() => callExaMcp("t", {}, undefined, fetch, async () => {}));
		console.log(JSON.stringify({ ...out, calls }));
	`);
	assert.equal(r.error, RATE);
	assert.equal(r.calls, 3);
});

test("missing, unparseable, or >5s Retry-After fails after one request", () => {
	const r = run(`
		const results = [];
		for (const header of [undefined, "soon", "6", "-1", "foo 1", "1.5"]) {
			let calls = 0;
			const fetch = async () => (calls++, limited(header));
			const out = await attempt(() => callExaMcp("t", {}, undefined, fetch, async () => { throw new Error("slept"); }));
			results.push({ ...out, calls });
		}
		console.log(JSON.stringify(results));
	`);
	for (const item of r) assert.deepEqual(item, { error: RATE, calls: 1 });
});

test("_meta rate-limit flag on HTTP 200 yields the rate-limit error", () => {
	const r = run(`
		const fetch = async () => new Response(JSON.stringify({ result: { _meta: { "ai.exa/rateLimited": true }, content: [{ type: "text", text: "Title: x\\nURL: https://a.example" }] } }), { status: 200 });
		console.log(JSON.stringify(await attempt(() => callExaMcp("t", {}, undefined, fetch))));
	`);
	assert.equal(r.error, RATE);
});

test("aborting during the Retry-After wait rejects promptly", () => {
	const r = run(`
		const controller = new AbortController();
		const fetch = async () => limited("5");
		setTimeout(() => controller.abort(), 50);
		const start = Date.now();
		const out = await attempt(() => callExaMcp("t", {}, controller.signal, fetch));
		console.log(JSON.stringify({ ...out, elapsed: Date.now() - start }));
	`);
	assert.match(r.error, /abort/i);
	assert.ok(r.elapsed < 2000);
});

test("budget exhaustion during retries surfaces the budget error", () => {
	const r = run(`
		for (let i = 0; i < 5; i++) { const { consumeRequestOperation } = await import(${JSON.stringify(budgetUrl)}); consumeRequestOperation(); }
		const fetch = async () => limited("1");
		const out = await attempt(() => callExaMcp("t", {}, undefined, fetch, async () => {}));
		console.log(JSON.stringify(out));
	`);
	assert.ok(r.error && r.error !== RATE, r.error);
});
