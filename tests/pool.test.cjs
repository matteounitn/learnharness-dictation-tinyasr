"use strict";

/**
 * The engine process lifecycle, including its failure paths.
 *
 * A worker that cannot be spawned emits `error` and never `exit`; with no
 * listener on that event Node treats it as fatal and kills the whole server,
 * which in the desktop app means every learner loses their session because a
 * dictation plugin could not find its worker. `spawn with a path that cannot
 * exist` below is that exact scenario, and it runs in this process: if the
 * listener regressses, this test file crashes instead of a user's session.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createWorker } = require("../src/pool.cjs");

const ROOT = resolve(__dirname, "..");
const WASM = join(ROOT, "assets", "tinyasr.wasm");

function workerIn(directory, options = {}) {
	return createWorker({
		name: "probe",
		wasmPath: WASM,
		modelPath: join(directory, "probe.tzf"),
		vadPath: join(directory, "silero_vad.onnx"),
		getIdleMs: () => options.idleMs ?? 0,
		command: options.command,
		workerPath: options.workerPath,
	});
}

async function inDirectory(run) {
	const directory = mkdtempSync(join(tmpdir(), "tinyasr-pool-"));
	try {
		return await run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("a worker that cannot be spawned rejects instead of crashing the host", async () => {
	await inDirectory(async directory => {
		// A missing executable makes `spawn` itself fail, which is the case that
		// emits `error` without ever emitting `exit`.
		const worker = workerIn(directory, { command: join(directory, "not-an-executable") });
		await assert.rejects(worker.request("/health"), error => {
			assert.match(error.message, /could not start/);
			assert.match(error.message, /ENOENT|not exist|cannot find/i);
			return true;
		});
	});
});

test("a missing WebAssembly module is reported by name", async () => {
	await inDirectory(async directory => {
		const worker = createWorker({
			name: "probe",
			wasmPath: join(directory, "absent.wasm"),
			modelPath: join(directory, "probe.tzf"),
			vadPath: join(directory, "silero_vad.onnx"),
			getIdleMs: () => 0,
		});
		await assert.rejects(worker.request("/health"), /WebAssembly module is missing/);
	});
});

test("a worker that exits on startup is reported, not waited out on the timeout", async () => {
	await inDirectory(async directory => {
		const script = join(directory, "dies.cjs");
		writeFileSync(script, '"use strict";\nprocess.exit(3);\n');
		const worker = workerIn(directory, { workerPath: script });
		const started = Date.now();
		await assert.rejects(worker.request("/health"), /exited while starting \(code 3\)/);
		assert.ok(Date.now() - started < 15_000, "the failure must be immediate, not the start timeout");
	});
});

test("a worker that announces nothing is reported with what it printed", async () => {
	await inDirectory(async directory => {
		const script = join(directory, "silent.cjs");
		writeFileSync(script, '"use strict";\nprocess.stdout.write("not a port\\n");\n');
		const worker = workerIn(directory, { workerPath: script });
		await assert.rejects(worker.request("/health"), /unexpected|failed to start|unusable port/);
	});
});

test("a stopped worker is spawned again on the next request", async () => {
	await inDirectory(async directory => {
		const script = join(directory, "counts.cjs");
		// Speaks the protocol once and then idles, so a stop/restart is visible.
		writeFileSync(
			script,
			[
				'"use strict";',
				'const { createServer } = require("node:http");',
				'const server = createServer((request, response) => {',
				'  response.writeHead(200, { "content-type": "application/json" });',
				'  response.end("{\\"ok\\":true}");',
				'});',
				'server.listen(0, "127.0.0.1", () => {',
				'  process.stdout.write(JSON.stringify({ port: server.address().port }) + "\\n");',
				'});',
				'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
			].join("\n"),
		);
		const worker = workerIn(directory, { workerPath: script });
		assert.deepEqual(await worker.request("/health"), { ok: true });
		await worker.stop();
		assert.deepEqual(await worker.request("/health"), { ok: true }, "a request after stop must restart the worker");
		await worker.dispose();
	});
});
