import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const packagePath = packageManifest.name.split("/");
const hostLoaderPath = join(
	repoRoot,
	"node_modules",
	"@earendil-works",
	"pi-coding-agent",
	"dist",
	"core",
	"extensions",
	"loader.js",
);
const NPM_TIMEOUT_MS = 120_000;

function installedPackageRoot(installDir) {
	return join(installDir, "node_modules", ...packagePath);
}

function npmEnvironment(workspace) {
	return {
		...process.env,
		npm_config_audit: "false",
		npm_config_cache: join(workspace, "npm-cache"),
		npm_config_fund: "false",
		npm_config_update_notifier: "false",
		npm_config_userconfig: join(workspace, "npmrc"),
	};
}

function runNpm(args, cwd, env) {
	const npmExecPath = process.env.npm_execpath;
	const command = npmExecPath ? process.execPath : "npm";
	const commandArgs = npmExecPath ? [npmExecPath, ...args] : args;
	return execFileSync(command, commandArgs, {
		cwd,
		env,
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
		timeout: NPM_TIMEOUT_MS,
	});
}

function parsePackOutput(output) {
	const jsonStart = output.indexOf("[");
	assert.notEqual(jsonStart, -1, `npm pack did not return JSON: ${output}`);
	const [pack] = JSON.parse(output.slice(jsonStart));
	assert.ok(pack?.filename, "npm pack did not return a tarball filename");
	return pack;
}

async function loadThroughHost(packageRoot, hostProfile, hostCwd) {
	const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	// Directory discovery falls back to index.ts even when the declared paths are broken.
	const entries = manifest.pi.extensions.map((entry) => resolve(packageRoot, entry));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
	process.env.PI_CODING_AGENT_DIR = hostProfile;
	process.env.PI_CODING_AGENT_SESSION_DIR = join(hostProfile, "sessions");
	try {
		const { loadExtensions } = await import(pathToFileURL(hostLoaderPath).href);
		const loaded = await loadExtensions(entries, hostCwd);
		// Registration is lazy. Exercise the packaged parsers through Pi's TS loader too.
		const { createJiti } = createRequire(hostLoaderPath)("jiti");
		const { extractContent } = await createJiti(hostLoaderPath).import(join(packageRoot, "extract.ts"));
		const article = "This article requires the local fallback parser. ".repeat(20);
		const result = await extractContent("https://example.com/article", undefined, {
			lookup: async () => [{ address: "93.184.216.34", family: 4 }],
			fetch: async () => new Response(`<html><body><aside><main>${article}</main></aside></body></html>`, {
				headers: { "content-type": "text/html" },
			}),
		});
		assert.equal(result.error, null);
		assert.match(result.content, /This article requires the local fallback parser/);
		return loaded;
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
		else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
	}
}

test("packed peer installs keep TypeBox host-provided and load through the pinned host loader", async () => {
	assert.equal(packageManifest.dependencies?.typebox, undefined);
	assert.equal(packageManifest.peerDependencies?.typebox, "*");
	assert.equal(packageManifest.devDependencies?.typebox, "1.3.27");
	assert.equal(packageManifest.dependencies?.undici, "^8.12.2");

	const workspace = await mkdtemp(join(tmpdir(), "pi-web-access-peer-install-"));
	try {
		const packDir = join(workspace, "pack");
		const normalDir = join(workspace, "normal-peer");
		const omittedDir = join(workspace, "omitted-peer");
		const hostProfile = join(workspace, "host-profile");
		const hostCwd = join(workspace, "host-cwd");
		await Promise.all([
			mkdir(packDir),
			mkdir(normalDir),
			mkdir(omittedDir),
			mkdir(hostProfile),
			mkdir(hostCwd),
		]);
		const env = npmEnvironment(workspace);
		const pack = parsePackOutput(runNpm(["pack", "--ignore-scripts", "--json", "--pack-destination", packDir], repoRoot, env));
		const packedFiles = pack.files.map((file) => file.path);
		assert.ok(packedFiles.includes("index.ts"));
		assert.ok(packedFiles.includes("tool-arguments.ts"));
		assert.ok(!packedFiles.some((path) => path.startsWith("test/")));
		const tarball = join(packDir, pack.filename);

		runNpm(["install", "--prefix", normalDir, "--ignore-scripts", "--no-audit", "--no-fund", tarball], normalDir, env);
		const normalPackageRoot = installedPackageRoot(normalDir);
		const normalRequire = createRequire(join(normalPackageRoot, "package.json"));
		const normalManifest = JSON.parse(readFileSync(join(normalPackageRoot, "package.json"), "utf8"));
		const licenses = readFileSync(join(normalPackageRoot, "dist/THIRD_PARTY_LICENSES.txt"), "utf8");
		assert.deepEqual(licenses.match(/^domutils@.+$/gm), ["domutils@4.1.2"]);
		const lock = JSON.parse(readFileSync(join(normalDir, "package-lock.json"), "utf8"));
		assert.deepEqual(Object.keys(lock.packages).filter(path => path.endsWith("/domutils")), []);
		assert.equal(normalManifest.peerDependencies?.typebox, "*");
		assert.equal(normalManifest.dependencies?.typebox, undefined);
		const normalTypebox = normalRequire.resolve("typebox").replaceAll("\\", "/");
		assert.match(normalTypebox, /node_modules\/typebox\//);
		assert.equal(normalTypebox.includes(`${normalPackageRoot.replaceAll("\\", "/")}/node_modules/typebox/`), false);

		runNpm(["install", "--prefix", omittedDir, "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund", tarball], omittedDir, env);
		const omittedPackageRoot = installedPackageRoot(omittedDir);
		const omittedRequire = createRequire(join(omittedPackageRoot, "package.json"));
		assert.throws(
			() => omittedRequire.resolve("typebox"),
			(error) => error?.code === "MODULE_NOT_FOUND" && error.message.includes("typebox"),
		);
		const installed = await readdir(omittedDir, { recursive: true, withFileTypes: true });
		assert.deepEqual(installed.filter((entry) => entry.name === "typebox" && basename(entry.parentPath) === "node_modules"), []);
		assert.equal(existsSync(join(omittedPackageRoot, "node_modules", "typebox")), false);

		const hostRequire = createRequire(hostLoaderPath);
		const hostTypebox = hostRequire.resolve("typebox");
		assert.equal(relative(omittedPackageRoot, hostTypebox).startsWith(".."), true);
		assert.equal(existsSync(hostTypebox), true);
		const loaded = await loadThroughHost(omittedPackageRoot, hostProfile, hostCwd);
		assert.deepEqual(loaded.errors, []);
		assert.equal(loaded.extensions.length, 1);
		assert.deepEqual([...loaded.extensions[0].tools.keys()], ["web_search", "fetch_content", "get_search_content"]);
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
});
