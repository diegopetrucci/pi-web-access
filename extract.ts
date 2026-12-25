import pLimit from "p-limit";
import { activityMonitor } from "./activity.ts";
import { getFetchTimeoutMs, getFetchUserAgent, getPreferMarkdown } from "./settings.ts";
import { fetchRemoteUrl, type FetchImplementation, type Lookup } from "./ssrf-protection.ts";
import { extractRSCContent } from "./rsc-extract.ts";
import { sanitizeInlineDataUris } from "./data-uri-sanitize.ts";
import { safeTruncate } from "./text-bounds.ts";

const CONCURRENT_LIMIT = 3;
const MIN_USEFUL_CONTENT = 500;
const MAX_EXTRACTION_TIMEOUT_MS = 120_000;

/** The transport has its own 5 MiB cap. This smaller stage cap also protects
 * parsers and the model-visible result from unusually large documents. */
export const MAX_EXTRACTION_OUTPUT_CHARS = 1_000_000;
const TRUNCATION_MARKER = "\n\n[Content truncated at the extraction limit. Remaining text permanently omitted.]";
const MAX_TITLE_CHARS = 1024;

const fetchLimit = pLimit(CONCURRENT_LIMIT);

export interface RegisteredToolNames {
	webSearch?: string;
	fetchContent?: string;
}

export interface ExtractedContent {
	url: string;
	title: string;
	content: string;
	error: string | null;
	mimeType?: string;
	status?: number;
}

export interface ExtractOptions {
	/** Extraction deadline; transport still applies its independent settings deadline. */
	timeoutMs?: number;
	/** Custom DNS resolver used by focused transport/extraction tests. */
	lookup?: Lookup;
	/** Explicit transport used by focused extraction/runtime integration tests. */
	fetch?: FetchImplementation;
	/** Registered names are used only to make 404/410 guidance actionable. */
	toolNames?: RegisteredToolNames;
}

class ExtractionDeadlineError extends Error {
	constructor() {
		super("The operation was aborted.");
		this.name = "ExtractionDeadlineError";
	}
}

class CallerAbortError extends Error {
	constructor() {
		super("Aborted");
		this.name = "AbortError";
	}
}

interface ExtractionDeadline {
	controller: AbortController;
	expired: () => boolean;
	finish: () => void;
	assert: () => void;
	run: <T>(work: () => Promise<T>) => Promise<T>;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function abortedResult(url: string): ExtractedContent {
	return { url, title: "", content: "", error: "Aborted" };
}

function timeoutResult(url: string): ExtractedContent {
	return { url, title: "", content: "", error: "The operation was aborted." };
}

export function resolveExtractionTimeoutMs(options?: Pick<ExtractOptions, "timeoutMs">): number {
	const configured = options?.timeoutMs ?? getFetchTimeoutMs();
	if (typeof configured !== "number" || !Number.isFinite(configured) || configured <= 0) {
		throw new Error("Extraction timeout must be a positive finite number of milliseconds");
	}
	return Math.min(MAX_EXTRACTION_TIMEOUT_MS, Math.max(1, Math.ceil(configured)));
}

function createDeadline(timeoutMs: number, parentSignal?: AbortSignal): ExtractionDeadline {
	const controller = new AbortController();
	let timedOut = false;
	let rejectDeadline: (reason: Error) => void = () => {};
	const promise = new Promise<never>((_, reject) => { rejectDeadline = reject; });
	// The race promise is intentionally marked handled. A response body or lazy
	// parser may finish after a deadline, but it must never create an unhandled
	// rejection or turn that late completion into a successful extraction.
	void promise.catch(() => undefined);
	const startedAt = Date.now();
	const abortForCaller = () => {
		if (timedOut) return;
		controller.abort();
		rejectDeadline(new CallerAbortError());
	};
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
		rejectDeadline(new ExtractionDeadlineError());
	}, timeoutMs);
	if (parentSignal?.aborted) abortForCaller();
	else parentSignal?.addEventListener("abort", abortForCaller, { once: true });

	const expired = () => timedOut || Date.now() - startedAt >= timeoutMs;
	const assert = () => {
		if (parentSignal?.aborted) throw new CallerAbortError();
		if (expired()) {
			timedOut = true;
			controller.abort();
			throw new ExtractionDeadlineError();
		}
	};
	const run = async <T>(work: () => Promise<T>): Promise<T> => {
		assert();
		return Promise.race([Promise.resolve().then(work), promise]);
	};
	const finish = () => {
		clearTimeout(timer);
		parentSignal?.removeEventListener("abort", abortForCaller);
	};
	return { controller, expired, finish, assert, run };
}

