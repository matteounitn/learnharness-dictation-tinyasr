"use strict";

/**
 * The packaged layout, which is what a user actually installs.
 *
 * The host loads `dist/backend.cjs`, and that backend spawns `worker.cjs` with
 * `join(__dirname, "worker.cjs")` — a path no bundler can trace. If the build
 * ever stops emitting the worker, the source suite still passes and every
 * installed copy fails at runtime with a 20 s startup timeout, so the packaged
 * tree is asserted here and a real session is started from it.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, copyFileSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

const ROOT = resolve(__dirname, "..");
const DIST = join(ROOT, "dist");
const ASSETS = process.env.TINYASR_TEST_ASSETS;

const missingAssets = () => {
	if (!ASSETS) return "TINYASR_TEST_ASSETS is not set (a model is 31 MiB, too large to ship as a fixture)";
	for (const file of ["en-es-it-pt.tzf", "silero_vad.onnx", "tinyasr-mt.wasm"]) {
		if (!existsSync(join(ASSETS, file))) return `${join(ASSETS, file)} does not exist`;
	}
	return null;
};
const guarded = missingAssets() ? { skip: missingAssets() } : {};

const need = file => join(DIST, file);

function build() {
	if (existsSync(need("worker.cjs")) && existsSync(need("backend.cjs"))) return;
	execFileSync(process.execPath, [join(ROOT, "scripts", "build.mjs")], { cwd: ROOT, stdio: "inherit" });
}

test("the packaged tree holds every file the host and the engine need", () => {
	build();
	for (const file of [
		"manifest.json",
		"main.js",
		"backend.cjs",
		"worker.cjs",
		"parallel-helper.cjs",
		"assets/tinyasr.wasm",
		"assets/tinyasr-mt.wasm",
		"LICENSE",
		"NOTICE.tinyasr",
		"README.md",
	]) {
		assert.ok(existsSync(need(file)), `dist/${file} is missing from the packaged plugin`);
	}
	const manifest = JSON.parse(readFileSync(need("manifest.json"), "utf8"));
	assert.equal(manifest.id, "dictation-tinyasr");
	assert.equal(manifest.backend, "backend.cjs");
	assert.equal(manifest.main, "main.js");
	assert.ok(existsSync(need(manifest.backend)));
});

test("the worker is self-contained: it resolves nothing beside itself", () => {
	build();
	const source = readFileSync(need("worker.cjs"), "utf8");
	const relatives = source.match(/require\("\.\/[^"]+"\)/g) ?? [];
	assert.deepEqual(relatives, [], "a bundled worker must not require a sibling source file");
	assert.match(source, /https?:\/\/|127\.0\.0\.1/, "the bundled worker looks like it lost its server code");
});

test("the bundled worker reaches its helper threads through a path that exists", () => {
	build();
	// The helper is loaded by a runtime string (`join(__dirname, …)`), so neither
	// the bundler nor a `require("./…")` scan can notice it going missing. The
	// engine then falls back to one thread with no error at all, and a user who
	// chose four threads would never be told.
	const source = readFileSync(need("worker.cjs"), "utf8");
	const names = [...source.matchAll(/join\(__dirname, "(parallel-helper\.cjs)"\)/g)].map(match => match[1]);
	assert.deepEqual(names, ["parallel-helper.cjs"], "the bundled worker must look for the helper beside itself");
	assert.ok(existsSync(need(names[0])), "the helper the worker asks for must be packaged");
	const helper = readFileSync(need("parallel-helper.cjs"), "utf8");
	assert.match(helper, /tinyasr_web_task/, "the helper must be the pool worker, not a stale or empty file");
});

test("the packaged backend spawns the packaged worker and completes a session", guarded, async () => {
	build();
	const data = mkdtempSync(join(tmpdir(), "tinyasr-dist-"));
	mkdirSync(join(data, "models"), { recursive: true });
	copyFileSync(join(ASSETS, "en-es-it-pt.tzf"), join(data, "models", "en-es-it-pt.tzf"));
	copyFileSync(join(ASSETS, "silero_vad.onnx"), join(data, "models", "silero_vad.onnx"));

	const handlers = new Map();
	const cleanups = [];
	require(need("backend.cjs")).activate({
		directory: DIST,
		dataDirectory: data,
		signal: new AbortController().signal,
		handle: (name, handler) => handlers.set(name, handler),
		events: { emit: () => {} },
		cleanup: cleanup => cleanups.push(cleanup),
	});
	const call = (name, input) => handlers.get(name)(input);

	try {
		assert.deepEqual((await call("state")).installed, ["en-es-it-pt"]);
		const { session } = await call("open", { language: "it" });
		const frame = Buffer.alloc(2048 * 2).toString("base64");
		// Silence commits nothing, and that is a value the plugin has to produce:
		// a bridge that mangled the text would land on a non-empty string.
		for (let sent = 0; sent < 4; sent += 1) assert.equal((await call("push", { session, frame })).text, "");
		assert.equal((await call("finish", { session })).text, "");
	} finally {
		for (const cleanup of cleanups) await cleanup();
		rmSync(data, { recursive: true, force: true });
	}
});
