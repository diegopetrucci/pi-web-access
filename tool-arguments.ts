const STRINGIFIED_ARRAY_KEYS = ["queries", "domainFilter"] as const;

/** Prepare web_search array arguments before the host validates its schema. */
export function prepareWebSearchArguments(args: unknown): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const input = args as Record<string, unknown>;
	let output: Record<string, unknown> | undefined;
	for (const key of STRINGIFIED_ARRAY_KEYS) {
		const value = input[key];
		if (typeof value !== "string" || !value.trim().startsWith("[")) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			// The host coerces a single value into an array during validation, so a malformed
			// JSON array string would silently become one literal item. Reject it here instead.
			throw new Error(`${key} must be an array of strings; the given value is not valid JSON`);
		}
		if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
			output ??= { ...input };
			output[key] = parsed;
		}
	}
	return output ?? args;
}
