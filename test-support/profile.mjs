import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "node:test";

const original = process.env.PI_CODING_AGENT_DIR;
const roots = [];

export async function profile(settings) {
	const root = await mkdtemp(join(tmpdir(), "pi-web-access-"));
	roots.push(root);
	process.env.PI_CODING_AGENT_DIR = root;
	if (settings !== undefined) await setSettings(settings);
	return root;
}

export async function setSettings(settings) {
	const root = roots.at(-1);
	if (!root) throw new Error("Create an isolated profile before writing test settings");
	const dir = join(root, "extensions", "pi-web-access");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "settings.json"), JSON.stringify(settings));
}

afterEach(async () => {
	if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = original;
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
