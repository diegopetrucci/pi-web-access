import { assertSupportedNodeRuntime } from "./runtime-policy.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { requireAgentDir } from "./settings.ts";
import { resetRequestOperations } from "./request-budget.ts";
import { safeTruncate } from "./text-bounds.ts";
import { webSearchDefinition, fetchContentDefinition, getSearchContentDefinition } from "./tool-definitions.ts";

type RuntimeTool = {
	execute: (...args: any[]) => unknown;
	renderCall?: (...args: any[]) => unknown;
	renderResult?: (...args: any[]) => unknown;
};

type RuntimeEvent = (...args: any[]) => unknown;
type SessionRestoreEvent = "session_start" | "session_tree";
type PendingSessionRestore = {
	kind: SessionRestoreEvent;
	event: unknown;
	context: unknown;
};

type Runtime = {
	tools: Map<string, RuntimeTool>;
	events: Map<string, RuntimeEvent>;
};

async function loadRuntime(pi: ExtensionAPI): Promise<Runtime> {
	const tools = new Map<string, RuntimeTool>();
	const events = new Map<string, RuntimeEvent>();
	const runtimePi = {
		...pi,
		registerTool(definition: RuntimeTool & { name: string }) {
			tools.set(definition.name, definition);
		},
		on(event: string, handler: RuntimeEvent) {
			events.set(event, handler);
		},
	};

	const module = await import("./web-tools.ts");
	module.default(runtimePi as ExtensionAPI);
	return { tools, events };
}

function renderCall(name: string, args: unknown, theme: any): Text {
	const value = args && typeof args === "object" ? args as Record<string, unknown> : {};
	const field = name === "web_search" ? value.query : value.url;
	const detail = typeof field === "string" && field.trim().length > 0
		? safeTruncate(field.trim(), 60)
		: name === "get_search_content" ? "stored content" : "(pending)";
	return new Text(theme.fg("toolTitle", theme.bold(`${name} `)) + theme.fg("accent", detail), 0, 0);
}

function renderResult(result: any, theme: any): Text {
	const text = result?.content?.find?.((part: any) => part?.type === "text")?.text;
	const detail = typeof text === "string" && text.length > 0 ? safeTruncate(text, 240) : "completed";
	return new Text(theme.fg("dim", detail), 0, 0);
}

export default function register(pi: ExtensionAPI): void {
	assertSupportedNodeRuntime();
	let runtimePromise: Promise<Runtime> | undefined;
	let loadedRuntime: Runtime | undefined;
	let pendingSessionRestore: PendingSessionRestore | undefined;

	const ensureRuntime = (): Promise<Runtime> => {
		if (!runtimePromise) {
			runtimePromise = loadRuntime(pi).then((runtime) => {
				const pending = pendingSessionRestore;
				if (pending) runtime.events.get(pending.kind)?.(pending.event, pending.context);
				pendingSessionRestore = undefined;
				loadedRuntime = runtime;
				return runtime;
			}).catch((error) => {
				runtimePromise = undefined;
				throw error;
			});
		}
		return runtimePromise;
	};

	const tools = [webSearchDefinition, fetchContentDefinition, getSearchContentDefinition] as const;
	for (const definition of tools) {
		pi.registerTool(({
			...definition,
			async execute(...args: any[]): Promise<any> {
				requireAgentDir();
				const runtime = await ensureRuntime();
				const tool = runtime.tools.get(definition.name);
				if (!tool) throw new Error(`Runtime did not register ${definition.name}`);
				return tool.execute(...args);
			},
			renderCall(args: unknown, theme: any, context: any) {
				const runtimeTool = loadedRuntime?.tools.get(definition.name);
				if (runtimeTool?.renderCall) return runtimeTool.renderCall(args, theme, context);
				return renderCall(definition.name, args, theme);
			},
			renderResult(result: any, options: any, theme: any, context: any) {
				const runtimeTool = loadedRuntime?.tools.get(definition.name);
				if (runtimeTool?.renderResult) return runtimeTool.renderResult(result, options, theme, context);
				return renderResult(result, theme);
			},
		}) as any);
	}

	const forwardLoadedEvent = (event: "agent_start" | "session_shutdown" | SessionRestoreEvent, args: any[]) =>
		loadedRuntime?.events.get(event)?.(...args);
	const forwardSessionEvent = (kind: SessionRestoreEvent) => (event: unknown, context: unknown) => {
		if (loadedRuntime) return forwardLoadedEvent(kind, [event, context]);
		pendingSessionRestore = { kind, event, context };
	};

	pi.on("agent_start", ((...args: any[]) => {
		if (loadedRuntime) return forwardLoadedEvent("agent_start", args);
		resetRequestOperations();
	}) as any);
	pi.on("session_start", forwardSessionEvent("session_start") as any);
	pi.on("session_tree", forwardSessionEvent("session_tree") as any);
	pi.on("session_shutdown", ((...args: any[]) => {
		pendingSessionRestore = undefined;
		if (loadedRuntime) return forwardLoadedEvent("session_shutdown", args);
	}) as any);
}
