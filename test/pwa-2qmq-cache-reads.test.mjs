import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { clearResults, getAllResults, getFetchCacheDir, getResult, storeFetchedContentResult } from "../storage.ts";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	clearResults();
});

async function profile() {
	const root = await mkdtemp(join(tmpdir(), "pi-web-access-2qmq-"));
	process.env.PI_CODING_AGENT_DIR = root;
	return root;
}

function fetched(id, content) {
	return {
		id,
		type: "fetch",
		timestamp: Date.now(),
		urls: [{ url: `https://example.com/${id}`, title: id, content, error: null }],
	};
}

test("cached fetch content is read from disk and not retained in memory", async () => {
	await profile();
	const content = "disk only page. ".repeat(500);
	const session = storeFetchedContentResult("a", fetched("a", content));
	assert.equal(getAllResults().find((r) => r.id === "a").urls, undefined);
	assert.equal(getResult("a").urls[0].content, content);
	assert.equal(getAllResults().find((r) => r.id === "a").urls, undefined);

	unlinkSync(join(getFetchCacheDir(), session.fetchCache.key));
	const missing = getResult("a");
	assert.equal(missing.urls[0].content, "");
	assert.equal(missing.urls[0].error, "Cached fetched content is missing or expired");
});

test("a failed cache write keeps content readable from memory", async () => {
	await profile();
	const session = storeFetchedContentResult("bad id", fetched("bad id", "kept in memory"));
	assert.match(session.fetchCacheError, /Failed to write/);
	assert.equal(session.urls, undefined);
	assert.equal(getResult("bad id").urls[0].content, "kept in memory");
});
