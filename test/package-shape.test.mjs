import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const releaseWorkflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");

const releaseSteps = releaseWorkflow.split(/^      - /m).slice(1);
const preflight = releaseSteps.findIndex((step) => step.includes("TARGET_REF: ${{ inputs.ref }}"));

const EXPECTED_ALLOWLIST = [
	"activity.ts",
	"data-uri-sanitize.ts",
	"dist/linkedom.cjs",
	"dist/defuddle.cjs",
	"dist/THIRD_PARTY_LICENSES.txt",
	"exa.ts",
	"extract.ts",
	"index.ts",
	"request-budget.ts",
	"rsc-extract.ts",
	"runtime-policy.ts",
	"settings.ts",
	"ssrf-protection.ts",
	"storage.ts",
	"text-bounds.ts",
	"tool-arguments.ts",
	"tool-definitions.ts",
	"web-tools.ts",
	"README.md",
	"CHANGELOG.md",
	"SECURITY.md",
	"NOTICE",
	"LICENSE",
];

const EXPECTED_PACKAGE_FILES = [...EXPECTED_ALLOWLIST, "package.json"].sort();

function npmPackDryRun() {
	const npmExecPath = process.env.npm_execpath;
	const command = npmExecPath ? process.execPath : "npm";
	const args = npmExecPath
		? [npmExecPath, "pack", "--dry-run", "--json", "--ignore-scripts"]
		: ["pack", "--dry-run", "--json", "--ignore-scripts"];
	const result = spawnSync(command, args, { cwd: process.cwd(), encoding: "utf8" });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr);
	const jsonStart = result.stdout.indexOf("[");
	assert.notEqual(jsonStart, -1, `npm pack did not return JSON: ${result.stdout}`);
	return JSON.parse(result.stdout.slice(jsonStart));
}

test("release checks out the required tag, audits, verifies the package and runs preflight before publishing", () => {
	assert.match(releaseWorkflow, /ref:\n\s+description: Release tag/);
	assert.match(releaseWorkflow, /ref:\n\s+description:[\s\S]*?\n\s+required: true/);
	assert.doesNotMatch(releaseWorkflow, /default:\s*main/);
	assert.equal(packageJson.scripts["audit:runtime"], "npm audit --omit=dev");

	const checkout = releaseSteps.findIndex((step) => step.includes("ref: refs/tags/${{ inputs.ref }}"));
	const audit = releaseSteps.findIndex((step) => step.includes("run: npm run audit:runtime"));
	const fullAudit = releaseSteps.findIndex((step) => step.includes("run: npm audit\n"));
	const packageCheck = releaseSteps.findIndex((step) => step.includes("run: npm run package:check"));
	const publish = releaseSteps.findIndex((step) => step.includes("run: npm publish"));
	assert.ok(checkout >= 0);
	assert.ok(checkout < audit);
	assert.ok(audit < fullAudit);
	assert.ok(fullAudit < packageCheck);
	assert.ok(packageCheck < preflight);
	assert.ok(preflight < publish);
});

test("release preflight accepts only an unpublished version tagged at the checked-out commit", (t) => {
	const step = releaseSteps[preflight];
	assert.match(step, /^        shell: bash$/m);
	const [, script] = step.split("run: |\n");
	assert.doesNotMatch(script, /\bnpm\s+publish\b/);

	const cwd = mkdtempSync(join(tmpdir(), "pi-web-access-release-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const env = { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
	const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd, env });
	const version = "1.2.3";
	const tag = `tlh-v${version}`;
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: packageJson.name, version }));

	function check(ref, expectedError, published = false) {
		const npmStub = 'npm() { [[ "$*" == "view $PACKAGE_SPEC version" ]] || exit 2; [[ "$PUBLISHED" == true ]]; }';
		const result = spawnSync("bash", ["-c", `${npmStub}\n${script}`], {
			cwd,
			env: { ...env, TARGET_REF: ref, PACKAGE_SPEC: `${packageJson.name}@${version}`, PUBLISHED: String(published) },
			encoding: "utf8",
		});
		assert.ifError(result.error);
		assert.equal(result.status, expectedError ? 1 : 0, result.stdout + result.stderr);
		if (expectedError) assert.match(result.stdout, expectedError);
	}

	git("init", "--quiet");
	git("commit", "--allow-empty", "-m", "Release");
	git("branch", tag);
	check(tag, /Missing release tag/);
	git("tag", "tlh-v1.2.4");
	check("tlh-v1.2.4", /Invalid release ref/);
	git("tag", "-a", tag, "-m", "Release");
	check(tag);
	check(tag, /Version already published/, true);
	git("commit", "--allow-empty", "-m", "Next commit");
	check(tag, /Release tag mismatch/);
});

test("README install command and release handoff match the package manifest", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const handoff = readme.split("## Release handoff")[1];
	const target = `${packageJson.name}@${packageJson.version}`;
	assert.ok(readme.includes(`pi install npm:${target}\n`));
	assert.ok(handoff.includes(`\`tlh-v${packageJson.version}\``));
	assert.ok(handoff.includes(`\`${target}\``));
});

test("npm package contains only the reviewed runtime and release allowlist", () => {
	assert.equal(packageJson.name, "@diegopetrucci/pi-web-access");
	assert.equal(packageJson.version, "0.29.7");
	assert.deepEqual(packageJson.files, EXPECTED_ALLOWLIST);

	const pack = npmPackDryRun();
	assert.equal(pack.length, 1);
	const paths = pack[0].files.map(({ path }) => path).sort();
	assert.deepEqual(paths, EXPECTED_PACKAGE_FILES);
	assert.doesNotMatch(paths.join("\n"), /^(?:test|docs|skills|\.gnosis|\.tickets|banner\.png|pi-web-fetch-demo\.mp4|.*\.tgz)(?:\/|$)/m);
});
