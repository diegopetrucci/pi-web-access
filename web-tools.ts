import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { fetchAllContent, type ExtractedContent } from "./extract.ts";
import type { FetchImplementation } from "./ssrf-protection.ts";
import {
	getMaxInlineContentChars,
	MIN_INLINE_CONTENT_CHARS,
	requireAgentDir,
} from "./settings.ts";
import { resetRequestOperations } from "./request-budget.ts";
import { safeTruncate, splitsPair } from "./text-bounds.ts";
import {
	webSearchDefinition, fetchContentDefinition, getSearchContentDefinition,
	MAX_FIND_TEXT_CHARS, MAX_OFFSET, MAX_URLS,
} from "./tool-definitions.ts";
import {
	MAX_EXA_QUERIES,
	MAX_EXA_QUERY_CHARS,
	MAX_EXA_URL_CHARS,
	searchWithExa,
	type SearchResult,
} from "./exa.ts";
import {
	clearResults,
	generateId,
	getResult,
	restoreFromSession,
	storeResult,
	storeFetchedContentResult,
	type QueryResultData,
	type StoredSearchData,
} from "./storage.ts";

const MAX_SEARCH_OUTPUT_CHARS = 16_000;
const MAX_FIND_MATCHES = 5;
const MAX_FIND_OUTPUT_CHARS = 8_000;
const MAX_DIAGNOSTIC_CHARS = 600;
const CONTEXT_CHARS = 400;

function boundedDiagnostic(value: unknown): string {
	const message = value instanceof Error ? value.message : String(value);
	const normalized = message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	return safeTruncate(normalized, MAX_DIAGNOSTIC_CHARS) || "Request failed";
}

function normalizeList(raw: unknown[], maxLength: number, maxItems: number): string[] {
	const normalized: string[] = [];
	for (const value of raw) {
		if (typeof value !== "string") continue;
		const trimmed = value.trim();
		if (!trimmed || trimmed.length > maxLength) continue;
		normalized.push(trimmed);
		if (normalized.length >= maxItems) break;
	}
	return normalized;
}

function normalizeQueryList({ query, queries }: { query?: unknown; queries?: unknown }): string[] {
	const raw = Array.isArray(queries) && queries.length ? queries : [query];
	return normalizeList(raw, MAX_EXA_QUERY_CHARS, MAX_EXA_QUERIES);
}

function normalizeUrlList({ url, urls }: { url?: unknown; urls?: unknown }): string[] {
	return normalizeList(Array.isArray(urls) ? urls : [url], MAX_EXA_URL_CHARS, MAX_URLS);
}

function formatSearchSummary(results: SearchResult[]): string {
	if (results.length === 0) return "No results found.";
	return results.map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}`).join("\n\n");
}

function formatFullResults(queryData: QueryResultData): string {
	let output = `## Results for: "${queryData.query}"\n\n`;
	for (const result of queryData.results) {
		output += `### ${result.title}\n${result.url}`;
		if (result.snippet) output += `\n\n${result.snippet}`;
		output += "\n\n";
	}
	return output.trimEnd();
}

function wholeEnd(text: string, start: number, end: number): number {
	if (!splitsPair(text, end)) return end;
	return end - 1 > start ? end - 1 : end + 1;
}

function lineAwareEnd(text: string, start: number, desiredEnd: number): number {
	const boundedEnd = Math.min(text.length, Math.max(start + 1, desiredEnd));
	if (boundedEnd >= text.length) return text.length;
	const boundary = text.lastIndexOf("\n", boundedEnd - 1);
	const minimum = start + Math.max(1, Math.floor((boundedEnd - start) * 0.8));
	return boundary >= minimum ? boundary + 1 : wholeEnd(text, start, boundedEnd);
}

interface PageSlice {
	text: string;
	endOffset: number;
	returnedChars: number;
	hasMore: boolean;
}

