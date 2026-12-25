import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { profile } from "../test-support/profile.mjs";

const exaUrl = new URL("../exa.ts", import.meta.url).href;
const webToolsUrl = new URL("../web-tools.ts", import.meta.url).href;
const requestBudgetUrl = new URL("../request-budget.ts", import.meta.url).href;

async function runChild(source) {
	const env = { ...process.env, PI_CODING_AGENT_DIR: await profile({}) };
	delete env.EXA_API_KEY;
	delete env.EXA_BASE_URL;
	const dns = new URL("../test-support/offline-dns.mjs", import.meta.url).href;
	const child = spawnSync(process.execPath, ["--import", dns, "--input-type=module"], {
		input: `
			import { writeFile } from "node:fs/promises";
			import { join } from "node:path";
			const root = process.env.PI_CODING_AGENT_DIR;
			const settingsPath = join(root, "extensions", "pi-web-access", "settings.json");
			${source}
		`,
		encoding: "utf8",
		maxBuffer: 2 * 1024 * 1024,
		env,
	});
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout.trim());
}

test("Exa settings credentials take precedence and rotate per request", async () => {
	const calls = await runChild(`
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "settings-key-one" }));
		process.env.EXA_API_KEY = "environment-key";
		const calls = [];
		const fetch = async (url, init) => {
			calls.push({ url: String(url), key: new Headers(init.headers).get("x-api-key") });
			return new Response(JSON.stringify({ results: [] }), { status: 200 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		await searchWithExa("first", { fetch });
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "settings-key-two" }));
		await searchWithExa("second", { fetch });
		console.log(JSON.stringify(calls));
	`);
	assert.deepEqual(calls, [
		{ url: "https://api.exa.ai/search", key: "settings-key-one" },
		{ url: "https://api.exa.ai/search", key: "settings-key-two" },
	]);
});

test("direct Exa uses only bounded /search payloads and gives concise 429 guidance", async () => {
	const { calls, count, rateLimit, usageFile } = await runChild(`
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "direct-key", exaBaseUrl: "https://wrong.invalid" }));
		process.env.EXA_API_KEY = "environment-key";
		process.env.EXA_BASE_URL = "https://wrong-env.invalid";
		const calls = [];
		const fetch = async (url, init) => {
			calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body) });
			if (calls.length === 1) {
				return new Response(JSON.stringify({ results: Array.from({ length: 12 }, (_, index) => ({
					title: "Result " + index,
					url: "https://example.com/" + index,
					highlights: ["highlight " + index],
				})) }), { status: 200 });
			}
			return new Response("provider body direct-key", { status: 429 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const result = await searchWithExa("bounded", {
			numResults: 99,
			domainFilter: ["docs.example.com", "-spam.example.net"],
			recencyFilter: "week",
			fetch,
		});
		let rateLimit = "";
		try { await searchWithExa("rate limited", { fetch }); } catch (error) { rateLimit = error.message; }
		const { existsSync } = await import("node:fs");
		console.log(JSON.stringify({
			calls,
			count: result.results.length,
			rateLimit,
			usageFile: existsSync(join(root, "cache", "pi-web-access", "exa-usage.json")),
		}));
	`);
	assert.equal(count, 10);
	assert.equal(usageFile, false);
	assert.equal(calls[0].url, "https://api.exa.ai/search");
	assert.equal(calls[1].url, "https://api.exa.ai/search");
	assert.equal(calls[0].headers["x-api-key"], "direct-key");
	assert.equal(Object.keys(calls[0].headers).some((key) => key.startsWith("x-exa-")), false);
	assert.equal(calls[0].body.numResults, 10);
	assert.deepEqual(calls[0].body.includeDomains, ["docs.example.com"]);
	assert.deepEqual(calls[0].body.excludeDomains, ["spam.example.net"]);
	assert.match(calls[0].body.startPublishedDate, /^\d{4}-\d{2}-\d{2}T/);
	assert.equal(calls[0].body.contents.text.maxCharacters <= 3000, true);
	assert.equal(calls[0].body.contents.highlights.maxCharacters <= 3000, true);
	assert.match(rateLimit, /Exa API rate limit reached \(429\).*Retry later/);
	assert.equal(rateLimit.includes("direct-key"), false);
});

