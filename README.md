# The Last Harness Web Access

`@diegopetrucci/pi-web-access@0.29.6` is a **The Last Harness (tlh)** selective fork for the compatible upstream Pi coding-agent runtime. It is a security and token-efficiency port based on upstream `nicobailon/pi-web-access@192ac18` (the upstream v0.29.0 release-preparation commit). It is **not** feature parity with upstream v0.29.0.

Only Exa search and bounded local URL extraction are included. The package registers exactly three tools, requires an isolated `PI_CODING_AGENT_DIR`, and does not provide the broader upstream provider, media, repository, browser-cookie, curator, or summary workflows.

## Install

Use stable Node.js **22.23.4+ (22.x), 24.22.1+ (24.x), or 26.15.1+ (26.x)**. Other release lines and prereleases are unsupported. If you use Node 26, upgrade the host and restart Pi before using web access.

Keep the host patched independently of the extension. Use this command to install the extension in a compatible isolated profile.

```bash
pi install npm:@diegopetrucci/pi-web-access@0.29.6
```

Set an absolute profile path before using any tool.

```bash
export PI_CODING_AGENT_DIR=/absolute/path/to/tlh-profile
```

The variable is mandatory. There is no fallback to `~/.pi`, `XDG_CONFIG_HOME`, or a legacy profile path.

### Host compatibility

The package declares `typebox` as a host-provided peer (`*`) so the compatible host loader can alias it to the host's own runtime module. The exact `typebox@1.3.27` entry is development-only for reproducible typechecking; it is not bundled or installed as a private runtime copy. The direct `undici` dependency requires `8.12.2` or newer.

LinkeDOM's `htmlparser2@10.1.0` dependency requests [an affected version of `domutils`](https://github.com/advisories/GHSA-42h4-gpjh-8xhf). [npm applies overrides only in the root project](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#overrides). For an npm-managed host, merge the following into the host's root `package.json` before installing. Verify the resolved version with `npm ls domutils` and run `npm audit --omit=dev`.

```json
{
  "overrides": {
    "htmlparser2@10.1.0": { "domutils": "4.1.2" }
  }
}
```

## Tools

### `web_search`

Searches Exa and returns bounded source titles and URLs. Provider snippets are stored for explicit `get_search_content` retrieval when a response ID is provided. It accepts one `query` or up to four `queries`, returns 1–10 results per query (default 5), and supports `recencyFilter` (`day`, `week`, `month`, or `year`) and hostname `domainFilter`. Search output is capped at 16,000 characters. It never performs automatic page fetching or hidden model calls.

### `fetch_content`

Fetches up to six `http://` or `https://` URLs and extracts readable Markdown locally. It supports only the `url` and `urls` parameters. Git repositories, PDFs, images, audio/video, local files, browser cookies, and hosted extraction services are not special-cased or included.

If React Server Component data exceeds the parser's input limits, the extracted text starts with a warning. Paging cannot recover omitted chunks.

### `get_search_content`

Retrieves stored search or fetch material using a `responseId` and a query/URL selector. For a stored fetch with one URL, `url` and `urlIndex` may be omitted; multiple stored URLs still require an explicit selector. Likewise, a stored search with exactly one query may omit `query` and `queryIndex`; multi-query searches still require one. It supports bounded, line-aware continuation with `offset` and `limit`, or one case-insensitive literal `findText` match. A response ID is exposed only when stored material was omitted or truncated from the preceding tool result.

Use the suggested `offset` for the next page. Offsets count UTF-16 code units, and a position inside a surrogate pair is invalid. Pagination can recover only the text retained at extraction. A hard extraction limit of 1,000,000 code units applies before pagination.

## Isolated settings and cache

The only supported settings file is:

```text
$PI_CODING_AGENT_DIR/extensions/pi-web-access/settings.json
```

The only supported fetched-content cache is:

```text
$PI_CODING_AGENT_DIR/cache/pi-web-access/
```

The settings file is optional; the absolute `PI_CODING_AGENT_DIR` is not. Settings are read for each request. Supported settings are exactly:

```json
{
  "exaApiKey": "exa-...",
  "fetch": {
    "timeout": 30
  },
  "fetchContent": {
    "preferMarkdown": false,
    "userAgent": "my-agent/1.0",
    "domainPolicy": {
      "allow": ["docs.example.com"],
      "deny": ["private.example.com"]
    }
  },
  "maxInlineContentChars": 12000
}
```

