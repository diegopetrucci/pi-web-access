import { Type, type Static } from "typebox";
import {
	DEFAULT_MAX_INLINE_CONTENT_CHARS,
	MAX_INLINE_CONTENT_CHARS,
	MIN_INLINE_CONTENT_CHARS,
} from "./settings.ts";
import { prepareWebSearchArguments } from "./tool-arguments.ts";

const MAX_QUERIES = 4;
const MAX_RESULTS = 10;
export const MAX_URLS = 6;
const MAX_QUERY_CHARS = 2048;
const MAX_URL_CHARS = 2048;
const MAX_DOMAIN_FILTERS = 16;
export const MAX_FIND_TEXT_CHARS = 500;
export const MAX_OFFSET = 128 * 1024 * 1024;

const recencyFilters = ["day", "week", "month", "year"] as const;
const searchParameters = Type.Object({
	query: Type.Optional(Type.String({ maxLength: MAX_QUERY_CHARS, description: "One focused search query." })),
	queries: Type.Optional(Type.Array(Type.String({ maxLength: MAX_QUERY_CHARS }), { maxItems: MAX_QUERIES, description: "Optional batch of up to 4 queries." })),
	numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_RESULTS, default: 5, description: "Results per query; default 5." })),
	recencyFilter: Type.Optional(Type.Unsafe<typeof recencyFilters[number]>({
		type: "string", enum: recencyFilters, description: "Limit by publication age.",
	})),
	domainFilter: Type.Optional(Type.Array(Type.String({ maxLength: 253 }), { maxItems: MAX_DOMAIN_FILTERS, description: "Limit to up to 16 domains." })),
});

export const webSearchDefinition = {
	name: "web_search",
	label: "Web Search",
	description: "Search the web with Exa and return source citations.",
	promptSnippet: "Use for one focused web search.",
	// Pi validates prepared input against the schema immediately after this hook.
	prepareArguments: prepareWebSearchArguments as (args: unknown) => Static<typeof searchParameters>,
	parameters: searchParameters,
} as const;

export const fetchContentDefinition = {
	name: "fetch_content",
	label: "Fetch Content",
	description: "Fetch up to 6 URLs and extract readable content as Markdown.",
	promptSnippet: "Use to fetch readable content from a URL.",
	parameters: Type.Object({
		url: Type.Optional(Type.String({ maxLength: MAX_URL_CHARS, description: "One URL to fetch." })),
		urls: Type.Optional(Type.Array(Type.String({ maxLength: MAX_URL_CHARS }), { maxItems: MAX_URLS, description: "Up to 6 URLs." })),
	}),
} as const;

export const getSearchContentDefinition = {
	name: "get_search_content",
	label: "Get Search Content",
	description: "Retrieve bounded stored search or fetched content.",
	promptSnippet: "Use for a bounded continuation or a literal text match.",
	parameters: Type.Object({
		responseId: Type.String({ minLength: 1, maxLength: 256, description: "Stored response ID." }),
		query: Type.Optional(Type.String({ maxLength: MAX_QUERY_CHARS, description: "Select a stored query." })),
		queryIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_QUERIES - 1, description: "Stored query index." })),
		url: Type.Optional(Type.String({ maxLength: MAX_URL_CHARS, description: "Select a stored URL." })),
		urlIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_URLS - 1, description: "Stored URL index." })),
		offset: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_OFFSET, description: "Character offset for the next slice." })),
		limit: Type.Optional(Type.Integer({ minimum: MIN_INLINE_CONTENT_CHARS, maximum: MAX_INLINE_CONTENT_CHARS, default: DEFAULT_MAX_INLINE_CONTENT_CHARS, description: "Maximum returned characters; capped by the maxInlineContentChars setting (default 12000)." })),
		findText: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_FIND_TEXT_CHARS, description: "One literal, case-insensitive text match." })),
	}),
} as const;