test("Exa provider errors redact configured credentials", async () => {
	const message = await runChild(`
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "ticket-only-key" }));
		const fetch = async () => new Response("provider echoed ticket-only-key", { status: 500 });
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		try { await searchWithExa("redaction", { fetch }); }
		catch (error) { console.log(JSON.stringify(error.message)); }
	`);
	assert.equal(message, "Exa API error 500: provider echoed [redacted]");
});

test("keyed responses require a results array and allow an empty one", async () => {
	const outcomes = await runChild(`
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "api-key" }));
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const outcomes = [];
		for (const body of [{}, null, { results: {} }, { results: [] }]) {
			try { outcomes.push(await searchWithExa("query", { fetch: async () => Response.json(body) })); }
			catch (error) { outcomes.push(error.message); }
		}
		console.log(JSON.stringify(outcomes));
	`);
	assert.deepEqual(outcomes, [...Array(3).fill("Exa API returned an invalid search response"), { results: [] }]);
});

test("malformed MCP envelopes report provider failures without a compatibility retry", async () => {
	const { outcomes, tools } = await runChild(`
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const outcomes = [], tools = [];
		for (const body of [
			{ result: { content: {} } },
			{ result: { isError: true, content: [null] } },
			{ error: { message: {} } },
			{ result: { content: [{ type: "text", text: "{}" }] } },
		]) {
			const fetch = async (_url, init) => {
				tools.push(JSON.parse(init.body).params.name);
				return Response.json(body);
			};
			try { outcomes.push(await searchWithExa("query", { domainFilter: ["example.com"], fetch })); }
			catch (error) { outcomes.push(error.message); }
		}
		console.log(JSON.stringify({ outcomes, tools }));
	`);
	assert.deepEqual(tools, Array(4).fill("web_search_advanced_exa"));
	assert.deepEqual(outcomes, Array(4).fill("Exa MCP returned an invalid search response"));
});

test("MCP event streams skip unrelated events and normalize JSON and text results", async () => {
	const outcomes = await runChild(`
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const outcomes = [];
		for (const text of [
			"[]", '{"results":[]}',
			JSON.stringify([{ url: "https://example.com", text: "ignored", highlights: ["first", "second"] }]),
			"Title: missing URL\\nText: ignored\\nTitle: \\nURL: https://example.com\\nHighlights:\\nfirst second\\n---",
		]) {
			const result = { content: [{ type: "text", text }] };
			const fetch = async () => new Response("data:\\ndata: {bad\\ndata: {}\\ndata: null\\ndata: " + JSON.stringify({result}));
			outcomes.push(await searchWithExa("query", { numResults: 1, fetch }));
		}
		console.log(JSON.stringify(outcomes));
	`);
	const result = { results: [{ title: "example.com", url: "https://example.com", snippet: "first second" }] };
	assert.deepEqual(outcomes, [{ results: [] }, { results: [] }, result, result]);
});