// Cloudflare interstitials served with HTTP 200. The header is authoritative for
// any text response; the body check is HTML-only and needs both challenge-platform
// markers so a generic "Just a moment..." page never matches.
function isCloudflareChallenge(response: Response, text: string, isHTML: boolean): boolean {
	if (response.status !== 200) return false;
	if (response.headers.get("cf-mitigated") === "challenge") return true;
	return isHTML &&
		/<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(text) &&
		text.includes("window._cf_chl_opt") &&
		text.includes("/cdn-cgi/challenge-platform/");
}

// HTML JavaScript MIME type essences; other types (JSON-LD, text/template, ...) are data blocks.
const JAVASCRIPT_MIME_TYPES = new Set([
	"application/ecmascript", "application/javascript", "application/x-ecmascript", "application/x-javascript",
	"text/ecmascript", "text/javascript", "text/javascript1.0", "text/javascript1.1", "text/javascript1.2",
	"text/javascript1.3", "text/javascript1.4", "text/javascript1.5", "text/jscript", "text/livescript",
	"text/x-ecmascript", "text/x-javascript",
]);

function isExecutableScriptType(type: string | null): boolean {
	const mime = (type ?? "").split(";")[0].trim().toLowerCase();
	return mime === "" || mime === "module" || JAVASCRIPT_MIME_TYPES.has(mime);
}

/** Removes non-rendered nodes, so pass a fresh parse. */
function visibleTextLength(document: Document): number {
	for (const node of document.querySelectorAll("script, style, noscript, template")) node.remove();
	return (document.body?.textContent ?? "").replace(/\s+/g, " ").trim().length;
}

/** Markdown length as text, without images and link targets. */
function markdownTextLength(markdown: string): number {
	return markdown
		.replace(/\]\([^)\s]*\)?/g, "]")
		.replace(/!\[[^\]]*\]?/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.length;
}

function isLikelyJSRendered(html: string): boolean {
	const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
	if (!bodyMatch) return false;
	const bodyText = bodyMatch[1]
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<[^>]+>/g, "")
		.replace(/\s+/g, " ")
		.trim();
	const scriptCount = [...html.matchAll(/<script\b([^>]*)>/gi)]
		.filter(([, attrs]) => isExecutableScriptType(attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? null))
		.length;
	return bodyText.length < 500 && scriptCount > 3;
}

function notFoundGuidance(
	status: number,
	statusText: string,
	toolNames?: RegisteredToolNames,
): string {
	const first = `HTTP ${status}: ${statusText || (status === 404 ? "Not Found" : "Gone")}`;
	const lines = [first, `The origin says this page does not exist (HTTP ${status}).`];
	if (toolNames?.webSearch && toolNames.fetchContent) {
		lines.push(`Use ${toolNames.webSearch} to find the current URL, then retry ${toolNames.fetchContent}.`);
	} else if (toolNames?.webSearch) {
		lines.push(`Use ${toolNames.webSearch} to find the current URL, then retry the fetch.`);
	} else {
		lines.push("Find the current URL and retry the fetch.");
	}
	return lines.join("\n");
}

function titleFromText(text: string, url: string): string {
	return extractHeadingTitle(text) || new URL(url).pathname.split("/").pop() || url;
}

