import { build } from "esbuild-wasm";
import { readFileSync, writeFileSync } from "node:fs";

// npm ignores dependency overrides outside the root project. Ship the audited
// parser graph, keeping Defuddle separate so ordinary fetches never load it.
const licenses = new Map();
for (const [name, entry] of [
	["linkedom", 'export { parseHTML } from "linkedom"'],
	["defuddle", 'export { Defuddle } from "defuddle/node"'],
]) {
	const { metafile } = await build({
		stdin: { contents: entry, resolveDir: process.cwd() },
		outfile: `dist/${name}.cjs`,
		bundle: true,
		platform: "node",
		target: "node22",
		metafile: true,
		external: ["canvas", "turndown", "temml", "mathml-to-latex", "./linkedom.cjs"],
		alias: name === "defuddle" ? { linkedom: "./linkedom.cjs" } : {},
	});
	for (const file of Object.keys(metafile.inputs)) {
		if (file === "<stdin>") continue;
		const root = file.match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
		if (!root) throw new Error(`Unexpected parser input: ${file}`);
		if (licenses.has(root)) continue;
		const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
		const license = readFileSync(`${root}/LICENSE`, "utf8");
		licenses.set(root, `${pkg.name}@${pkg.version}\n\n${license.trim()}\n`);
	}
}
writeFileSync("dist/THIRD_PARTY_LICENSES.txt", [...licenses.values()].sort().join("\n"));