test("keyless MCP uses real advanced filters, bounded text, and basic compatibility fallback", async () => {
	const { calls, result, remaining } = await runChild(`
		const calls = [];
		const fetch = async (url, init) => {
			const body = JSON.parse(init.body);
			calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers)), body });
			if (body.params.name === "web_search_advanced_exa") {
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "advanced tool missing" } }), { status: 200 });
			}
			return new Response(JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				result: { content: [{ type: "text", text: "Title: Basic\\nURL: https://example.com/basic\\nText: basic result\\n---" }] },
			}), { status: 200 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const { remainingRequestOperations } = await import(${JSON.stringify(requestBudgetUrl)});
		const result = await searchWithExa("raw query", { domainFilter: ["docs.example.com", "-spam.example.net"], recencyFilter: "day", numResults: 20, fetch });
		console.log(JSON.stringify({ calls, result, remaining: remainingRequestOperations() }));
	`);
	assert.deepEqual(calls.map((call) => call.body.params.name), ["web_search_advanced_exa", "web_search_exa"]);
	assert.equal(calls.every((call) => call.url === "https://mcp.exa.ai/mcp"), true);
	assert.equal(calls.some((call) => Object.keys(call.headers).some((key) => key.startsWith("x-exa-"))), false);
	const advanced = calls[0].body.params.arguments;
	assert.equal(advanced.query, "raw query");
	assert.deepEqual(advanced.includeDomains, ["docs.example.com"]);
	assert.deepEqual(advanced.excludeDomains, ["spam.example.net"]);
	assert.match(advanced.startPublishedDate, /^\d{4}-\d{2}-\d{2}T/);
	assert.equal(advanced.enableHighlights, true);
	assert.equal(advanced.textMaxCharacters <= 3000, true);
	assert.equal("contextMaxCharacters" in advanced, false);
	assert.deepEqual(calls[1].body.params.arguments, { query: "raw query", numResults: 10 });
	assert.equal(result.results[0].snippet, "basic result");
	assert.equal(remaining, 4);
});

test("web_search caps four queries, runs at most three concurrently, and preserves order", async () => {
	const { maximumActive, calls, details, text } = await runChild(`
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "batch-key" }));
		let active = 0;
		let maximumActive = 0;
		const calls = [];
		const fetch = async (_url, init) => {
			const body = JSON.parse(init.body);
			calls.push(body.query);
			active += 1;
			maximumActive = Math.max(maximumActive, active);
			const delay = { one: 45, two: 30, three: 15, four: 0 }[body.query] ?? 0;
			await new Promise((resolve) => setTimeout(resolve, delay));
			active -= 1;
			return new Response(JSON.stringify({ results: [{ title: body.query, url: "https://example.com/" + body.query, highlights: [body.query + " highlight"] }] }), { status: 200 });
		};
		const { default: register } = await import(${JSON.stringify(webToolsUrl)});
		const tools = new Map();
		register({
			registerTool(definition) { tools.set(definition.name, definition); },
			on() {},
			appendEntry() {},
			sendMessage() {},
		}, { fetch });
		const result = await tools.get("web_search").execute("call", { queries: ["one", "two", "three", "four", "five"], numResults: 99 });
		console.log(JSON.stringify({ maximumActive, calls, details: result.details, text: result.content[0].text }));
	`);
	assert.equal(maximumActive <= 3, true);
	assert.deepEqual(details.queries, ["one", "two", "three", "four"]);
	assert.deepEqual(calls.sort(), ["four", "one", "three", "two"]);
	assert.equal(text.indexOf('## Query: "one"') >= 0, true);
	assert.equal(text.indexOf('## Query: "one"') < text.indexOf('## Query: "two"'), true);
	assert.equal(text.indexOf('## Query: "two"') < text.indexOf('## Query: "three"'), true);
	assert.equal(text.indexOf('## Query: "three"') < text.indexOf('## Query: "four"'), true);
});

test("advanced MCP compatibility fallback does not mask non-compatibility failures", async () => {
	const { tools, message, remaining } = await runChild(`
		const tools = [];
		const fetch = async (_url, init) => {
			tools.push(JSON.parse(init.body).params.name);
			return new Response("upstream unavailable", { status: 503 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const { remainingRequestOperations } = await import(${JSON.stringify(requestBudgetUrl)});
		let message = "";
		try { await searchWithExa("backend failure", { domainFilter: ["example.com"], fetch }); }
		catch (error) { message = error.message; }
		console.log(JSON.stringify({ tools, message, remaining: remainingRequestOperations() }));
	`);
	assert.deepEqual(tools, ["web_search_advanced_exa"]);
	assert.match(message, /Exa MCP error 503/);
	assert.equal(remaining, 5);
});