/** Keep a continuation page line-aware while reserving space for its guidance. */
function makePageSlice(
	content: string,
	offset: number,
	limit: number,
	maxOutput: number,
	prefix: string,
	continuation: (nextOffset: number) => string,
): PageSlice {
	const remaining = content.length - offset;
	const ending = offset > 0 ? `\n\n[Showing ${offset}-${content.length} of ${content.length}.]` : "";
	if (remaining <= limit && remaining + ending.length <= maxOutput) {
		const heading = prefix.length + remaining + ending.length <= maxOutput ? prefix : "";
		return {
			text: heading + content.slice(offset) + ending,
			endOffset: content.length,
			returnedChars: remaining,
			hasMore: false,
		};
	}

	// Reserve the widest possible offset once. Fitting to the last estimate can
	// oscillate at a power of ten when the next digit costs one source character.
	const latestEnd = Math.min(content.length, offset + limit);
	const available = maxOutput - continuation(latestEnd).length;
	const firstUnits = splitsPair(content, offset + 1) ? 2 : 1;
	const heading = prefix.length + firstUnits <= available ? prefix : "";
	const end = lineAwareEnd(content, offset, Math.min(latestEnd, offset + available - heading.length));
	return {
		text: heading + content.slice(offset, end) + continuation(end),
		endOffset: end,
		returnedChars: end - offset,
		hasMore: true,
	};
}

function boundSearchOutput(text: string, retrieval?: string, label = "More"): { text: string; truncated: boolean; returnedChars: number } {
	const continuation = retrieval ? `\n\n[${label}: ${retrieval}]` : "";
	if (text.length + continuation.length <= MAX_SEARCH_OUTPUT_CHARS) {
		return { text: text + continuation, truncated: false, returnedChars: text.length };
	}
	const marker = retrieval ? `\n\n[Truncated; ${retrieval}]` : "\n\n[Truncated.]";
	const end = lineAwareEnd(text, 0, MAX_SEARCH_OUTPUT_CHARS - marker.length);
	return { text: text.slice(0, end) + marker, truncated: true, returnedChars: end };
}

interface FindResult {
	text: string;
	matchCount: number;
	returnedMatches: number;
}

function findLiteralPassages(source: string, needle: string): FindResult {
	// Use indices in the original string. Lowercasing can expand a single character.
	const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
	const passages: string[] = [];
	let matchCount = 0;
	for (const match of source.matchAll(pattern)) {
		matchCount++;
		if (passages.length >= MAX_FIND_MATCHES) continue;
		let start = Math.max(0, match.index - CONTEXT_CHARS);
		if (splitsPair(source, start)) start++;
		const end = wholeEnd(source, start, Math.min(source.length, match.index + match[0].length + CONTEXT_CHARS));
		const excerpt = source.slice(start, end).replace(/\s+/g, " ").trim();
		passages.push(`${matchCount}. ${start ? "…" : ""}${excerpt}${end < source.length ? "…" : ""}`);
	}
	if (!matchCount) return { text: "No matching text found.", matchCount, returnedMatches: 0 };
	const returnedMatches = passages.length;
	const sections = [`Case-insensitive matches for ${JSON.stringify(needle)} (${matchCount} total):`, ...passages];
	if (matchCount > returnedMatches) sections.push(`Showing ${returnedMatches} of ${matchCount} matches.`);
	return { text: sections.join("\n\n"), matchCount, returnedMatches };
}

function inputValue(value: unknown): string {
	if (typeof value === "string") return safeTruncate(value, 120);
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return "invalid";
}

function errorResult(text: string, details: Record<string, unknown>): Record<string, unknown> {
	return { content: [{ type: "text", text }], details, isError: true };
}

interface ResolvedContentLimit {
	/** Effective limit used to build the page. */
	limit: number;
	/** Original request, present only when clamping changed it. */
	requestedLimit?: number;
}

/**
 * Validate a requested limit and clamp it to the configured maximum, so an
 * over-max request still returns content instead of burning a retry.
 */
function resolveContentLimit(requested: unknown, maxInlineContentChars: number): ResolvedContentLimit | null {
	if (typeof requested !== "number" || !Number.isInteger(requested) || requested < MIN_INLINE_CONTENT_CHARS) return null;
	const limit = Math.min(requested, maxInlineContentChars);
	return limit === requested ? { limit } : { limit, requestedLimit: requested };
}

