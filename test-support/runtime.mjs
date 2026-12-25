import { afterEach } from "node:test";
import "./offline-dns.mjs";
import { resetRequestOperations } from "../request-budget.ts";
import { clearResults } from "../storage.ts";
import registerRuntime from "../web-tools.ts";

afterEach(() => {
	clearResults();
	resetRequestOperations();
});

export function runtime(fetch = async () => { throw new Error("Unexpected request"); }) {
	const tools = new Map();
	const events = new Map();
	const entries = [];
	const messages = [];
	registerRuntime({
		registerTool(definition) { tools.set(definition.name, definition); },
		on(event, handler) { events.set(event, handler); },
		appendEntry(type, data) { entries.push({ type, data }); },
		sendMessage(message) { messages.push(message); },
	}, { fetch });
	return { tools, events, entries, messages };
}

export function text(result) {
	return result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}
