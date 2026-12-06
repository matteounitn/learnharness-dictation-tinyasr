"use strict";

/**
 * The end-to-end session: real WebAssembly, real model, real child process.
 *
 * The engine can only be exercised with a model file present, and a model is
 * 31 MiB of downloaded data rather than a fixture. These tests therefore run
 * only when `TINYASR_TEST_ASSETS` names a directory holding the assets
 * (`tinyasr.wasm`, `en-es-it-pt.tzf`, `silero_vad.onnx`); otherwise they are
 * reported as skipped with the reason, never as passing. A speech recording is
 * optional via `TINYASR_TEST_WAV`; without it only silence is pushed, which
 * proves the transport and the session lifecycle but not word recognition.
 *
 *   TINYASR_TEST_ASSETS=/path/to/assets \
 *   TINYASR_TEST_WAV=/path/to/speech.wav npm test
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, copyFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

const ASSETS = process.env.TINYASR_TEST_ASSETS;
const WAV = process.env.TINYASR_TEST_WAV;
const ROOT = resolve(__dirname, "..");
const WORKER = join(ROOT, "src", "worker.cjs");
const TOKEN = "test-token";
const TOKEN_VARIABLE = "LEARNHARNESS_TINYASR_TOKEN";

const missing = () => {
	if (!ASSETS) return "TINYASR_TEST_ASSETS is not set (a model is 31 MiB, too large to ship as a fixture)";
	for (const file of ["tinyasr.wasm", "tinyasr-mt.wasm", "en-es-it-pt.tzf", "silero_vad.onnx"]) {
		if (!existsSync(join(ASSETS, file))) return `${join(ASSETS, file)} does not exist`;
	}
	return null;
};
// Omitted rather than set to null: node treats any non-false `skip` as "skip",
// and a null one still runs the body while reporting it skipped.
const guarded = missing() ? { skip: missing() } : {};

/** PCM16 WAV → int16 samples, the shape the capture worklet emits. */
function readWav(path) {
	const bytes = readFileSync(path);
	let at = 12;
	while (at + 8 <= bytes.length) {
		const id = bytes.toString("ascii", at, at + 4);
		const size = bytes.readUInt32LE(at + 4);
		if (id === "fmt " && (bytes.readUInt16LE(at + 8) !== 1 || bytes.readUInt16LE(at + 22) !== 16)) {
			throw new Error(`${path} is not 16-bit PCM`);
		}
		if (id === "data") {
			const samples = new Int16Array(size / 2);
			for (let index = 0; index < samples.length; index += 1) samples[index] = bytes.readInt16LE(at + 8 + index * 2);
			return samples;
		}
		at += 8 + size + (size % 2);
	}
	throw new Error(`${path} has no data chunk`);
}

/** Splits samples into the 2048-sample frames the worklet sends. */
function frames(samples) {
	const out = [];
	for (let at = 0; at < samples.length; at += 2048) out.push(samples.subarray(at, at + 2048));
	return out;
}

const frameOf = view => Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64");

async function startWorker(extra = {}) {
	const child = spawn(process.execPath, [WORKER, JSON.stringify(config(ASSETS, extra))], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, [TOKEN_VARIABLE]: TOKEN },
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", chunk => process.stderr.write(`[worker] ${chunk}`));
	const port = await readPort(child);
	const call = async (path, init = {}) => {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, {
			...init,
			headers: { authorization: `Bearer ${TOKEN}`, ...init.headers },
		});
		const payload = await response.json();
		if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`);
		return payload;
	};
	return { child, port, call };
}

function config(directory, extra = {}) {
	return {
		wasmPath: join(directory, "tinyasr.wasm"),
		mtWasmPath: join(directory, "tinyasr-mt.wasm"),
		modelPath: join(directory, "en-es-it-pt.tzf"),
		vadPath: join(directory, "silero_vad.onnx"),
		...extra,
	};
}

function readPort(child) {
	return new Promise((resolve, reject) => {
		let buffer = "";
		const timer = setTimeout(() => reject(new Error("the worker did not announce a port")), 60_000);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", chunk => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			clearTimeout(timer);
			resolve(JSON.parse(buffer.slice(0, newline)).port);
		});
		child.once("error", error => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("exit", code => reject(new Error(`the worker exited with code ${code}`)));
	});
}

test("the worker refuses unauthenticated calls and reports the loaded model", { ...guarded }, async () => {
	const { child, port, call } = await startWorker();
	try {
		const base = `http://127.0.0.1:${port}/health`;
		assert.equal((await fetch(base)).status, 401);
		assert.equal((await fetch(base, { headers: { authorization: "Bearer wrong" } })).status, 401);
		const health = await call("/health");
		assert.equal(health.ok, true);
		assert.equal(health.chunkMs, 320);
		assert.deepEqual(health.languages, ["en", "es", "it", "pt"]);
		assert.ok(Number.isInteger(health.threads) && health.threads >= 1, "the health payload reports the thread count");
	} finally {
		child.kill("SIGTERM");
	}
});

