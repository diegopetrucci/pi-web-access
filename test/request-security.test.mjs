import assert from "node:assert/strict";
import { createServer } from "node:http";
import tls from "node:tls";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { profile, setSettings } from "../test-support/profile.mjs";

import {
	CACHE_RELATIVE_PATH,
	getCacheDir,
	getDomainPolicy,
	getFetchTimeoutMs,
	getSettingsPath,
	readSettings,
	requireAgentDir,
} from "../settings.ts";
import { Agent, fetch as dependencyFetch } from "undici";
import {
	DEFAULT_FETCH,
	fetchRemoteUrl,
	isBlockedAddress,
	MAX_RESPONSE_BYTES,
	validateRemoteUrl,
	USER_AGENT,
} from "../ssrf-protection.ts";
import {
	remainingRequestOperations,
	resetRequestOperations,
} from "../request-budget.ts";

beforeEach(resetRequestOperations);

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const publicFetchOptions = (fetch) => ({ lookup: publicLookup, fetch });

test("the dependency Undici transport and Agent decode allowed Brotli responses", async () => {
	assert.equal(DEFAULT_FETCH, dependencyFetch);
	const expected = "A harmless compressed page from a permitted website.";
	const server = createServer((_request, response) => {
		response.writeHead(200, { "content-encoding": "br", "content-type": "text/plain" });
		response.end(brotliCompressSync(Buffer.from(expected)));
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const dispatcher = new Agent({ keepAliveTimeout: 1, maxCachedSessions: 0 });
	try {
		await profile();
		const response = await fetchRemoteUrl("https://example.com/page", {}, {
			lookup: publicLookup,
			// The explicit test transport maps a validated public URL to our
			// local fixture; production SSRF rules remain intact.
			fetch: (_url, init) => DEFAULT_FETCH(`http://127.0.0.1:${server.address().port}/`, { ...init, dispatcher }),
		});
		assert.equal(response.status, 200);
		assert.equal(await response.text(), expected);
	} finally {
		await dispatcher.close();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
});

function assertBlocked(url) {
	return assert.rejects(
		validateRemoteUrl(url, { lookup: publicLookup }),
		/Blocked internal|Only HTTP|Blocked hostname/,
	);
}

test("TLH settings and cache paths never fall back to home or XDG", async () => {
	const root = await profile({ marker: "agent-only" });
	const home = join(root, "home");
	await mkdir(home);
	const xdg = join(root, "xdg");
	await mkdir(xdg);
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		encoding: "utf8",
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: root,
			HOME: home,
			XDG_CONFIG_HOME: xdg,
		},
		input: `
			const { readSettings, getSettingsPath, getCacheDir } = await import(${JSON.stringify(new URL("../settings.ts", import.meta.url).href)});
			console.log(JSON.stringify({ settings: readSettings(), settingsPath: getSettingsPath(), cacheDir: getCacheDir() }));
		`,
	});
	assert.equal(child.status, 0, child.stderr);
	const output = JSON.parse(child.stdout);
	assert.deepEqual(output.settings, { marker: "agent-only" });
	assert.equal(output.settingsPath, getSettingsPath(root));
	assert.equal(output.cacheDir, getCacheDir(root));
	assert.equal(output.cacheDir.endsWith(join(...CACHE_RELATIVE_PATH)), true);
});

test("missing PI_CODING_AGENT_DIR fails at tool time before runtime loading", async () => {
	delete process.env.PI_CODING_AGENT_DIR;
	assert.throws(() => requireAgentDir(), /PI_CODING_AGENT_DIR/);
	const { default: register } = await import("../index.ts");
	const tools = [];
	register({ registerTool(definition) { tools.push(definition); }, on() {} });
	await assert.rejects(tools[0].execute("call", { query: "test" }), /PI_CODING_AGENT_DIR/);
});

test("settings are read on every request and fetch.timeout validation is bounded", async () => {
	await profile({ exaApiKey: "first", fetch: { timeout: 7 } });
	assert.equal(readSettings().exaApiKey, "first");
	assert.equal(getFetchTimeoutMs(), 7000);
	await setSettings({ exaApiKey: "second", fetch: { timeout: 121 } });
	assert.equal(readSettings().exaApiKey, "second");
	assert.throws(() => getFetchTimeoutMs(), /fetch\.timeout/);
	await setSettings({ fetch: null });
	assert.throws(() => getFetchTimeoutMs(), /fetch must be an object/);
	await setSettings({});
	assert.equal(getFetchTimeoutMs(), 30000);
});

