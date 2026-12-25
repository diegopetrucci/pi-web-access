import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { profile } from "../test-support/profile.mjs";

const indexUrl = new URL("../index.ts", import.meta.url).href;
const runtimeUrl = new URL("../web-tools.ts", import.meta.url).href;

test("index exposes exactly the three tools without loading the runtime", async () => {
	await profile();
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		input: `
			import assert from "node:assert/strict";
			import { registerHooks } from "node:module";

			globalThis.__runtimeLoaded = false;
			globalThis.__agentStartForwarded = false;
			globalThis.__renderCalls = [];
			globalThis.__renderResults = [];
			const runtimeSource = \`
				globalThis.__runtimeLoaded = true;
				export default function registerRuntime(pi) {
					pi.on("agent_start", () => { globalThis.__agentStartForwarded = true; });
					for (const name of ["web_search", "fetch_content", "get_search_content"]) {
						pi.registerTool({
							name,
							async execute() {
								return {
									content: [{ type: "text", text: "model-visible content" }],
									details: { runtime: true, uiDiagnostic: "runtime-diagnostic-marker" },
								};
							},
							renderCall(args, theme, context) {
								globalThis.__renderCalls.push({ name, args, context });
								return { value: "runtime-call:" + name };
							},
							renderResult(result, options, theme, context) {
								globalThis.__renderResults.push({ name, options, context });
								return { value: "runtime-result:" + name + ":" + options.expanded + ":" + options.isPartial + ":" + result.details.uiDiagnostic };
							},
						});
					}
				}
			\`;

			registerHooks({
				load(url, context, nextLoad) {
					if (url === ${JSON.stringify(runtimeUrl)}) return { format: "module", source: runtimeSource, shortCircuit: true };
					return nextLoad(url, context);
				},
			});

			const { default: activate } = await import(${JSON.stringify(indexUrl)});
			const tools = new Map();
			const events = new Map();
			activate({
				registerTool(definition) { tools.set(definition.name, definition); },
				on(event, handler) { events.set(event, handler); },
			});

			assert.deepEqual([...tools.keys()], ["web_search", "fetch_content", "get_search_content"]);
			assert.equal(typeof tools.get("web_search").prepareArguments, "function");
			const rawArguments = { queries: '["lazy"]', domainFilter: '["example.com"]' };
			const preparedArguments = tools.get("web_search").prepareArguments(rawArguments);
			assert.deepEqual(preparedArguments, { queries: ["lazy"], domainFilter: ["example.com"] });
			assert.deepEqual(rawArguments, { queries: '["lazy"]', domainFilter: '["example.com"]' });
			assert.equal(globalThis.__runtimeLoaded, false);
			const theme = { fg: (_name, value) => value, bold: (value) => value };
			const preLoadCall = tools.get("web_search").renderCall({ query: "before load" + "x".repeat(100) }, theme);
			const preLoadResult = tools.get("web_search").renderResult(
				{ content: [{ type: "text", text: "fallback content" + "x".repeat(300) }] },
				{ expanded: true, isPartial: true },
				theme,
			);
			assert.equal(globalThis.__runtimeLoaded, false);
			assert.equal(preLoadCall.render(500).join("").trimEnd(), "web_search " + "before load".padEnd(60, "x"));
			assert.equal(preLoadResult.render(500).join("").trimEnd(), "fallback content".padEnd(240, "x"));
			assert.deepEqual(globalThis.__renderCalls, []);
			assert.deepEqual(globalThis.__renderResults, []);

			const result = await tools.get("web_search").execute("call-1", { query: "lazy" });
			assert.equal(globalThis.__runtimeLoaded, true);
			assert.equal(result.details.runtime, true);
			assert.doesNotMatch(JSON.stringify(result.content), /uiDiagnostic|runtime-diagnostic/);

			const runtimeCall = tools.get("web_search").renderCall({ query: "after load" }, theme);
			assert.equal(runtimeCall.value, "runtime-call:web_search");
			const expanded = tools.get("web_search").renderResult(result, { expanded: true, isPartial: false }, theme);
			const partial = tools.get("web_search").renderResult(result, { expanded: false, isPartial: true }, theme);
			assert.match(expanded.value, /^runtime-result:web_search:true:false:runtime-diagnostic-/);
			assert.match(partial.value, /^runtime-result:web_search:false:true:runtime-diagnostic-/);
			assert.deepEqual(globalThis.__renderResults.map((entry) => entry.options), [
				{ expanded: true, isPartial: false },
				{ expanded: false, isPartial: true },
			]);

			await events.get("agent_start")({ type: "agent_start" });
			assert.equal(globalThis.__agentStartForwarded, true);
			console.log(JSON.stringify({ tools: [...tools.keys()], runtimeLoaded: globalThis.__runtimeLoaded, agentStartForwarded: globalThis.__agentStartForwarded }));
		`,
		encoding: "utf8",
	});

	assert.equal(child.status, 0, child.stderr);
	assert.deepEqual(JSON.parse(child.stdout.trim()), {
		tools: ["web_search", "fetch_content", "get_search_content"],
		runtimeLoaded: true,
		agentStartForwarded: true,
	});
});