/** Prefer a nearby complete line without discarding most of a long final line. */
export function boundExtractedText(text: string, maxChars = MAX_EXTRACTION_OUTPUT_CHARS): string {
	if (!Number.isInteger(maxChars) || maxChars <= 0) throw new Error("Text bound must be a positive integer");
	if (text.length <= maxChars) return text;
	const marker = maxChars > TRUNCATION_MARKER.length ? TRUNCATION_MARKER : "[truncated]".slice(0, maxChars);
	const budget = maxChars - marker.length;
	const newline = text.lastIndexOf("\n", budget);
	const end = budget - newline <= Math.min(1_024, budget / 5) ? newline : budget;
	return safeTruncate(text, end).trimEnd() + marker;
}

interface HtmlTools {
	parseHTML: (html: string) => { document: unknown };
	Readability: new (document: Document) => { parse: () => { title?: string; content?: string } | null };
	turndown: { turndown: (html: string) => string };
}

let htmlToolsPromise: Promise<HtmlTools> | undefined;
async function loadHtmlTools(): Promise<HtmlTools> {
	const [{ parseHTML }, readabilityModule, turndownModule] = await Promise.all([
		import("linkedom"),
		import("@mozilla/readability"),
		import("turndown"),
	]);
	const TurndownService = turndownModule.default;
	return {
		parseHTML: parseHTML as HtmlTools["parseHTML"],
		Readability: readabilityModule.Readability as unknown as HtmlTools["Readability"],
		turndown: new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }),
	};
}

function getHtmlTools(): Promise<HtmlTools> {
	htmlToolsPromise ??= loadHtmlTools();
	return htmlToolsPromise;
}

function isDefuddleConsoleError(args: unknown[]): boolean {
	const prefix = args[0];
	return prefix === "Defuddle" || (typeof prefix === "string" && /^Defuddle(?:\s|:)/.test(prefix));
}

async function extractWithDefuddle(
	text: string,
	url: string,
	parseHTML: HtmlTools["parseHTML"],
): Promise<{ title: string; content: string } | null> {
	const { Defuddle } = await import("defuddle/node");
	const { document } = parseHTML(text);
	Object.defineProperty(document, "location", {
		value: new URL(url),
		configurable: true,
	});

	let processingError: unknown;
	const originalConsoleError = console.error;
	console.error = (...args: unknown[]) => {
		if (isDefuddleConsoleError(args)) {
			if (args[0] === "Defuddle" && args[1] === "Error processing document:") processingError = args[2];
			return;
		}
		originalConsoleError(...args);
	};
	let resultPromise: Promise<{ title?: unknown; content?: unknown }>;
	try {
		// Defuddle's synchronous mode parses before returning its promise, so the
		// console interception stays local and does not swallow unrelated output.
		resultPromise = Defuddle(document as unknown as Document, url, { markdown: true, useAsync: false }) as Promise<{ title?: unknown; content?: unknown }>;
	} finally {
		console.error = originalConsoleError;
	}
	const result = await resultPromise;
	if (processingError !== undefined) throw new Error(`Defuddle failed to process document: ${errorMessage(processingError)}`);
	return typeof result.content === "string"
		? { title: typeof result.title === "string" ? result.title : "", content: result.content }
		: null;
}

async function cancelResponse(response: Response): Promise<void> {
	try { await response.body?.cancel(); } catch {}
}

function extractionResult(
	url: string,
	title: string | undefined,
	content: string,
	error: string | null,
	status?: number,
	mimeType?: string,
): ExtractedContent {
	// A multiline data URI can itself contain a Markdown heading.
	const sanitized = sanitizeInlineDataUris(content, "content").text;
	const pageTitle = title ?? titleFromText(sanitized, url);
	return {
		url,
		title: safeTruncate(sanitizeInlineDataUris(pageTitle, "title").text, MAX_TITLE_CHARS),
		content: boundExtractedText(sanitized),
		error,
		...(typeof status === "number" ? { status } : {}),
		...(mimeType ? { mimeType } : {}),
	};
}