test("literal and DNS-resolved private and special ranges are fail-closed", async () => {
	for (const url of [
		"http://cluster.local/", "http://host.docker.internal/",
		"http://localhost/", "http://foo.local/", "http://foo.internal/",
		"http://127.0.0.1/", "http://2130706433/", "http://0177.0.0.1/",
		"http://10.0.0.1/", "http://172.16.0.1/", "http://192.168.1.1/",
		"http://169.254.169.254/", "http://100.64.0.1/", "http://198.18.0.1/",
		"http://192.0.2.1/", "http://198.51.100.1/", "http://203.0.113.1/",
		"http://224.0.0.1/", "http://[::1]/", "http://[fe80::1]/",
		"http://[fd00::1]/", "http://[ff02::1]/", "http://[::ffff:127.0.0.1]/",
		"http://[2001:db8::1]/", "http://[2001:20::1]/", "http://[100::1]/",
	]) {
		await assertBlocked(url);
	}
	assert.equal(isBlockedAddress("8.8.8.8"), false);
	assert.equal((await validateRemoteUrl("http://93.184.216.34/", { lookup: publicLookup })).hostname, "93.184.216.34");
});

test("deprecated IPv6 site-local addresses are blocked from literals and DNS answers", async () => {
	const cases = [
		["fec0::1", "site-local-lower.example"],
		["feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "site-local-upper.example"],
	];
	for (const [address, hostname] of cases) {
		assert.equal(isBlockedAddress(address), true);
		assert.equal(isBlockedAddress(address.toUpperCase()), true);
		await assert.rejects(
			validateRemoteUrl(`http://[${address}]/`, { lookup: publicLookup }),
			/Blocked internal address/,
		);
		await assert.rejects(
			validateRemoteUrl(`https://${hostname}/`, {
				lookup: async () => [{ address, family: 6 }],
			}),
			/Blocked internal address/,
		);
	}
	// Existing IPv6 denials remain blocked alongside the deprecated site-local range.
	assert.equal(isBlockedAddress("fe80::1"), true);
	assert.equal(isBlockedAddress("fc00::1"), true);
	assert.equal(isBlockedAddress("ff00::1"), true);
});

test("DNS errors, empty answers, and mixed answers fail closed", async () => {
	await assert.rejects(validateRemoteUrl("https://unresolved.example/", { lookup: async () => { throw new Error("resolver secret"); } }), /Failed to resolve unresolved\.example/);
	await assert.rejects(validateRemoteUrl("https://empty.example/", { lookup: async () => [] }), /no addresses returned/);
	await assert.rejects(validateRemoteUrl("https://mixed.example/", {
		lookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.2", family: 4 }],
	}), /Blocked internal address/);
});

test("only HTTP and HTTPS are accepted", async () => {
	for (const url of ["file:///etc/passwd", "ftp://example.com/", "data:text/plain,secret", "javascript:alert(1)"]) {
		await assert.rejects(validateRemoteUrl(url), /Invalid remote URL|Only HTTP and HTTPS/);
	}
});

test("domain allow and deny policy is only fetchContent.domainPolicy", async () => {
	await profile({ fetchContent: { domainPolicy: { allow: ["example.com"], deny: ["private.example.com"] } } });
	assert.deepEqual(getDomainPolicy(), { allow: ["example.com"], deny: ["private.example.com"] });
	assert.deepEqual(getDomainPolicy({ domainPolicy: { allow: ["wrong.example"], deny: [] } }), { allow: [], deny: [] });
	await validateRemoteUrl("https://www.example.com/", { lookup: publicLookup, domainPolicy: getDomainPolicy() });
	await assert.rejects(validateRemoteUrl("https://other.example/", { lookup: publicLookup, domainPolicy: getDomainPolicy() }), /not allowed/);
	await assert.rejects(validateRemoteUrl("https://private.example.com/", { lookup: publicLookup, domainPolicy: getDomainPolicy() }), /Blocked hostname by fetch_content domain policy/);
});

test("redirects are manual, bounded, and revalidated per hop", async () => {
	await profile();
	const calls = [];
	const response = await fetchRemoteUrl("https://example.com/start", {}, publicFetchOptions(async (url, init) => {
		calls.push({ url: String(url), redirect: init.redirect });
		return calls.length === 1
			? new Response("", { status: 302, headers: { location: "https://example.com/next" } })
			: new Response("ok");
	}));
	assert.equal(await response.text(), "ok");
	assert.deepEqual(calls.map((call) => call.url), ["https://example.com/start", "https://example.com/next"]);
	assert.equal(calls.every((call) => call.redirect === "manual"), true);

	let redirectCalls = 0;
	await assert.rejects(fetchRemoteUrl("https://example.com/start", {}, publicFetchOptions(async () => {
		redirectCalls += 1;
		return new Response("", { status: 302, headers: { location: `https://example.com/hop-${redirectCalls}` } });
	})), /Too many redirects/);
	assert.equal(redirectCalls, 6);
});

test("redirect targets obey per-hop policy and private-address checks", async () => {
	await profile();
	const calls = [];
	await assert.rejects(fetchRemoteUrl("https://allowed.example/", {}, {
		lookup: publicLookup,
		domainPolicy: { allow: ["allowed.example", "denied.example"], deny: ["denied.example"] },
		fetch: async (url) => {
			calls.push(String(url));
			return new Response("", { status: 302, headers: { location: "https://denied.example/next" } });
		},
	}), /domain policy/);
	assert.deepEqual(calls, ["https://allowed.example/"]);

	await assert.rejects(fetchRemoteUrl("https://example.com/", {}, publicFetchOptions(async () =>
		new Response("", { status: 302, headers: { location: "http://127.0.0.1/admin" } }),
	)), /Blocked internal address/);
});

test("redirects strip credentials only when crossing origins", async () => {
	await profile();
	const calls = [];
	const response = await fetchRemoteUrl("https://one.example/start", {
		headers: { Authorization: "Bearer configured-secret", "x-api-key": "configured-secret" },
	}, {
		lookup: publicLookup,
		fetch: async (url, init) => {
			calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers)) });
			if (calls.length === 1) return new Response("", { status: 302, headers: { location: "https://one.example/same" } });
			if (calls.length === 2) return new Response("", { status: 302, headers: { location: "https://two.example/cross" } });
			return new Response("done");
		},
	});
	assert.equal(await response.text(), "done");
	assert.equal(calls[1].headers.authorization, "Bearer configured-secret");
	assert.equal(calls[1].headers["x-api-key"], "configured-secret");
	assert.equal(calls[2].headers.authorization, undefined);
	assert.equal(calls[2].headers["x-api-key"], undefined);
	assert.equal(calls.every((call) => call.headers["user-agent"] === USER_AGENT), true);
});

