import assert from "node:assert/strict";
import "../test-support/offline-dns.mjs";
import { profile, setSettings } from "../test-support/profile.mjs";
import { beforeEach, test } from "node:test";

import { extractContent } from "../extract.ts";
import { searchWithExa } from "../exa.ts";
import { resetRequestOperations } from "../request-budget.ts";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const DEFAULT = "pi-web-access-tlh";

beforeEach(async () => {
	await profile();
	resetRequestOperations();
});

async function run(settings, { redirect = false } = {}) {
	await setSettings(settings);
	const agents = [];
	const result = await extractContent("https://example.com/p", undefined, {
		lookup,
		fetch: async (_url, init) => {
			agents.push(new Headers(init?.headers).get("user-agent"));
			if (redirect && agents.length === 1) {
				return new Response(null, { status: 302, headers: { location: "https://example.com/q" } });
			}
			return new Response("plain text", { status: 200, headers: { "content-type": "text/plain" } });
		},
	});
	return { agents, result };
}

test("unset, null fetchContent, and absent key send the default user agent", async () => {
	assert.deepEqual((await run({})).agents, [DEFAULT]);
	assert.deepEqual((await run({ fetchContent: null })).agents, [DEFAULT]);
	assert.deepEqual((await run({ fetchContent: {} })).agents, [DEFAULT]);
});

test("configured value is trimmed, sent, and kept across redirects", async () => {
	const { agents, result } = await run({ fetchContent: { userAgent: "  my-agent/1.0  " } }, { redirect: true });
	assert.deepEqual(agents, ["my-agent/1.0", "my-agent/1.0"]);
	assert.equal(result.error, null);
});

test("invalid values fail the fetch without a request", async () => {
	for (const bad of [null, 5, true, {}, "", "   ", "a\r\nb", "a\nb", "a\tb", "\tagent", "agent\n", "a".repeat(513), "caf\u00e9", "a\u007fb"]) {
		const { agents, result } = await run({ fetchContent: { userAgent: bad } });
		assert.deepEqual(agents, [], JSON.stringify(bad));
		assert.match(result.error, /fetchContent\.userAgent must be 1-512 printable ASCII characters/);
	}
	assert.equal((await run({ fetchContent: { userAgent: "a".repeat(512) } })).result.error, null);
});

test("Exa search keeps the default user agent when the setting is configured", async () => {
	await setSettings({ exaApiKey: "test-key", fetchContent: { userAgent: "custom/1" } });
	const agents = [];
	const fetch = async (_url, init) => {
		agents.push(new Headers(init.headers).get("user-agent"));
		return new Response(JSON.stringify({ results: [] }), { status: 200 });
	};
	await searchWithExa("q", { fetch });
	assert.deepEqual(agents, [DEFAULT]);
});
