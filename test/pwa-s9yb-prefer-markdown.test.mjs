import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { extractContent } from "../extract.ts";
import { resetRequestOperations } from "../request-budget.ts";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const OLD = "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7";
const MD = "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/xml;q=0.8,text/plain;q=0.7,*/*;q=0.6";

const original = process.env.PI_CODING_AGENT_DIR;
let agentDir;
before(async () => {
	agentDir = await mkdtemp(join(tmpdir(), "pi-web-access-s9yb-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await mkdir(join(agentDir, "extensions", "pi-web-access"), { recursive: true });
});
after(async () => {
	if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = original;
	await rm(agentDir, { recursive: true, force: true });
});
beforeEach(() => resetRequestOperations());

const setSettings = (value) => writeFile(join(agentDir, "extensions", "pi-web-access", "settings.json"), JSON.stringify(value));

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