- `exaApiKey` is a non-empty Exa API key. Precedence is isolated `exaApiKey`, then `EXA_API_KEY`, then keyless Exa MCP. An empty setting falls through to the environment; invalid values fail closed.
- `fetch.timeout` is an integer number of seconds from 1 through 120; the default is 30. It is the outbound request and extraction timeout.
- `fetchContent.domainPolicy` contains optional hostname arrays `allow` and `deny`. An `allow` list restricts fetches to matching domains; `deny` wins, and subdomains match. Wildcards are not accepted. This policy applies to `fetch_content`, not Exa's fixed provider endpoints.
- `fetchContent.preferMarkdown` is a boolean, off by default. When `true`, `fetch_content` asks servers for Markdown first. Sites that support it return their own Markdown, which can preserve headings and code samples that readable extraction drops. That Markdown is often 1.5-2.4x larger than readable extraction and may begin with front matter, including site-written agent instructions. There is no second request if the Markdown is short.
- `fetchContent.userAgent` is an optional string of 1-512 printable ASCII characters (no control characters or non-ASCII); invalid values fail the fetch before any request. It is unset by default, so the honest `pi-web-access-tlh` is sent. It applies only to `fetch_content` page requests (including redirect hops), not Exa. In testing on 10 common sites, browser User-Agents did not change bot-detection 403s, and setting a browser string means impersonating a browser.
- `maxInlineContentChars` is an integer from 512 through 30,000; the default is 12,000. It bounds inline fetch and retrieval pages.

No other configuration keys, custom provider endpoints, credential commands, or proxy settings are supported.

## Provider and network behavior

With a key, `web_search` sends bounded search requests to Exa's fixed `https://api.exa.ai/search` endpoint. Without a key, it sends JSON-RPC search requests to `https://mcp.exa.ai/mcp` without credentials. Keyless MCP still requires outbound network access; it is not an offline mode. The implementation does not use Exa `/answer`, other providers, automatic content retrieval, or local usage accounting.

If the keyless MCP endpoint reports an incompatible advanced search, the extension retries the basic search with the original query and result count. The basic search omits domain and recency filters.

`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` are not interpreted. There is no proxy or environment-proxy support. Requests use direct transport through the package's guarded HTTP path.

## Privacy and security limits

- Search queries and filters go to Exa; a configured API key is sent only to Exa's API endpoint. Keyless requests contain no Exa API key.
- Requested page URLs go to their origins. Page extraction and Defuddle fallback run locally; this package sends no page to an LLM or hosted extraction service and has no telemetry or hidden model turn.
- API keys are not included in tool output or diagnostics. Fetched content is kept in memory and in the local cache, not uploaded by the package.
- Remote requests allow only HTTP(S), reject credentials in URLs, block loopback/private/reserved addresses and local hostname suffixes, resolve DNS before connecting, and pin the checked public address at connection time.
- Redirects are manual, limited to five hops, and revalidated on every hop. `Authorization` and `x-api-key` headers are removed on cross-origin redirects.
- A shared budget permits six provider/page operations per agent run and resets at `agent_start`. Each response is capped at 5 MiB; extraction output is capped at 1,000,000 characters; search output is capped at 16,000 characters.
- Fetched-content cache entries expire after one hour and are limited to 128 entries and 128 MiB aggregate. The cache directory is mode 0700 and cache files are mode 0600.

## Removed workflows

This release does not register or ship `code_search`, `source_check`, aliases, curator or `/websearch` flows, summary-review/result-review workflows, background `includeContent` fetching, provider fallbacks, GitHub/PDF/video workflows, browser-cookie access, bundled research skills, or media assets. The only registered tools are the three listed above.

## Remove or undo

To undo the installation, remove `@diegopetrucci/pi-web-access@0.29.6` from the compatible host runtime using its package manager. Then remove only the package-owned profile data if it is no longer needed:

```bash
rm -f "$PI_CODING_AGENT_DIR/extensions/pi-web-access/settings.json"
rm -rf "$PI_CODING_AGENT_DIR/cache/pi-web-access"
```

Unset `PI_CODING_AGENT_DIR` or remove the extension through the host runtime if the profile should no longer load it. These steps do not alter any external service or shared profile data outside the two package-owned paths.

## Release handoff

The [release workflow](https://github.com/diegopetrucci/pi-web-access/actions/runs/51154947676) published [`@diegopetrucci/pi-web-access@0.29.6`](https://www.npmjs.com/package/@diegopetrucci/pi-web-access/v/0.29.6) from the signed [`tlh-v0.29.6`](https://github.com/diegopetrucci/pi-web-access/tree/tlh-v0.29.6) tag with npm provenance.

The [TLH extension manifest](https://github.com/diegopetrucci/the-last-harness/blob/main/config/default-extensions.json) selects the version bundled with TLH.

See [`SECURITY.md`](SECURITY.md) for reporting guidance and the [repository release procedure](https://github.com/diegopetrucci/pi-web-access/blob/main/docs/RELEASING.md) for the trusted-publishing handoff.