test("DNS rebinding before transport is rejected without calling fetch", async () => {
	await profile();
	let lookups = 0;
	let fetches = 0;
	await assert.rejects(fetchRemoteUrl("https://rebind.example/", {}, {
		lookup: async () => {
			lookups += 1;
			return lookups === 1
				? [{ address: "93.184.216.34", family: 4 }]
				: [{ address: "127.0.0.1", family: 4 }];
		},
		fetch: async () => {
			fetches += 1;
			return new Response("unexpected");
		},
	}), /Blocked internal address/);
	assert.equal(fetches, 0);
	assert.equal(lookups, 2);
});

test("the Undici connector rechecks the address before opening a socket", async (t) => {
	const socket = t.mock.method(tls, "connect", () => { throw new Error("unexpected socket"); });
	await profile();
	let lookups = 0;
	await assert.rejects(fetchRemoteUrl("https://rebind.example/", {}, {
		lookup: async () => ++lookups < 3 ? publicLookup() : [{ address: "127.0.0.1", family: 4 }],
		fetch: (url, init) => DEFAULT_FETCH(url, init).catch((error) => { throw error.cause; }),
	}), /Blocked internal address for rebind\.example: 127\.0\.0\.1/);
	assert.equal(lookups, 3);
	assert.equal(socket.mock.callCount(), 0);
});

test("split gzip signatures decode and already-decoded byte streams pass through", async () => {
	await profile();
	const payload = Buffer.from("split gzip payload");
	for (const [source, expected] of [
		[gzipSync(payload), payload],
		[payload, payload],
		[Buffer.of(0x1f, 0x41), Buffer.of(0x1f, 0x41)],
		[Buffer.of(0x1f), Buffer.of(0x1f)],
	]) {
		const response = await fetchRemoteUrl("https://example.com/gzip", {}, publicFetchOptions(async () =>
			new Response(new ReadableStream({
				start(controller) {
					controller.enqueue(source.subarray(0, 1));
					controller.enqueue(new Uint8Array());
					controller.enqueue(source.subarray(1));
					controller.close();
				},
			}), { headers: { "content-encoding": "gzip" } }),
		));
		assert.equal(response.headers.has("content-encoding"), false);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
	}
});

test("gzip responses are decoded and streamed responses are capped at 5 MiB", async () => {
	await profile();
	const compressed = await fetchRemoteUrl("https://example.com/gzip", {}, publicFetchOptions(async () =>
		new Response(gzipSync("compressed payload"), { headers: { "content-encoding": "gzip" } }),
	));
	assert.equal(await compressed.text(), "compressed payload");

	const chunk = new Uint8Array(MAX_RESPONSE_BYTES);
	const oversized = await fetchRemoteUrl("https://example.com/large", {}, publicFetchOptions(async () =>
		new Response(new ReadableStream({
			start(controller) {
				controller.enqueue(chunk);
				controller.enqueue(new Uint8Array([1]));
				controller.close();
			},
		})),
	));
	await assert.rejects(oversized.text(), /Response too large/);
});