function invalidContentLimitResult(requested: unknown, maxInlineContentChars: number): Record<string, unknown> {
	return errorResult(`Error: Invalid content limit (allowed ${MIN_INLINE_CONTENT_CHARS}-${maxInlineContentChars}).`, {
		error: "Invalid limit",
		limit: inputValue(requested),
		minLimit: MIN_INLINE_CONTENT_CHARS,
		maxLimit: maxInlineContentChars,
	});
}

function textFromResult(result: any): string {
	const parts = result?.content as Array<{ type?: string; text?: string }> | undefined;
	const part = parts?.find((candidate) => candidate?.type === "text");
	return typeof part?.text === "string" ? part.text : "";
}

export interface WebToolsOptions {
	/** Explicit transport for focused runtime integration tests; production omits it. */
	fetch?: FetchImplementation;
}

export default function (pi: ExtensionAPI, options: WebToolsOptions = {}) {
	function storeAndPublishSearch(results: QueryResultData[]): string {
		const id = generateId();
		const data: StoredSearchData = {
			id,
			type: "search",
			timestamp: Date.now(),
			queries: results,
		};
		storeResult(id, data);
		pi.appendEntry("web-search-results", data);
		return id;
	}

	function appendFetchedResult(responseId: string, results: ExtractedContent[]): StoredSearchData {
		const data = {
			id: responseId,
			type: "fetch",
			timestamp: Date.now(),
			urls: results,
		} satisfies StoredSearchData;
		const sessionData = storeFetchedContentResult(responseId, data);
		pi.appendEntry("web-search-results", sessionData);
		return sessionData;
	}

	pi.on("agent_start", () => {
		resetRequestOperations();
	});

	pi.on("session_start", (_event, ctx) => {
		restoreFromSession(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		restoreFromSession(ctx);
	});
	pi.on("session_shutdown", () => {
		clearResults();
	});

	pi.registerTool({
		...webSearchDefinition,
		async execute(_toolCallId, params, signal, onUpdate): Promise<any> {
			requireAgentDir();
			const queryList = normalizeQueryList(params);
			if (queryList.length === 0) {
				return errorResult("Error: No query provided.", { error: "No query provided" });
			}

			const searchResults: QueryResultData[] = new Array(queryList.length);
			let nextIndex = 0;
			const searchOne = async (): Promise<void> => {
				while (true) {
					const index = nextIndex++;
					if (index >= queryList.length) return;
					const query = queryList[index];
					onUpdate?.({
						content: [{ type: "text", text: `Searching ${index + 1}/${queryList.length}...` }],
						details: { phase: "search", progress: index / queryList.length },
					});
					try {
						const result = await searchWithExa(query, {
							numResults: params.numResults,
							recencyFilter: params.recencyFilter,
							domainFilter: params.domainFilter,
							signal,
							...(options.fetch ? { fetch: options.fetch } : {}),
						});
						searchResults[index] = result
							? { query, results: result.results, error: null }
							: { query, results: [], error: "No results returned" };
					} catch (err) {
						searchResults[index] = { query, results: [], error: boundedDiagnostic(err) };
					}
				}
			};
			await Promise.all(Array.from({ length: Math.min(3, queryList.length) }, () => searchOne()));

			let output = "";
			const summaryEnds: number[] = [];
			for (const [index, result] of searchResults.entries()) {
				if (index) output += "\n\n";
				if (queryList.length > 1) output += `## Query: "${result.query}"\n\n`;
				output += result.error ? "Search failed for this query." : formatSearchSummary(result.results);
				summaryEnds.push(output.length);
			}

			const searchId = storeAndPublishSearch(searchResults);
			const firstOmittedQuery = (end: number) => searchResults.findIndex(({ results }, index) =>
				results.length > 0 && (summaryEnds[index] > end || results.some(source => source.snippet.length > 0)),
			);
			let presentation = boundSearchOutput(output);
			const queryIndex = firstOmittedQuery(presentation.returnedChars);
			if (queryIndex >= 0) {
				const withHint = (index: number) => boundSearchOutput(output, `get_search_content({responseId:"${searchId}",queryIndex:${index}})`);
				presentation = withHint(queryIndex);
				// The hint can displace an earlier citation. All four indices occupy one digit.
				const first = firstOmittedQuery(presentation.returnedChars);
				if (first !== queryIndex) presentation = withHint(first);
			}
			const errors = searchResults
				.filter((result) => result.error)
				.map((result) => ({ query: safeTruncate(result.query, MAX_EXA_QUERY_CHARS), error: boundedDiagnostic(result.error) }));
			const successfulQueries = searchResults.filter((result) => !result.error).length;
			return {
				content: [{ type: "text", text: presentation.text }],
				...(successfulQueries === 0 ? { isError: true } : {}),
				details: {
					queries: queryList,
					queryCount: queryList.length,
					successfulQueries,
					totalResults: searchResults.reduce((sum, result) => sum + result.results.length, 0),
					...(errors.length > 0 ? { errors } : {}),
					...(queryIndex >= 0 ? { responseId: searchId } : {}),
					...(presentation.truncated ? { truncated: true, originalChars: output.length, returnedChars: presentation.returnedChars } : {}),
				},
			};
		},

		renderCall(args, theme) {
			const queryList = normalizeQueryList(args);
			if (queryList.length === 0) return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("error", "(no query)"), 0, 0);
			if (queryList.length === 1) {
				const display = queryList[0].length > 60 ? safeTruncate(queryList[0], 57) + "..." : queryList[0];
				return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `"${display}"`), 0, 0);
			}
			return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `${queryList.length} queries`), 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = (result?.details ?? {}) as {
				queryCount?: number;
				successfulQueries?: number;
				totalResults?: number;
				errors?: Array<{ query?: string; error?: string }>;
				error?: string;
				phase?: string;
				progress?: number;
			};
			if (isPartial) {
				const progress = details.progress ?? 0;
				const bar = "█".repeat(Math.floor(progress * 10)) + "░".repeat(10 - Math.floor(progress * 10));
				return new Text(theme.fg("accent", `[${bar}] ${details.phase || "searching"}`), 0, 0);
			}
			if (details.error) return new Text(theme.fg("error", `Error: ${boundedDiagnostic(details.error)}`), 0, 0);
			const queryInfo = details.queryCount === 1 ? "" : `${details.successfulQueries ?? 0}/${details.queryCount ?? 0} queries, `;
			const status = details.successfulQueries === 0
				? theme.fg("error", "Search failed")
				: theme.fg("success", `${queryInfo}${details.totalResults ?? 0} sources`);
			if (!expanded) return new Text(status, 0, 0);
			const lines = [status];
			for (const diagnostic of details.errors?.slice(0, 4) ?? []) {
				lines.push(theme.fg("error", `${diagnostic.query ?? "query"}: ${boundedDiagnostic(diagnostic.error)}`));
			}
			const text = textFromResult(result);
			if (text) lines.push(theme.fg("dim", safeTruncate(text, 500)));
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	pi.registerTool({
		...fetchContentDefinition,
		async execute(_toolCallId, params, signal, onUpdate): Promise<any> {
			requireAgentDir();
			const maxInlineContentChars = getMaxInlineContentChars();
			const urlList = normalizeUrlList(params);
			if (urlList.length === 0) return errorResult("Error: No URL provided.", { error: "No URL provided" });

			onUpdate?.({
				content: [{ type: "text", text: `Fetching ${urlList.length} URL(s)...` }],
				details: { phase: "fetch", progress: 0 },
			});

			let fetchResults: ExtractedContent[];
			try {
				fetchResults = await fetchAllContent(urlList, signal, {
					toolNames: { webSearch: "web_search", fetchContent: "fetch_content" },
					...(options.fetch ? { fetch: options.fetch } : {}),
				});
			} catch (err) {
				return errorResult("Unable to fetch content.", { error: boundedDiagnostic(err), urls: urlList });
			}
			const successful = fetchResults.filter((result) => !result.error).length;
			const totalChars = fetchResults.reduce((sum, result) => sum + result.content.length, 0);
			const responseId = generateId();
			const sessionData = appendFetchedResult(responseId, fetchResults);
			const diagnostics = fetchResults
				.filter((result) => result.error)
				.map((result) => ({ url: safeTruncate(result.url, MAX_EXA_URL_CHARS), error: boundedDiagnostic(result.error) }));
			const cacheError = sessionData.fetchCacheError ? boundedDiagnostic(sessionData.fetchCacheError) : undefined;

			if (urlList.length === 1) {
				const result = fetchResults[0];
				if (result.error) {
					return errorResult("Unable to fetch content.", {
						urls: urlList,
						urlCount: 1,
						successful: 0,
						error: boundedDiagnostic(result.error),
						...(cacheError ? { cacheError } : {}),
					});
				}

				const page = makePageSlice(
					result.content,
					0,
					maxInlineContentChars,
					maxInlineContentChars,
					"",
					(nextOffset) => `[More: get_search_content({responseId:"${responseId}",urlIndex:0,offset:${nextOffset}})]`,
				);
				return {
					content: [{ type: "text", text: page.text }],
					details: {
						urls: urlList,
						urlCount: 1,
						successful: 1,
						totalChars: result.content.length,
						title: result.title,
						truncated: page.hasMore,
						...(page.hasMore ? { responseId } : {}),
						...(cacheError ? { cacheError } : {}),
					},
				};
			}

			let summary = "## Fetched URLs\n\n";
			for (const result of fetchResults) {
				if (result.error) summary += `- ${result.url}: Fetch failed.\n`;
				else summary += `- ${result.title || result.url} (${result.content.length} chars)\n`;
			}
			const urlIndex = fetchResults.findIndex((result) => !result.error && result.content.length > 0);
			const retrieval = urlIndex < 0 ? undefined : `get_search_content({responseId:"${responseId}",urlIndex:${urlIndex}})`;
			const bounded = boundSearchOutput(summary.trimEnd(), retrieval, "Stored");
			return {
				content: [{ type: "text", text: bounded.text }],
				...(successful === 0 ? { isError: true } : {}),
				details: {
					urls: urlList,
					urlCount: urlList.length,
					successful,
					totalChars,
					...(retrieval ? { responseId } : {}),
					...(bounded.truncated ? { truncated: true } : {}),
					...(diagnostics.length > 0 ? { errors: diagnostics } : {}),
					...(cacheError ? { cacheError } : {}),
				},
			};
		},

		renderCall(args, theme) {
			const urlList = normalizeUrlList(args);
			if (urlList.length === 0) return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("error", "(no URL)"), 0, 0);
			if (urlList.length === 1) {
				const display = urlList[0].length > 60 ? safeTruncate(urlList[0], 57) + "..." : urlList[0];
				return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("accent", display), 0, 0);
			}
			return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("accent", `${urlList.length} URLs`), 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = (result?.details ?? {}) as {
				urlCount?: number;
				successful?: number;
				error?: string;
				totalChars?: number;
				title?: string;
				truncated?: boolean;
				errors?: Array<{ url?: string; error?: string }>;
				cacheError?: string;
				phase?: string;
				progress?: number;
			};
			if (isPartial) {
				const progress = details.progress ?? 0;
				const bar = "█".repeat(Math.floor(progress * 10)) + "░".repeat(10 - Math.floor(progress * 10));
				return new Text(theme.fg("accent", `[${bar}] ${details.phase || "fetching"}`), 0, 0);
			}
			if (details.error) return new Text(theme.fg("error", `Error: ${boundedDiagnostic(details.error)}`), 0, 0);
			if (details.urlCount === 1) {
				let status = theme.fg("success", details.title || "Content") + theme.fg("muted", ` (${details.totalChars ?? 0} chars)`);
				if (details.truncated) status += theme.fg("warning", " [truncated]");
				if (!expanded) return new Text(status, 0, 0);
				const text = textFromResult(result);
				const cache = details.cacheError ? `\n${theme.fg("error", `Cache: ${boundedDiagnostic(details.cacheError)}`)}` : "";
				return new Text(`${status}${cache}\n${theme.fg("dim", safeTruncate(text, 500))}`, 0, 0);
			}
			const color = (details.successful ?? 0) > 0 ? "success" : "error";
			const status = theme.fg(color, `${details.successful ?? 0}/${details.urlCount ?? 0} URLs`);
			if (!expanded) return new Text(status, 0, 0);
			const lines = [status];
			for (const diagnostic of details.errors?.slice(0, 6) ?? []) {
				lines.push(theme.fg("error", `${diagnostic.url ?? "URL"}: ${boundedDiagnostic(diagnostic.error)}`));
			}
			if (details.cacheError) lines.push(theme.fg("error", `Cache: ${boundedDiagnostic(details.cacheError)}`));
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	pi.registerTool({
		...getSearchContentDefinition,
		async execute(_toolCallId, rawParams): Promise<any> {
			requireAgentDir();
			const maxInlineContentChars = getMaxInlineContentChars();
			const params = rawParams as Record<string, unknown>;
			const responseId = typeof params.responseId === "string" ? params.responseId : "";
			if (!responseId || responseId.length > 256) return errorResult("Error: A valid response ID is required.", { error: "Invalid responseId" });

			const findText = params.findText;
			if (findText !== undefined && (typeof findText !== "string" || findText.length === 0 || findText.length > MAX_FIND_TEXT_CHARS || findText.trim().length === 0)) {
				return errorResult("Error: Invalid findText.", { error: "findText must be one non-empty bounded string" });
			}
			const data = getResult(responseId);
			if (!data) return errorResult("Stored content was not found.", { error: "Not found", responseId });

			const present = (content: string, selector: string, metadata: Record<string, unknown>, heading = "") => {
				const contentLength = content.length;
				const details = { responseId, ...metadata, contentLength };
				if (typeof findText === "string") {
					const { text, matchCount, returnedMatches } = findLiteralPassages(content, findText);
					const prefix = heading.length + text.length <= MAX_FIND_OUTPUT_CHARS ? heading : "";
					return {
						content: [{ type: "text", text: safeTruncate(prefix + text, MAX_FIND_OUTPUT_CHARS) }],
						details: { ...details, matchCount, returnedMatches },
					};
				}

				const { offset = 0, limit = maxInlineContentChars } = params;
				if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > contentLength ||
					offset > MAX_OFFSET || splitsPair(content, offset)) {
					return errorResult("Error: Invalid content offset.", { error: "Invalid offset", offset: inputValue(offset), contentLength });
				}
				const resolved = resolveContentLimit(limit, maxInlineContentChars);
				if (!resolved) return invalidContentLimitResult(limit, maxInlineContentChars);
				const page = makePageSlice(content, offset, resolved.limit, maxInlineContentChars, heading,
					(nextOffset) => `[More: get_search_content({responseId:"${responseId}",${selector},offset:${nextOffset}})]`,
				);
				return {
					content: [{ type: "text", text: page.text }],
					details: {
						...details, offset, ...resolved, returnedChars: page.returnedChars,
						nextOffset: page.hasMore ? page.endOffset : null, truncated: page.hasMore,
					},
				};
			};

			if (data.type === "search" && Array.isArray(data.queries)) {
				let queryIndex = -1;
				if (typeof params.query === "string" && params.query.length > 0) {
					queryIndex = data.queries.findIndex((query) => query.query === params.query);
				} else if (typeof params.queryIndex === "number" && Number.isInteger(params.queryIndex)) {
					queryIndex = params.queryIndex;
				} else if (params.query === undefined && params.queryIndex === undefined && data.queries.length === 1) {
					queryIndex = 0;
				}
				const queryData = data.queries[queryIndex];
				if (!queryData) {
					const specified = params.query !== undefined || params.queryIndex !== undefined;
					return errorResult(
						specified ? "Stored query was not found." : "Specify query or queryIndex.",
						{
							error: specified ? "Query not found" : "No query specified",
							availableQueries: data.queries.slice(0, MAX_EXA_QUERIES).map((query, index) => ({ index, query: safeTruncate(query.query, MAX_EXA_QUERY_CHARS) })),
						},
					);
				}
				if (!Array.isArray(queryData.results)) return errorResult("Stored search content is invalid.", { error: "Invalid query data" });
				if (queryData.error) return errorResult("Stored search query failed.", { error: boundedDiagnostic(queryData.error), query: queryData.query });

				return present(formatFullResults(queryData), `queryIndex:${queryIndex}`, {
					query: safeTruncate(queryData.query, MAX_EXA_QUERY_CHARS), resultCount: queryData.results.length,
				});
			}

			if (data.type === "fetch" && Array.isArray(data.urls)) {
				let urlIndex = -1;
				if (typeof params.url === "string" && params.url.length > 0) {
					urlIndex = data.urls.findIndex((url) => url.url === params.url);
				} else if (typeof params.urlIndex === "number" && Number.isInteger(params.urlIndex)) {
					urlIndex = params.urlIndex;
				} else if (params.url === undefined && params.urlIndex === undefined && data.urls.length === 1) {
					urlIndex = 0;
				}
				const urlData = data.urls[urlIndex];
				if (!urlData) {
					const specified = params.url !== undefined || params.urlIndex !== undefined;
					return errorResult(
						specified ? "Stored URL was not found." : "Specify url or urlIndex.",
						{
							error: specified ? "URL not found" : "No URL specified",
							availableUrls: data.urls.slice(0, MAX_URLS).map((url, index) => ({ index, url: safeTruncate(url.url, MAX_EXA_URL_CHARS) })),
						},
					);
				}
				if (urlData.error) return errorResult("Stored fetched content is unavailable.", { error: boundedDiagnostic(urlData.error), url: urlData.url });

				const heading = urlData.title ? `# ${urlData.title}\n\n` : "";
				return present(urlData.content, `urlIndex:${urlIndex}`, { url: urlData.url, title: urlData.title }, heading);
			}

			return errorResult("Stored content has an invalid format.", { error: "Invalid data" });
		},

		renderCall(args, theme) {
			const input = args as { responseId?: string; query?: string; queryIndex?: number; url?: string; urlIndex?: number; offset?: number; findText?: string };
			let target = "";
			if (input.query) target = `query="${safeTruncate(input.query, 30)}"`;
			else if (input.queryIndex !== undefined) target = `queryIndex=${input.queryIndex}`;
			else if (input.url) target = input.url.length > 30 ? safeTruncate(input.url, 27) + "..." : input.url;
			else if (input.urlIndex !== undefined) target = `urlIndex=${input.urlIndex}`;
			if (input.offset !== undefined) target += `${target ? " @ " : "offset="}${input.offset}`;
			if (input.findText !== undefined) target += `${target ? " · " : ""}find`;
			const id = typeof input.responseId === "string" ? safeTruncate(input.responseId, 8) : "stored";
			return new Text(theme.fg("toolTitle", theme.bold("get_content ")) + theme.fg("accent", target || id), 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = (result?.details ?? {}) as { error?: string; query?: string; url?: string; title?: string; resultCount?: number; contentLength?: number; matchCount?: number; returnedMatches?: number };
			if (details.error) return new Text(theme.fg("error", `Error: ${boundedDiagnostic(details.error)}`), 0, 0);
			const status = details.query
				? theme.fg("success", `"${details.query}"`) + theme.fg("muted", ` (${details.resultCount ?? 0} results)`)
				: theme.fg("success", details.title || "Content") + theme.fg("muted", ` (${details.contentLength ?? 0} chars)`);
			if (!expanded) return new Text(status, 0, 0);
			const text = textFromResult(result);
			const matchInfo = details.matchCount === undefined ? "" : `\n${details.returnedMatches ?? 0}/${details.matchCount} passages`;
			return new Text(`${status}${matchInfo}\n${theme.fg("dim", safeTruncate(text, 500))}`, 0, 0);
		},
	});
}