test("MCP JSON-RPC rate limits use concise guidance without leaking provider text", async () => {
	const { tools, messages } = await runChild(`
		let call = 0;
		const tools = [];
		const fetch = async (_url, init) => {
			tools.push(JSON.parse(init.body).params.name);
			call += 1;
			const payload = call === 1
				? { jsonrpc: "2.0", id: 1, error: { code: 429, message: "provider rate limit rpc-fixture" } }
				: { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "HTTP 429 rpc-fixture" }] } };
			return new Response(JSON.stringify(payload), { status: 200 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const messages = [];
		for (let index = 0; index < 2; index += 1) {
			try { await searchWithExa("rate query", { domainFilter: ["example.com"], fetch }); }
			catch (error) { messages.push(error.message); }
		}
		console.log(JSON.stringify({ tools, messages }));
	`);
	assert.deepEqual(tools, ["web_search_advanced_exa", "web_search_advanced_exa"]);
	assert.deepEqual(messages, [
		"Exa MCP rate limit reached (429). Retry later or configure exaApiKey.",
		"Exa MCP rate limit reached (429). Retry later or configure exaApiKey.",
	]);
});

test("invalid credential sources raise instead of falling through to env or MCP", async () => {
	const { outcomes, calls } = await runChild(`
		const calls = [];
		const fetch = async (_url, init) => {
			calls.push(new Headers(init.headers).get("x-api-key"));
			return new Response(JSON.stringify({ results: [] }), { status: 200 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const outcomes = [];
		async function attempt(settings, environment) {
			await writeFile(settingsPath, JSON.stringify(settings));
			if (environment === undefined) delete process.env.EXA_API_KEY;
			else process.env.EXA_API_KEY = environment;
			try {
				await searchWithExa("credential check", { fetch });
				outcomes.push({ ok: true });
			} catch (error) {
				outcomes.push({ ok: false, message: error.message });
			}
		}
		await attempt({ exaApiKey: 123 }, "environment-key");
		await attempt({ exaApiKey: "x".repeat(4097) }, "environment-key");
		await attempt({}, "x".repeat(4097));
		await attempt({ exaApiKey: "" }, "environment-key");
		await attempt({ exaApiKey: "settings-key" }, "x".repeat(4097));
		console.log(JSON.stringify({ outcomes, calls }));
	`);
	assert.deepEqual(outcomes.slice(0, 3).map((outcome) => outcome.ok), [false, false, false]);
	assert.match(outcomes[0].message, /Invalid exaApiKey configuration/);
	assert.match(outcomes[1].message, /4096-character limit/);
	assert.match(outcomes[2].message, /Invalid EXA_API_KEY configuration/);
	assert.deepEqual(outcomes.slice(3), [{ ok: true }, { ok: true }]);
	assert.deepEqual(calls, ["environment-key", "settings-key"]);
});