async function extractViaHttp(
	url: string,
	signal: AbortSignal | undefined,
	options: ExtractOptions | undefined,
): Promise<ExtractedContent> {
	const activityId = activityMonitor.logStart({ type: "fetch", url });
	let deadline: ExtractionDeadline;
	try {
		deadline = createDeadline(resolveExtractionTimeoutMs(options), signal);
	} catch (err) {
		const message = errorMessage(err);
		activityMonitor.logError(activityId, message);
		return extractionResult(url, "", "", message);
	}

	try {
		const accept = getPreferMarkdown()
			? "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/xml;q=0.8,text/plain;q=0.7,*/*;q=0.6"
			: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7";
		const userAgent = getFetchUserAgent();
		const response = await deadline.run(() => fetchRemoteUrl(url, {
			signal: deadline.controller.signal,
			headers: {
				"Accept": accept,
				"Accept-Language": "en-US,en;q=0.9",
				"Cache-Control": "no-cache",
				...(userAgent ? { "User-Agent": userAgent } : {}),
			},
		}, {
			...(options?.lookup ? { lookup: options.lookup } : {}),
			...(options?.fetch ? { fetch: options.fetch } : {}),
		}));
		deadline.assert();

		const contentType = response.headers.get("content-type") || "";
		const normalizedContentType = contentType.toLowerCase();
		const mimeType = normalizedContentType.split(";", 1)[0]?.trim() || undefined;
		if (!response.ok) {
			await cancelResponse(response);
			activityMonitor.logComplete(activityId, response.status);
			const error = response.status === 404 || response.status === 410
				? notFoundGuidance(response.status, response.statusText, options?.toolNames)
				: `HTTP ${response.status}: ${response.statusText}`;
			return extractionResult(url, "", "", error, response.status, mimeType);
		}

		if (normalizedContentType.includes("application/octet-stream") ||
			normalizedContentType.includes("image/") ||
			normalizedContentType.includes("audio/") ||
			normalizedContentType.includes("video/") ||
			normalizedContentType.includes("application/zip") ||
			normalizedContentType.includes("application/pdf")) {
			await cancelResponse(response);
			activityMonitor.logComplete(activityId, response.status);
			return extractionResult(url, "", "", `Unsupported content type: ${mimeType || contentType}`, response.status, mimeType);
		}

		const text = await deadline.run(() => response.text());
		deadline.assert();
		const isHTML = normalizedContentType.includes("text/html") || normalizedContentType.includes("application/xhtml+xml");
		if (isCloudflareChallenge(response, text, isHTML)) {
			activityMonitor.logComplete(activityId, response.status);
			return extractionResult(url, "", "", `HTTP ${response.status}: Blocked by Cloudflare challenge page`, response.status, mimeType);
		}
		if (!isHTML) {
			activityMonitor.logComplete(activityId, response.status);
			return extractionResult(url, undefined, text, null, response.status, mimeType);
		}

		const tools = await deadline.run(() => getHtmlTools());
		deadline.assert();
		const { document } = tools.parseHTML(text);
		deadline.assert();
		const documentTitle = typeof (document as { title?: unknown }).title === "string"
			? (document as { title: string }).title.trim()
			: "";
		const article = new tools.Readability(document as Document).parse();
		deadline.assert();

		const title = article?.title || documentTitle;
		const content = article?.content ? tools.turndown.turndown(article.content) : "";
		deadline.assert();

		const tryDefuddle = async () => {
			// Keep Readability on parser failure. Even a failed synchronous parse
			// can run past the deadline before the timer gets a chance to fire.
			const result = await deadline.run(() => extractWithDefuddle(text, response.url || url, tools.parseHTML))
				.catch(() => null);
			deadline.assert();
			return result && result.content.length >= MIN_USEFUL_CONTENT ? result : null;
		};

		if (!article || content.length < MIN_USEFUL_CONTENT) {
			const rscResult = extractRSCContent(text);
			deadline.assert();
			if (rscResult && rscResult.content.length >= MIN_USEFUL_CONTENT) {
				activityMonitor.logComplete(activityId, response.status);
				const warning = rscResult.inputTruncated ? "[Page exceeded the extraction input limit. Some content was permanently omitted.]\n\n" : "";
				return extractionResult(url, rscResult.title || title, warning + rscResult.content, null, response.status, mimeType);
			}

			const defuddleResult = await tryDefuddle();
			if (defuddleResult) {
				activityMonitor.logComplete(activityId, response.status);
				return extractionResult(url, title || defuddleResult.title, defuddleResult.content, null, response.status, mimeType);
			}
		}

		activityMonitor.logComplete(activityId, response.status);
		if (!article) {
			const error = isLikelyJSRendered(text)
				? "Page appears to be JavaScript-rendered (content loads dynamically)"
				: "Could not extract readable content from HTML structure";
			return extractionResult(url, documentTitle, "", error, response.status, mimeType);
		}
		if (content.length < MIN_USEFUL_CONTENT) {
			const jsRendered = isLikelyJSRendered(text);
			const error = jsRendered
				? "Page appears to be JavaScript-rendered (content loads dynamically)"
				: "Extracted content appears incomplete";
			if (!jsRendered) {
				// Readability mutated `document`, so measure from a fresh parse. A static
				// page under the floor is complete once something was extracted.
				const { document: original } = tools.parseHTML(text);
				deadline.assert();
				const hasExecutableScript = [...(original as Document).querySelectorAll("script")]
					.some((script) => isExecutableScriptType(script.getAttribute("type")));
				const visibleChars = visibleTextLength(original as unknown as Document);
				deadline.assert();
				if (visibleChars < MIN_USEFUL_CONTENT && !hasExecutableScript && content.trim().length > 0) {
					return extractionResult(url, title, content, null, response.status, mimeType);
				}
			}
			return extractionResult(url, title, content, error, response.status, mimeType);
		}

		// Readability can keep one block of a page and still clear the floor; retry
		// with Defuddle when it kept under half of the visible text. A failure keeps
		// the Readability result; caller aborts and the deadline still propagate.
		const extractedText = markdownTextLength(content);
		const visibleText = visibleTextLength(tools.parseHTML(text).document as unknown as Document);
		deadline.assert();
		if (extractedText < visibleText * 0.5) {
			const defuddleResult = await tryDefuddle();
			if (defuddleResult && markdownTextLength(defuddleResult.content) >= extractedText * 1.5) {
				return extractionResult(url, title || defuddleResult.title, defuddleResult.content, null, response.status, mimeType);
			}
		}
		return extractionResult(url, title, content, null, response.status, mimeType);
	} catch (err) {
		const message = errorMessage(err);
		if (signal?.aborted || err instanceof CallerAbortError) {
			activityMonitor.logComplete(activityId, 0);
			return abortedResult(url);
		}
		if (err instanceof ExtractionDeadlineError || deadline.expired()) {
			activityMonitor.logComplete(activityId, 0);
			return timeoutResult(url);
		}
		if (message.toLowerCase().includes("abort") || message.toLowerCase().includes("timed out")) {
			activityMonitor.logComplete(activityId, 0);
		} else {
			activityMonitor.logError(activityId, message);
		}
		return extractionResult(url, "", "", message);
	} finally {
		deadline.finish();
	}
}

export function extractHeadingTitle(text: string): string | null {
	const match = text.match(/^#{1,2}\s+(.+)/m);
	if (!match) return null;
	const cleaned = match[1].replace(/\*+/g, "").trim();
	return cleaned || null;
}

export async function extractContent(
	url: string,
	signal?: AbortSignal,
	options?: ExtractOptions,
): Promise<ExtractedContent> {
	if (signal?.aborted) return abortedResult(url);
	try {
		new URL(url);
	} catch {
		return extractionResult(url, "", "", "Invalid URL");
	}
	return extractViaHttp(url, signal, options);
}

export async function fetchAllContent(
	urls: string[],
	signal?: AbortSignal,
	options?: ExtractOptions,
): Promise<ExtractedContent[]> {
	return Promise.all(urls.map((url) => fetchLimit(() => extractContent(url, signal, options))));
}
