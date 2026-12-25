import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { clearResults, getAllResults, getFetchCacheDir, getResult, restoreFromSession, storeFetchedContentResult } from "../storage.ts";
import { profile } from "../test-support/profile.mjs";

afterEach(clearResults);

function restore(records, trailingMessages = 0) {
	const branch = records.map((data) => ({ type: "custom", customType: "web-search-results", data }));
	for (let i = 0; i < trailingMessages; i++) branch.push({ type: "message" });
	restoreFromSession({ sessionManager: { getBranch: () => branch } });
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

test("restore examines only the newest 512 branch entries even with sparse results", async () => {
	await profile();
	const record = fetched("edge", "visible");
	restore([record], 511);
	assert.deepEqual(getResult("edge"), record);
	restore([record], 512);
	assert.equal(getResult("edge"), null);
});

test("restore selects the newest fitting duplicate regardless of encoding or discarded cache fields", async () => {
	await profile();
	const full = "x".repeat(5 * 1024 * 1024);
	const ascii = "a".repeat(1_200_000);
	const records = [
		fetched("ascii", "older"),
		fetched("utf8", "older"),
		fetched("ascii", ascii),
		fetched("utf8", "ñ".repeat(600_000)),
		{ ...fetched("inline", "kept"), fetchCache: { key: ascii }, fetchCacheError: ascii },
		...["a", "b", "c"].map((id) => fetched(id, full)),
	];
	restore(records);
	assert.deepEqual(getAllResults().map((r) => r.id), ["ascii", "utf8", "inline", "a", "b", "c"]);
	assert.deepEqual(getResult("ascii"), records[0]);
	assert.deepEqual(getResult("utf8"), records[1]);
	assert.equal(getResult("inline").urls[0].content, "kept");
});

test("the legacy 5 MiB limit counts UTF-8 bytes across every URL in the record", async () => {
	await profile();
	const page = fetched("multi", "ñ".repeat(5 * 1024 * 1024 / 4));
	page.urls.push({ ...page.urls[0] });
	restore([page]);
	assert.deepEqual(getResult("multi"), page);
	page.urls[1].content += "!";
	restore([page]);
	assert.equal(getResult("multi"), null);
});

test("restoring older fetches omits inline data from legacy, metadata and disk titles", async () => {
	await profile();
	const cached = fetched("cached", "page");
	const session = storeFetchedContentResult(cached.id, cached);
	const legacy = fetched("legacy", "inline");
	for (const item of [legacy.urls[0], session.urlMetadata[0], cached.urls[0]]) {
		item.title = "Title data:text/plain,SAMPLE";
	}
	writeFileSync(join(getFetchCacheDir(), session.fetchCache.key), JSON.stringify(cached));
	restore([legacy, session]);
	const expected = "Title [inline data omitted]";
	assert.equal(getResult("legacy").urls[0].title, expected);
	const restored = getResult("cached");
	assert.equal(restored.urlMetadata[0].title, expected);
	assert.equal(restored.urls[0].title, expected);
});

test("a longer omission marker respects the metadata limit without splitting a pair", async () => {
	await profile();
	const legacy = fetched("legacy", "inline");
	const replacement = "[inline data omitted] ";
	const filler = "x".repeat(8192 - "...".length - replacement.length - 1);
	legacy.urls[0].title = `data:a ${filler}😀tail`;
	restore([legacy]);
	assert.equal(getResult("legacy").urls[0].title, `${replacement}${filler}...`);
});