test("provider boundary validates query and domain inputs and bounds result metadata", async () => {
	const { errors, calls, result } = await runChild(`
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "boundary-key" }));
		const calls = [];
		const fetch = async (_url, init) => {
			const body = JSON.parse(init.body);
			calls.push(body);
			return new Response(JSON.stringify({ results: [{
				title: "T" + "😀".repeat(1000),
				url: "https://example.com/u" + "😀".repeat(3000),
				highlights: ["h" + "😀".repeat(5000)],
			}, { url: "https://example.org", text: "t" + "😀".repeat(2000) }] }), { status: 200 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		const errors = [];
		async function invalid(query, options) {
			try { await searchWithExa(query, { ...options, fetch }); }
			catch (error) { errors.push(error.message); }
		}
		await invalid("q".repeat(2049), {});
		await invalid("valid", { domainFilter: Array.from({ length: 17 }, () => "example.com") });
		await invalid("valid", { domainFilter: ["a".repeat(254)] });
		await invalid("valid", { domainFilter: ["not/a-host"] });
		const result = await searchWithExa("valid", { domainFilter: ["Docs.Example.COM", "-Spam.Example.COM"], fetch });
		console.log(JSON.stringify({ errors, calls, result }));
	`);
	assert.equal(errors.length, 4);
	assert.match(errors[0], /2048-character limit/);
	assert.match(errors[1], /limited to 16 entries/);
	assert.match(errors[2], /Invalid Exa domainFilter hostname/);
	assert.match(errors[3], /Invalid Exa domainFilter hostname/);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].query, "valid");
	assert.deepEqual(calls[0].includeDomains, ["docs.example.com"]);
	assert.deepEqual(calls[0].excludeDomains, ["spam.example.com"]);
	assert.equal(result.results[0].title, "T" + "😀".repeat(255));
	assert.equal(result.results[0].url, "https://example.com/u" + "😀".repeat(1013));
	assert.equal(result.results[0].snippet, "h" + "😀".repeat(1499));
	assert.equal(result.results[1].snippet, "t" + "😀".repeat(1499));
});

test("untitled keyed and MCP sources use bounded host labels with safe fallbacks", async () => {
	const { keyed, advanced, basic } = await runChild(`
		const longHost = Array.from({ length: 70 }, () => "abcdefghij").join(".") + ".example";
		const resultUrls = [
			"https://cdn.example.com/file",
			"mailto:team@example.com",
			"file:///tmp/notes.txt",
			"not-a-url",
			"https://example.com/kept",
			"https://" + longHost + "/long",
		];
		const resultPayload = {
			results: resultUrls.map((url, index) => ({
				title: index === 4 ? "Kept title" : "",
				url,
				highlights: ["snippet " + index],
			})),
		};
		const mcpText = resultUrls.map((url, index) =>
			"Title: " + (index === 4 ? "Kept title" : "") + "\\nURL: " + url + "\\nText: snippet " + index,
		).join("\\n\\n");
		const fetch = async (url, init) => {
			const target = String(url);
			const body = JSON.parse(init.body);
			if (target === "https://api.exa.ai/search") {
				return new Response(JSON.stringify(resultPayload), { status: 200 });
			}
			if (body.params.name === "web_search_advanced_exa") {
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(resultPayload) }] } }), { status: 200 });
			}
			return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: mcpText }] } }), { status: 200 });
		};
		const { searchWithExa } = await import(${JSON.stringify(exaUrl)});
		await writeFile(settingsPath, JSON.stringify({ exaApiKey: "label-key" }));
		const keyed = await searchWithExa("keyed", { numResults: 10, fetch });
		await writeFile(settingsPath, JSON.stringify({}));
		const advanced = await searchWithExa("advanced", { domainFilter: ["example.com"], numResults: 10, fetch });
		const basic = await searchWithExa("basic", { numResults: 10, fetch });
		console.log(JSON.stringify({
			keyed: keyed.results.map((result) => result.title),
			advanced: advanced.results.map((result) => result.title),
			basic: basic.results.map((result) => result.title),
		}));
	`);
	const expected = ["cdn.example.com", "Source 2", "Source 3", "Source 4", "Kept title"];
	for (const titles of [keyed, advanced, basic]) {
		assert.deepEqual(titles.slice(0, 5), expected);
		assert.equal(titles[5].length <= 512, true);
		assert.match(titles[5], /^abcdefghij\./);
	}
});

test("Exa source has no answer endpoint, base URL override, or local usage accounting", () => {
	const source = readFileSync(new URL("../exa.ts", import.meta.url), "utf8");
	assert.doesNotMatch(source, /\/answer|exaBaseUrl|EXA_BASE_URL|exa-usage|MONTHLY_LIMIT|WARNING_THRESHOLD|50000|x-exa-/);
});
