"use strict";

/**
 * Binding to the tinyasr WebAssembly build (GPL-3.0-or-later).
 *
 * It imports exactly one thing, `env.now`, and exports its own linear memory.
 * Every call that returns a pointer must be paired with a `tinyasr_dealloc`
 * of the length that was allocated: the build is compiled with
 * `panic = "abort"`, so a mismatched free traps the instance instead of
 * raising a catchable error. This module therefore never frees a pointer it
 * did not allocate and never keeps a memory view across an allocation, since
 * growing the memory detaches every existing view.
 *
 * Only the streaming path is bound: dictation feeds live frames and never
 * needs a whole-file transcription.
 */

const { readFileSync } = require("node:fs");

/** Rate the model was trained at, and the rate the host captures at. */
const SAMPLE_RATE = 16000;

const now = () => performance.now() / 1000;

/**
 * Loads the module and the model files, and returns a session factory.
 *
 * @param {{ wasmPath: string, modelPath: string, vadPath: string }} paths
 */
async function loadEngine(paths) {
	const module = await WebAssembly.compile(readFileSync(paths.wasmPath));
	const api = new WebAssembly.Instance(module, { env: { now } }).exports;

	const memory = () => new Uint8Array(api.memory.buffer);
	const allocBytes = (bytes) => {
		const pointer = api.tinyasr_alloc(bytes.length);
		if (!pointer) throw new Error("tinyasr ran out of memory allocating input");
		memory().set(bytes, pointer);
		return [pointer, bytes.length];
	};
	const allocString = (text) => allocBytes(new TextEncoder().encode(`${text}\0`));
	const release = ([pointer, length]) => {
		if (pointer) api.tinyasr_dealloc(pointer, length);
	};
	const readString = (pointer) => {
		if (!pointer) return null;
		const bytes = memory();
		let end = pointer;
		while (end < bytes.length && bytes[end] !== 0) end += 1;
		return new TextDecoder().decode(bytes.subarray(pointer, end));
	};

	const asr = allocBytes(readFileSync(paths.modelPath));
	const vad = allocBytes(readFileSync(paths.vadPath));
	const errorLength = 256;
	const errorPointer = api.tinyasr_alloc(errorLength);
	let models;
	let failure = null;
	try {
		models = api.tinyasr_load(asr[0], asr[1], vad[0], vad[1], errorPointer, errorLength);
		failure = readString(errorPointer);
	} finally {
		release(asr);
		release(vad);
		if (errorPointer) api.tinyasr_dealloc(errorPointer, errorLength);
	}
	if (!models) throw new Error(failure || "tinyasr refused to load the model");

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
		if (!scratch) throw new Error("tinyasr ran out of memory starting a stream");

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
				new Float32Array(api.memory.buffer, scratch, samples.length).set(samples);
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

	function dispose() {
		if (models) {
			api.tinyasr_free(models);
			models = null;
		}
	}

	return { version, chunkMs, languages, openStream, dispose };
}

module.exports = { SAMPLE_RATE, loadEngine };
