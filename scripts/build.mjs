import { build } from "esbuild";
import { copyFile, lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, "dist");
const source = (...parts) => path.join(root, "src", ...parts);
const deliverable = (...parts) => path.join(root, ...parts);
const output = (...parts) => path.join(out, ...parts);

try {
	if ((await lstat(out)).isSymbolicLink()) throw new Error("Refusing to build into a linked directory.");
	try {
		await lstat(output("data"));
		throw new Error("Refusing to build over plugin data. Move it to a safe location first.");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
} catch (error) {
	if (error.code !== "ENOENT") throw error;
}

await rm(out, { recursive: true, force: true });
await mkdir(output("assets"), { recursive: true });

await Promise.all([
	build({
		entryPoints: [source("main.js")],
		outfile: output("main.js"),
		bundle: true,
		format: "esm",
		platform: "browser",
		target: "es2022",
	}),
	build({
		entryPoints: [source("backend.cjs")],
		outfile: output("backend.cjs"),
		bundle: true,
		format: "cjs",
		platform: "node",
		target: "node22",
	}),
	// The worker runs as its own process (`pool.cjs` spawns `worker.cjs` next to
	// the backend bundle), so it is a second entry: bundling inlines `engine.cjs`
	// and leaves only Node built-ins external, exactly like the backend.
	build({
		entryPoints: [source("worker.cjs")],
		outfile: output("worker.cjs"),
		bundle: true,
		format: "cjs",
		platform: "node",
		target: "node22",
	}),
	// Each helper thread is a `worker_threads` entry of its own, loaded by a
	// runtime path (`parallel.cjs` resolves it beside itself), so the bundler
	// cannot inline it: it is emitted as a fourth file instead.
	build({
		entryPoints: [source("parallel-helper.cjs")],
		outfile: output("parallel-helper.cjs"),
		bundle: true,
		format: "cjs",
		platform: "node",
		target: "node22",
	}),
	...["manifest.json", "LICENSE", "NOTICE.tinyasr", "README.md"].map(file =>
		copyFile(deliverable(file), output(file)),
	),
	...["tinyasr.wasm", "tinyasr-mt.wasm"].map(file =>
		copyFile(deliverable("assets", file), output("assets", file)),
	),
]);

console.log(`Built ${out}`);
