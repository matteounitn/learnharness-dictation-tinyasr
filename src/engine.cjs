"use strict";

/**
 * Binding to the tinyasr WebAssembly build (GPL-3.0-or-later).
 *
 * Two upstream builds are shipped. The single-threaded one imports exactly one
 * thing, `env.now`, and exports its own linear memory. The atomics build
 * (`-mt`) imports a shared `env.memory` and an `env.parallel_for`, and hands
 * each parallel step to helper threads; it is preferred because the search
 * dominates the cost of a decode and it parallelises well.
 *
 * Every call that returns a pointer must be paired with a `tinyasr_dealloc`
 * of the length that was allocated: the builds are compiled with
 * `panic = "abort"`, so a mismatched free traps the instance instead of raising
 * a catchable error. This module therefore never frees a pointer it did not
 * allocate and never keeps a memory view across an allocation, since growing
 * the memory detaches every existing view.
 *
 * Only the streaming path is bound: dictation feeds live frames and never
 * needs a whole-file transcription.
 */

const { readFileSync } = require("node:fs");

const { startPool, threadCount } = require("./parallel.cjs");

/** Rate the model was trained at, and the rate the host captures at. */
const SAMPLE_RATE = 16000;

const now = () => performance.now() / 1000;

/**
 * Loads the engine from disk and returns a session factory.
 *
 * @param {{ wasmPath: string, mtWasmPath?: string, modelPath: string, vadPath: string, threads?: number }} paths
 */
async function loadEngine(paths) {
	const threads = threadCount(paths.threads);
	const threaded = threads > 1 ? await compileThreaded(paths, threads) : null;
	return threaded ?? compileSingle(paths);
}

/**
 * Compiles the atomics build and raises its helper pool.
 *
 * @returns {Promise<object | null>} the engine, or null when it cannot run
 */
async function compileThreaded(paths, threads) {
	let module;
	let memory;
	try {
		module = await WebAssembly.compile(readFileSync(paths.mtWasmPath));
		memory = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
	} catch {
		// No atomics support, or the asset is missing: the single-threaded build
		// below is a complete engine, so this is a downgrade, not a failure.
		return null;
	}

	let pool = null;
	return bind({
		module,
		threads,
		pooled: true,
		paths,
		env: {
			memory,
			now,
			// The library asks the host to run a step: the pool does the work,
			// and this thread takes its share too.
			parallel_for: (count, task, context) => pool.parallelFor(count, task, context),
		},
		ready: async (api) => {
			pool = await startPool({
				module,
				memory,
				api,
				control: new SharedArrayBuffer(64),
				threads,
			});
		},
		// `tinyasr_set_parallel_for` takes the loaded models, not the instance,
		// so it runs once the load has produced them: before that call the
		// library has no pool and would run every step on the calling thread.
		afterLoad: (api, models) => api.tinyasr_set_parallel_for(models, api.tinyasr_web_parallel_for(), 0, threads),
		closed: () => pool?.close() ?? Promise.resolve(),
		// Read through the pool so a caller can tell a threaded engine from one
		// that was configured for threads but never offloaded a step.
		steps: () => pool?.steps() ?? 0,
	});
}

/** Compiles the single-threaded build. */
function compileSingle(paths) {
	return WebAssembly.compile(readFileSync(paths.wasmPath)).then((module) =>
		bind({ module, threads: 1, pooled: false, paths, env: { now } }),
	);
}

/**
 * Instantiates one compiled module and wraps it into the session factory.
 *
 * @param {object} options
 * @param {WebAssembly.Module} options.module compiled build
 * @param {number} options.threads threads this instance may use
 * @param {boolean} options.pooled whether the atomics build ran, rather than the fallback
 * @param {{ modelPath: string, vadPath: string }} options.paths
 * @param {object} options.env the module's imports
 * @param {((api: object) => Promise<void>) | undefined} [options.ready] wiring before the model load
 * @param {((api: object, models: number) => void) | undefined} [options.afterLoad] wiring after it
 * @param {(() => Promise<void>) | undefined} [options.closed] teardown of anything `ready` raised
 * @param {(() => number) | undefined} [options.steps] steps offloaded to helpers so far
 */