for (const failure of ["abort", "overflow"]) {
	test(`rejecting body cancellation preserves the ${failure} error without terminating the host`, async () => {
		const child = spawnSync(process.execPath, ["--unhandled-rejections=strict", "--input-type=module"], {
			encoding: "utf8",
			env: { ...process.env, PI_CODING_AGENT_DIR: await profile() },
			input: `
				import assert from "node:assert/strict";
				import { fetchRemoteUrl, MAX_RESPONSE_BYTES } from ${JSON.stringify(new URL("../ssrf-protection.ts", import.meta.url).href)};
				const abort = ${failure === "abort"};
				const controller = new AbortController();
				let cancelled = false;
				const response = await fetchRemoteUrl("https://example.com/", { signal: controller.signal }, {
					lookup: async () => [{ address: "93.184.216.34", family: 4 }],
					fetch: async () => new Response(new ReadableStream({
						start(stream) {
							if (!abort) stream.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1));
						},
						async cancel() {
							cancelled = true;
							throw new Error("cancel failed");
						},
					})),
				});
				const body = response.text();
				if (abort) controller.abort();
				await assert.rejects(body, abort ? /Request aborted/ : /Response too large/);
				assert.equal(cancelled, true);
				console.log("caught");
			`,
		});
		assert.equal(child.status, 0, child.stderr);
		assert.equal(child.stdout.trim(), "caught");
	});
}

test("transport and body errors redact echoed provider credentials", async () => {
	const secret = "configured-secret-value";
	await profile({ exaApiKey: secret });
	await assert.rejects(fetchRemoteUrl("https://example.com/", {}, publicFetchOptions(async () => {
		throw new Error(`transport echoed ${secret}`);
	})), { message: "transport echoed [redacted]" });
	const response = await fetchRemoteUrl("https://example.com/", {}, publicFetchOptions(async () =>
		new Response(new ReadableStream({
			pull() { throw new Error(`body echoed ${secret}`); },
		})),
	));
	await assert.rejects(response.text(), { message: "body echoed [redacted]" });
});

test("fetch timeout applies to both transport and body reads", async () => {
	await profile({ fetch: { timeout: 1 } });
	const started = Date.now();
	await assert.rejects(fetchRemoteUrl("https://slow.example/", {}, publicFetchOptions((_url, init) =>
		new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })),
	)), /timed out after 1 seconds/);
	assert.equal(Date.now() - started < 2500, true);

	const response = await fetchRemoteUrl("https://stalled-body.example/", {}, publicFetchOptions(async () =>
		new Response(new ReadableStream({
			pull() {
				return new Promise(() => {});
			},
		})),
	));
	await assert.rejects(response.text(), /timed out after 1 seconds/);
});

test("one shared six-operation budget covers page/provider requests", async () => {
	await profile();
	const fetchImpl = async () => new Response("ok");
	for (let index = 0; index < 6; index++) {
		const response = await fetchRemoteUrl(`https://example.com/${index}`, {}, publicFetchOptions(fetchImpl));
		assert.equal(await response.text(), "ok");
	}
	assert.equal(remainingRequestOperations(), 0);
	await assert.rejects(fetchRemoteUrl("https://example.com/exhausted", {}, publicFetchOptions(fetchImpl)), /budget exhausted/);
	resetRequestOperations();
	assert.equal(remainingRequestOperations(), 6);
});

test("the transport pins the validated TLS destination despite HTTPS_PROXY", async (t) => {
	const socket = t.mock.method(tls, "connect", () => { throw new Error("offline test"); });
	await profile();
	const previous = process.env.HTTPS_PROXY;
	process.env.HTTPS_PROXY = "http://proxy.invalid:8080";
	try {
		let captured;
		await assert.rejects(fetchRemoteUrl("https://example.com/", {}, publicFetchOptions(async (url, init) => {
			captured = init;
			return DEFAULT_FETCH(url, init).catch((error) => { throw error.cause; });
		})), /offline test/);
		assert.equal(socket.mock.callCount(), 1);
		const [options] = socket.mock.calls[0].arguments;
		assert.equal(options.host, "93.184.216.34");
		assert.equal(options.servername, "example.com");
		assert.equal("proxy" in captured, false);
		assert.equal("allowRanges" in captured, false);
	} finally {
		if (previous === undefined) delete process.env.HTTPS_PROXY;
		else process.env.HTTPS_PROXY = previous;
	}
});