test("a stream accepts float32 frames and finishes exactly once", { ...guarded }, async () => {
	const { child, call } = await startWorker();
	try {
		const started = await call("/stream/start?language=it&beam=0&lowCpu=1", { method: "POST" });
		assert.equal(started.language, "it");
		const silence = new Float32Array(2048);
		assert.ok(Array.isArray((await call("/stream/push", { method: "POST", body: silence.buffer })).events));
		assert.ok(Array.isArray((await call("/stream/finish", { method: "POST" })).events));
	} finally {
		child.kill("SIGTERM");
	}
});

test("a push after finish is refused and a second finish is harmless", { ...guarded }, async () => {
	const { child, port, call } = await startWorker();
	try {
		await call("/stream/start?language=it", { method: "POST" });
		await call("/stream/finish", { method: "POST" });
		const refused = await fetch(`http://127.0.0.1:${port}/stream/push`, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}` },
			body: new Float32Array(2048).buffer,
		});
		assert.equal(refused.status, 409, "a push after finish must be refused, not silently buffered");
		assert.deepEqual((await call("/stream/finish", { method: "POST" })).events, []);
	} finally {
		child.kill("SIGTERM");
	}
});

test("a whole dictation runs through the plugin backend to committed text", { ...guarded }, async () => {
	const data = mkdtempSync(join(tmpdir(), "tinyasr-session-"));
	mkdirSync(join(data, "models"), { recursive: true });
	copyFileSync(join(ASSETS, "en-es-it-pt.tzf"), join(data, "models", "en-es-it-pt.tzf"));
	copyFileSync(join(ASSETS, "silero_vad.onnx"), join(data, "models", "silero_vad.onnx"));

	const handlers = new Map();
	const notifications = [];
	const cleanups = [];
	require("../src/backend.cjs").activate({
		directory: ROOT,
		dataDirectory: data,
		signal: new AbortController().signal,
		handle: (name, handler) => handlers.set(name, handler),
		events: { emit: (topic, payload) => notifications.push({ topic, payload }) },
		cleanup: cleanup => cleanups.push(cleanup),
	});
	const call = (name, input) => handlers.get(name)(input);

	try {
		await run(call, notifications);
	} finally {
		// The engine runs in a child process: without this the test file never
		// returns, because the worker's stdio keeps the loop alive.
		for (const cleanup of cleanups) await cleanup();
		rmSync(data, { recursive: true, force: true });
	}
});

async function run(call, notifications) {
	assert.deepEqual((await call("state")).installed, ["en-es-it-pt"], "the copied model must be seen as installed");

	const { session } = await call("open", { language: "it" });
	// Committed text arrives during the pushes, and tinyasr commits the sentence
	// still open when audio stops, so the finish response counts too.
	const heard = [];
	for (const frame of frames(WAV ? readWav(WAV) : new Int16Array(16000))) {
		heard.push((await call("push", { session, frame: frameOf(frame) })).text);
	}
	heard.push((await call("finish", { session })).text);
	const text = heard.filter(Boolean).join(" ").trim();

	if (WAV) assert.match(text, /\w/, "a speech recording produced no transcript");
	assert.deepEqual(
		notifications.filter(one => one.topic === "transcript"),
		[],
		"raw pushes must not leak a transcript topic",
	);

	// The worker must accept a new session after the previous one closed, and a
	// frame racing the teardown must be dropped rather than raised.
	const second = await call("open", { language: "it" });
	await call("cancel", { session: second.session });
	assert.deepEqual(await call("push", { session: second.session, frame: frameOf(new Int16Array(2048)) }), { text: "" });
	assert.deepEqual(await call("finish", { session: second.session }), { text: "" });
}

test("recognition spreads over the threads the settings asked for", { ...guarded }, async () => {
	// Two, not four: this machine's automatic count is four, so a setting that
	// was ignored would land on four and the assertion would pass for free.
	const threaded = await startWorker({ threads: 2 });
	try {
		assert.equal((await threaded.call("/health")).threads, 2, "two threads were asked for and the machine can run them");
		const started = await threaded.call("/stream/start?language=it", { method: "POST" });
		assert.equal(started.language, "it");
		const silence = new Float32Array(2048);
		for (let sent = 0; sent < 8; sent += 1) {
			assert.ok(Array.isArray((await threaded.call("/stream/push", { method: "POST", body: silence.buffer })).events));
		}
		assert.ok(Array.isArray((await threaded.call("/stream/finish", { method: "POST" })).events));
		// `threads` is what the instance was configured with; `steps` is the
		// evidence that the library actually offloaded work to the helpers. A
		// pool wired up before the models load looks identical but never runs.
		const health = await threaded.call("/health");
		assert.equal(health.pooled, true, "the health payload says the threaded build ran");
		assert.ok(health.steps > 0, "the helpers must have run at least one step");
	} finally {
		threaded.child.kill("SIGTERM");
	}
});

test("a missing threaded module falls back to one thread instead of failing", { ...guarded }, async () => {
	// The fallback is deliberate, so it must be observable: the health payload
	// reports what was actually used, which is the only signal a user would have
	// when a setting they chose did not take effect.
	const single = await startWorker({ mtWasmPath: join(ASSETS, "absent-mt.wasm"), threads: 4 });
	try {
		const health = await single.call("/health");
		assert.equal(health.threads, 1);
		assert.equal(health.pooled, false, "the fallback says so instead of looking configured");
		assert.equal(health.steps, 0, "a single-threaded engine offloads nothing");
	} finally {
		single.child.kill("SIGTERM");
	}
});

test("a settings change waits for the live dictation instead of cutting it", { ...guarded }, async () => {
	const data = mkdtempSync(join(tmpdir(), "tinyasr-settings-"));
	mkdirSync(join(data, "models"), { recursive: true });
	copyFileSync(join(ASSETS, "en-es-it-pt.tzf"), join(data, "models", "en-es-it-pt.tzf"));
	copyFileSync(join(ASSETS, "silero_vad.onnx"), join(data, "models", "silero_vad.onnx"));

	const handlers = new Map();
	const cleanups = [];
	require("../src/backend.cjs").activate({
		directory: ROOT,
		dataDirectory: data,
		signal: new AbortController().signal,
		handle: (name, handler) => handlers.set(name, handler),
		events: { emit: () => {} },
		cleanup: cleanup => cleanups.push(cleanup),
	});
	const call = (name, input) => handlers.get(name)(input);

	try {
		const frame = frameOf(new Int16Array(2048));
		// Warm a worker on the default thread count first, so the change below
		// has something to replace.
		await call("save-settings", { settings: { threads: 1 } });
		const warm = await call("open", { language: "it" });
		await call("push", { session: warm.session, frame });
		await call("finish", { session: warm.session });
		assert.equal((await call("state")).threads, 1, "the warm worker reports the threads it actually got");

		// The decoder and thread count are fixed when a model loads, so the new
		// value can only take effect on a fresh worker — but killing the live one
		// would cut the sentence the user is dictating.
		const live = await call("open", { language: "it" });
		await call("save-settings", { settings: { threads: 2 } });
		assert.equal((await call("push", { session: live.session, frame })).text, "", "a silent frame commits nothing");
		assert.equal((await call("finish", { session: live.session })).text, "", "silence has no transcript");

		// The change waited for the session to close, and the next one runs on a
		// worker that read the new settings.
		const after = await call("open", { language: "it" });
		assert.equal((await call("push", { session: after.session, frame })).text, "");
		await call("finish", { session: after.session });
		assert.equal((await call("state")).threads, 2, "the replacement worker was spawned with the new thread count");
	} finally {
		for (const cleanup of cleanups) await cleanup();
		rmSync(data, { recursive: true, force: true });
	}
});
