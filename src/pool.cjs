"use strict";

/**
 * Warm engine processes, one per model package.
 *
 * A model is loaded when its worker spawns, and swapping it under a live
 * decoder is exactly the use-after-free a `panic = "abort"` build turns into a
 * process death, so a language of another package gets its own process. Only
 * one dictation runs at a time, so the workers of the other packages are
 * stopped when a new one is needed: holding two loaded models at once buys
 * nothing and costs hundreds of megabytes.
 */

const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync } = require("node:fs");
const { join } = require("node:path");

const WORKER = join(__dirname, "worker.cjs");
const TOKEN_VARIABLE = "LEARNHARNESS_TINYASR_TOKEN";
const MAX_LOG_BYTES = 16 * 1024;

/**
 * Compiling the module and loading a model takes well under a second, so a
 * worker needing longer is stuck rather than merely slow.
 */
const START_TIMEOUT_MS = 20_000;

/**
 * `command` and `workerPath` are overridable so tests can drive the failure
 * paths a healthy install cannot reach: an executable that cannot be
 * spawned, and a worker that dies or talks nonsense on startup.
 */
function createWorker({
	name,
	wasmPath,
	modelPath,
	vadPath,
	getIdleMs,
	onIdle,
	command = process.execPath,
	workerPath = WORKER,
}) {
	const token = randomBytes(24).toString("hex");
	let child = null;
	let url = null;
	let log = "";
	let starting = null;
	let stopping = null;
	let idle = null;
	let disposed = false;

	function clearIdle() {
		if (!idle) return;
		clearTimeout(idle);
		idle = null;
	}

	/**
	 * Pushes the idle deadline out.
	 *
	 * Every request arms this, which is what stops the countdown from killing
	 * the process under an open dictation: a recording longer than the window
	 * armed at spawn would otherwise lose its engine mid-sentence, and the next
	 * frame would fail against a dead port with every uncommitted word gone.
	 */
	function arm() {
		clearIdle();
		const idleMs = getIdleMs();
		if (disposed || idleMs === 0) return;
		idle = setTimeout(() => {
			idle = null;
			void stop().then(() => onIdle?.(name));
		}, idleMs);
		idle.unref?.();
	}

	function describe(message) {
		const detail = log.trim().split("\n").slice(-3).join(" ").slice(0, 400);
		return detail === "" ? message : `${message}: ${detail}`;
	}

	function readPort(handle) {
		return new Promise((resolve, reject) => {
			let buffer = "";
			const settle = () => {
				clearTimeout(timer);
				handle.stdout.off("data", onData);
				handle.off("exit", onExit);
				handle.off("error", onError);
			};
			const fail = message => {
				settle();
				reject(new Error(describe(message)));
			};
			const onExit = code => fail(`the dictation engine exited while starting (code ${code})`);
			// A spawn that cannot execute emits `error` and never `exit`. Without
			// this listener the event is unhandled, which is fatal to the whole
			// Node process — in the desktop app that is the LearnHarness server.
			const onError = error => fail(`the dictation engine could not start: ${error.message}`);
			const onData = chunk => {
				buffer += chunk;
				const newline = buffer.indexOf("\n");
				if (newline < 0) {
					if (buffer.length > 64 * 1024) fail("the dictation engine sent an unexpected startup message");
					return;
				}
				const line = buffer.slice(0, newline).trim();
				settle();
				let port = Number.NaN;
				try {
					port = JSON.parse(line).port;
				} catch {
					reject(new Error(`the dictation engine failed to start: ${line.slice(0, 200)}`));
					return;
				}
				if (Number.isInteger(port) && port > 0 && port <= 65535) resolve(port);
				else reject(new Error(`the dictation engine announced an unusable port: ${line.slice(0, 80)}`));
			};
			const timer = setTimeout(() => fail("the dictation engine did not start in time"), START_TIMEOUT_MS);
			timer.unref?.();
			handle.stdout.on("data", onData);
			handle.once("exit", onExit);
			handle.once("error", onError);
		});
	}

	async function start() {
		if (disposed) throw new Error("the tinyasr dictation plugin was unloaded");
		if (!existsSync(wasmPath)) throw new Error("the tinyasr WebAssembly module is missing from the plugin bundle");
		const handle = spawn(command, [workerPath, JSON.stringify({ wasmPath, modelPath, vadPath })], {
			stdio: ["pipe", "pipe", "pipe"],
			// In the desktop app `process.execPath` is the Electron binary; this
			// makes the child run as Node instead of opening a second app window.
			env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", [TOKEN_VARIABLE]: token },
			windowsHide: true,
		});
		handle.stdout.setEncoding("utf8");
		handle.stderr.setEncoding("utf8");
		handle.stderr.on("data", chunk => {
			log = `${log}${chunk}`.slice(-MAX_LOG_BYTES);
		});
		handle.stdin.on("error", () => {});
		// A long-lived listener: a fault after startup must not become an
		// unhandled `error` event either, and dropping the handle makes the next
		// request spawn a fresh worker.
		handle.on("error", error => {
			log = `${log}${error.message}\n`.slice(-MAX_LOG_BYTES);
			if (child !== handle) return;
			child = null;
			url = null;
			clearIdle();
		});
		handle.once("exit", () => {
			if (child !== handle) return;
			child = null;
			url = null;
			clearIdle();
		});
		let port;
		try {
			port = await readPort(handle);
		} catch (error) {
			handle.kill("SIGKILL");
			throw error;
		}
		child = handle;
		url = `http://127.0.0.1:${port}`;
		arm();
		return url;
	}

	/** Spawns on first use; concurrent callers share the one spawn. */
	function ensure() {
		if (child && url) return Promise.resolve(url);
		starting ??= start().finally(() => {
			starting = null;
		});
		return starting;
	}

	async function request(path, init = {}) {
		const target = await ensure();
		const response = await fetch(`${target}${path}`, {
			...init,
			headers: { ...init.headers, authorization: `Bearer ${token}` },
		});
		const payload = await response.json().catch(() => null);
		if (!response.ok) throw new Error(payload?.error ?? `the dictation engine answered ${response.status}`);
		arm();
		return payload;
	}

	function stop() {
		stopping ??= new Promise(resolve => {
			const handle = child;
			child = null;
			url = null;
			clearIdle();
			if (!handle || handle.exitCode !== null) {
				resolve();
				return;
			}
			// Resolved on either terminal event: a process that fails to die by
			// signal reports `error` instead of `exit`, and waiting on `exit`
			// alone would leave `dispose()` pending forever.
			handle.once("exit", resolve);
			handle.once("error", resolve);
			handle.kill("SIGTERM");
		}).finally(() => {
			stopping = null;
		});
		return stopping;
	}

	return {
		name,
		ensure,
		request,
		arm,
		stop,
		dispose() {
			disposed = true;
			return stop();
		},
	};
}

function createEnginePool({ wasmPath, modelsDirectory, getIdleMs, onIdle }) {
	const workers = new Map();

	function workerFor(name) {
		const warm = workers.get(name);
		if (warm) return warm;
		for (const [other, worker] of workers) {
			workers.delete(other);
			void worker.stop();
		}
		const worker = createWorker({
			name,
			wasmPath,
			modelPath: join(modelsDirectory, `${name}.tzf`),
			vadPath: join(modelsDirectory, "silero_vad.onnx"),
			getIdleMs,
			onIdle: gone => {
				if (workers.get(gone) === worker) workers.delete(gone);
				onIdle?.(gone);
			},
		});
		workers.set(name, worker);
		return worker;
	}

	return {
		workerFor,
		/** Restarts every countdown, for a settings change that moves it. */
		armAll() {
			for (const worker of workers.values()) worker.arm();
		},
		async dispose() {
			const all = [...workers.values()];
			workers.clear();
			await Promise.all(all.map(worker => worker.dispose()));
		},
	};
}

module.exports = { createEnginePool, createWorker };