async function bind({ module, threads, pooled, paths, env, ready, afterLoad, closed, steps }) {
	const api = new WebAssembly.Instance(module, { env }).exports;
	if (ready) await ready(api);

	const heap = api.memory ?? env.memory;
	const memory = () => new Uint8Array(heap.buffer);
	const allocBytes = (bytes) => {
		const pointer = api.tinyasr_alloc(bytes.length);
		if (!pointer) throw new Error("tinyasr ran out of memory allocating input");
		memory().set(bytes, pointer);
		return [pointer, bytes.length];
	};
	const allocString = (text) => allocBytes(new TextEncoder().encode(`${text}\0`));
	// Tolerates an absent buffer: the model load allocates three and frees all
	// three from one `finally`, which runs even if the second never landed.
	const release = (buffer) => {
		if (!buffer) return;
		const [pointer, length] = buffer;
		if (pointer) api.tinyasr_dealloc(pointer, length);
	};
	const readString = (pointer) => {
		if (!pointer) return null;
		const bytes = memory();
		let end = pointer;
		while (end < bytes.length && bytes[end] !== 0) end += 1;
		return new TextDecoder().decode(bytes.subarray(pointer, end));
	};

	// The three buffers are allocated inside the `try`: a throw between two
	// allocations would otherwise leave the earlier one in the heap with nothing
	// holding it, and the heap is the worker's whole life.
	const errorLength = 256;
	let asr;
	let vad;
	let errorPointer;
	let models;
	let failure = null;
	try {
		asr = allocBytes(readFileSync(paths.modelPath));
		vad = allocBytes(readFileSync(paths.vadPath));
		errorPointer = api.tinyasr_alloc(errorLength);
		// `tinyasr_load` writes its message here, so a zero pointer would have it
		// write at the heap base; `allocBytes` throws the same way for its own.
		if (!errorPointer) throw new Error("tinyasr ran out of memory reporting a load failure");
		models = api.tinyasr_load(asr[0], asr[1], vad[0], vad[1], errorPointer, errorLength);
		failure = readString(errorPointer);
	} finally {
		release(asr);
		release(vad);
		if (errorPointer) api.tinyasr_dealloc(errorPointer, errorLength);
	}
	if (!models) throw new Error(failure || "tinyasr refused to load the model");
	try {
		if (afterLoad) afterLoad(api, models);
	} catch (error) {
		// The instance is unusable from here, so the caller never gets a factory
		// to dispose: the model and the pool have to go now.
		api.tinyasr_free(models);
		if (closed) await closed();
		throw error;
	}

	const version = api.tinyasr_version();
	const chunkMs = api.tinyasr_chunk_ms(models);
	const languages = [];
	for (let i = 0; i < api.tinyasr_lang_count(models); i += 1) {
		languages.push(readString(api.tinyasr_lang(models, i)));
	}

	/**
	 * Opens a streaming session for one language.
	 *
	 * The caller must call `finish` or `dispose` exactly once, or the session's
	 * sample buffer leaks inside the WebAssembly heap. `finish` returns the
	 * events that are final, including the commit of the sentence still open
	 * when audio stopped.
	 *
	 * @param {string} language a model language, or "auto" to decode against all
	 * @param {{ beam?: number, lowCpu?: boolean }} [options]
	 */
	function openStream(language, options = {}) {
		const langs = language && language !== "auto" ? String(language) : "";
		const beam = options.beam ?? 0;
		const lowCpu = options.lowCpu ? 1 : 0;
		const langsPointer = allocString(langs);
		let session;
		try {
			session = api.tinyasr_session_new(models, langsPointer[0], langsPointer[0], api.tinyasr_clock(), beam, lowCpu);
		} finally {
			release(langsPointer);
		}
		if (!session) throw new Error("tinyasr could not open a streaming session");

		// The session is fed through one scratch buffer whose capacity only ever
		// grows: the pointer is reused, so the heap does not fragment while the
		// pages holding it stay pinned for the session's lifetime.
		let capacity = SAMPLE_RATE * 4;
		let scratch = api.tinyasr_alloc(capacity * 4);
		if (!scratch) {
			api.tinyasr_session_free(session);
			throw new Error("tinyasr ran out of memory starting a stream");
		}

		let finished = false;
		const ensure = (samples) => {
			if (samples <= capacity) return;
			let grown = capacity;
			while (grown < samples) grown *= 2;
			const next = api.tinyasr_alloc(grown * 4);
			if (!next) throw new Error("tinyasr ran out of memory growing a stream");
			api.tinyasr_dealloc(scratch, capacity * 4);
			scratch = next;
			capacity = grown;
		};
		const drain = (pointer) => {
			if (!pointer) return [];
			const encoded = readString(pointer);
			if (!encoded) return [];
			const parsed = JSON.parse(encoded);
			return Array.isArray(parsed) ? parsed : [];
		};
		const teardown = () => {
			api.tinyasr_dealloc(scratch, capacity * 4);
			scratch = 0;
			api.tinyasr_session_free(session);
			session = 0;
		};

		return {
			/** Feeds mono 16 kHz float samples and returns the events they produced. */
			push(samples) {
				if (finished) throw new Error("the streaming session already finished");
				if (samples.length === 0) return [];
				ensure(samples.length);
				// The view is rebuilt after every allocation: growth detaches it.
				new Float32Array(heap.buffer, scratch, samples.length).set(samples);
				return drain(api.tinyasr_session_push(session, scratch, samples.length));
			},
			/** Closes the session and returns every remaining final event. */
			finish() {
				if (finished) return [];
				finished = true;
				try {
					return drain(api.tinyasr_session_finish(session));
				} finally {
					teardown();
				}
			},
			/** Abandons the session without producing a transcript. */
			dispose() {
				if (finished) return;
				finished = true;
				teardown();
			},
		};
	}

	async function dispose() {
		if (models) {
			api.tinyasr_free(models);
			models = null;
		}
		if (closed) await closed();
	}

	return { version, chunkMs, languages, threads, pooled, steps: steps ?? (() => 0), openStream, dispose };
}

module.exports = { SAMPLE_RATE, loadEngine };
