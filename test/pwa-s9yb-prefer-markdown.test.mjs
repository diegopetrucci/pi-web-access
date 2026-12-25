import assert from "node:assert/strict";
import { profile, setSettings } from "../test-support/profile.mjs";
import { beforeEach, test } from "node:test";

import { extractContent } from "../extract.ts";
import { resetRequestOperations } from "../request-budget.ts";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const OLD = "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7";
const MD = "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/xml;q=0.8,text/plain;q=0.7,*/*;q=0.6";

beforeEach(async () => {
	await profile();
	resetRequestOperations();
});

async function run(settings, body = "# Title\n\nshort") {
	await setSettings(settings);
	const accepts = [];
	const result = await extractContent("https://example.com/p", undefined, {
		lookup,
		fetch: async (_url, init) => {
			accepts.push(new Headers(init?.headers).get("accept"));
			return new Response(body, { status: 200, headers: { "content-type": "text/markdown" } });
		},
	});
	return { accepts, result };
}

test("default and false keep the previous Accept header", async () => {
	assert.deepEqual((await run({})).accepts, [OLD]);
	assert.deepEqual((await run({ fetchContent: { preferMarkdown: false } })).accepts, [OLD]);
	assert.deepEqual((await run({ fetchContent: null })).accepts, [OLD]);
});

test("true sends markdown-first Accept and returns markdown once", async () => {
	const { accepts, result } = await run({ fetchContent: { preferMarkdown: true } });
	assert.deepEqual(accepts, [MD]);
	assert.equal(result.error, null);
	assert.match(result.content, /# Title/);
});

test("non-boolean value fails the fetch without a request", async () => {
	const { accepts, result } = await run({ fetchContent: { preferMarkdown: "yes" } });
	assert.deepEqual(accepts, []);
	assert.match(result.error, /fetchContent\.preferMarkdown must be a boolean/);
});
