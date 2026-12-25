import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { profile } from "../test-support/profile.mjs";

const rootUrl = new URL("../", import.meta.url).href;

async function runChild(body) {
	await profile();
	const child = spawnSync(process.execPath, ["--unhandled-rejections=strict", "--input-type=module"], {
		input: `
			import assert from "node:assert/strict";
			import { registerHooks } from "node:module";

			const root = ${JSON.stringify(rootUrl)};
			const runtimeModules = new Set([
				"web-tools.ts", "extract.ts", "storage.ts", "exa.ts", "ssrf-protection.ts",
				"rsc-extract.ts", "data-uri-sanitize.ts", "activity.ts",
				"p-limit", "linkedom", "@mozilla/readability", "turndown", "defuddle/node", "undici",
			]);
			const loaded = [];
			registerHooks({
				resolve(specifier, context, nextResolve) {
					const resolved = nextResolve(specifier, context);
					if (runtimeModules.has(specifier)) loaded.push(specifier);
					if (resolved.url.startsWith(root) && resolved.url.endsWith(".ts")) {
						loaded.push(resolved.url.slice(root.length));
					}
					return resolved;
				},
			});

			const budget = await import(root + "request-budget.ts");
			const { default: activate } = await import(root + "index.ts");
			const tools = new Map();
			const events = new Map();
			activate({
				registerTool(definition) { tools.set(definition.name, definition); },
				on(event, handler) { events.set(event, handler); },
			});
			assert.deepEqual([...tools.keys()], ["web_search", "fetch_content", "get_search_content"]);
			assert.deepEqual(loaded.filter(name => runtimeModules.has(name)), []);
			const startupModules = loaded.slice();

			const reads = [];
			const branch = (id, onRead) => ({
				sessionManager: {
					getBranch() {
						reads.push(id);
						onRead?.();
						return [{
							type: "custom",
							customType: "web-search-results",
							data: {
								id,
								type: "search",
								timestamp: Date.now(),
								queries: [{ query: "cached", results: [{ title: id, url: "https://example.com/" + id, snippet: "stored " + id }], error: null }],
							},
						}];
					},
				},
			});
			const getContent = responseId => tools.get("get_search_content").execute("call", { responseId, queryIndex: 0 });

			${body}
			assert.ok(loaded.includes("web-tools.ts"));
			console.log("done");
		`,
		encoding: "utf8",
	});
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout.trim(), "done");
}

test("startup lifecycle events stay lazy and latest session restore is replayed once", () => runChild(`
	function checkBudgetReset() {
		for (let index = 0; index < 6; index += 1) budget.consumeRequestOperation();
		events.get("agent_start")({ type: "agent_start" });
		assert.equal(budget.remainingRequestOperations(), 6);
	}
	checkBudgetReset();
	events.get("session_start")({ type: "session_start", reason: "resume" }, branch("old"));
	events.get("session_tree")({ type: "session_tree", newLeafId: "latest", oldLeafId: "old" }, branch("latest"));
	assert.deepEqual(loaded, startupModules);
	assert.deepEqual(reads, []);

	const restored = await getContent("latest");
	assert.deepEqual(reads, ["latest"]);
	assert.match(restored.content[0].text, /stored latest/);
	assert.doesNotMatch(restored.content[0].text, /stored old/);

	checkBudgetReset();
	events.get("session_tree")({ type: "session_tree", newLeafId: "later", oldLeafId: "latest" }, branch("later"));
	assert.deepEqual(reads, ["latest", "later"]);
	const later = await getContent("later");
	assert.match(later.content[0].text, /stored later/);
	assert.deepEqual(reads, ["latest", "later"]);
`));

test("shutdown drops pending restore context without loading runtime", () => runChild(`
	events.get("session_start")({ type: "session_start", reason: "resume" }, branch("discarded"));
	events.get("session_shutdown")({ type: "session_shutdown", reason: "quit" });
	assert.deepEqual(loaded, startupModules);
	const result = await getContent("discarded");
	assert.match(result.content[0].text, /Stored content was not found/);
	assert.deepEqual(reads, []);
`));

test("failed deferred restore rejects execution and retries the same branch on the next call", () => runChild(`
	const context = branch("retry", () => {
		if (reads.length === 1) throw new Error("branch unavailable");
	});
	events.get("session_start")({ type: "session_start", reason: "resume" }, context);
	await assert.rejects(getContent("retry"), /branch unavailable/);
	assert.deepEqual(reads, ["retry"]);
	const restored = await getContent("retry");
	assert.match(restored.content[0].text, /stored retry/);
	assert.deepEqual(reads, ["retry", "retry"]);
`));

test("expanded web_search diagnostics are bounded by the loaded renderer", () => runChild(`
	await getContent("missing");
	const error = "runtime-diagnostic-" + "x".repeat(1000);
	const rendered = tools.get("web_search").renderResult(
		{ content: [], details: { queryCount: 1, successfulQueries: 0, errors: [{ query: "lazy", error }] } },
		{ expanded: true, isPartial: false },
		{ fg: (_name, text) => text },
	);
	assert.deepEqual(rendered.render(1200).map(line => line.trimEnd()), ["Search failed", "lazy: " + error.slice(0, 600)]);
`));
