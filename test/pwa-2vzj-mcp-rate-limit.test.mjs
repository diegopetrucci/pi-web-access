import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { beforeEach, test } from "node:test";
import "../test-support/offline-dns.mjs";
import { profile } from "../test-support/profile.mjs";
import { callExaMcp } from "../exa.ts";
import { consumeRequestOperation, remainingRequestOperations, resetRequestOperations } from "../request-budget.ts";

const RATE = "Exa MCP rate limit reached (429). Retry later or configure exaApiKey.";

beforeEach(async (t) => {
	await profile();
	resetRequestOperations();
	const key = process.env.EXA_API_KEY;
	delete process.env.EXA_API_KEY;
	if (key !== undefined) t.after(() => { process.env.EXA_API_KEY = key; });
});

function limited(retryAfter) {
	return new Response("secret-body", { status: 429, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } });
}

for (const [type, retryAfter, expected] of [
	["delta-seconds", "1", 1000],
	["HTTP-date", "Fri, 25 Dec 2026 12:00:03 GMT", 3000],
]) {
	test(`429 with ${type} Retry-After waits, then succeeds on the second send`, async (t) => {
		t.mock.method(Date, "now", () => Date.UTC(2026, 11, 25, 12));
		const waits = [];
		let calls = 0;
		const fetch = async () => ++calls === 1 ? limited(retryAfter)
			: Response.json({ result: { content: [{ type: "text", text: "hello" }] } });
		const value = await callExaMcp("t", {}, undefined, fetch, async (ms) => { waits.push(ms); });
		assert.equal(value, "hello");
		assert.equal(calls, 2);
		assert.equal(waits.length, 1);
		assert.ok(waits[0] >= expected && waits[0] < expected + 250);
		assert.equal(remainingRequestOperations(), 4);
	});
}

test("three 429s fail after exactly two retries without echoing the body", async (t) => {
	const fetch = t.mock.fn(async () => limited("1"));
	const sleep = t.mock.fn(async () => {});
	await assert.rejects(callExaMcp("t", {}, undefined, fetch, sleep), { message: RATE });
	assert.equal(fetch.mock.callCount(), 3);
	assert.equal(sleep.mock.callCount(), 2);
});

test("missing, unparseable, or >5s Retry-After fails after one request", async (t) => {
	const sleep = t.mock.fn(async () => {});
	for (const header of [undefined, "soon", "6", "-1", "foo 1", "1.5"]) {
		const fetch = t.mock.fn(async () => limited(header));
		await assert.rejects(callExaMcp("t", {}, undefined, fetch, sleep), { message: RATE });
		assert.equal(fetch.mock.callCount(), 1);
	}
	assert.equal(remainingRequestOperations(), 0);
	assert.equal(sleep.mock.callCount(), 0);
});

test("_meta rate-limit flag on HTTP 200 yields the rate-limit error", async () => {
	const fetch = async () => Response.json({
		result: { _meta: { "ai.exa/rateLimited": true }, content: [{ type: "text", text: "Title: x\nURL: https://a.example" }] },
	});
	await assert.rejects(callExaMcp("t", {}, undefined, fetch), { message: RATE });
});

test("an already aborted MCP request never reaches fetch", async (t) => {
	const fetch = t.mock.fn(async () => limited("1"));
	await assert.rejects(callExaMcp("t", {}, AbortSignal.abort(), fetch), { message: "Request aborted" });
	assert.equal(fetch.mock.callCount(), 0);
});

test("aborting during the Retry-After wait rejects promptly", async (t) => {
	const controller = new AbortController();
	let waiting = false;
	const fetch = t.mock.fn(async () => {
		// The buffered response drains in microtasks before the next event-loop turn.
		setImmediate(() => {
			waiting = getEventListeners(controller.signal, "abort").length > 0;
			controller.abort();
		});
		return limited("5");
	});
	const start = Date.now();
	await assert.rejects(callExaMcp("t", {}, controller.signal, fetch), { message: "Aborted" });
	assert.ok(waiting);
	assert.equal(fetch.mock.callCount(), 1);
	assert.ok(Date.now() - start < 2000);
});

test("budget exhaustion during retries surfaces the budget error", async (t) => {
	for (let i = 0; i < 5; i++) consumeRequestOperation();
	const fetch = t.mock.fn(async () => limited("1"));
	const sleep = t.mock.fn(async () => {});
	await assert.rejects(callExaMcp("t", {}, undefined, fetch, sleep), {
		message: "Request operation budget exhausted (6 operations per run)",
	});
	assert.equal(fetch.mock.callCount(), 1);
	assert.equal(sleep.mock.callCount(), 1);
	assert.equal(remainingRequestOperations(), 0);
});
