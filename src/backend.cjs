"use strict";

/**
 * The server half: model downloads, warm engine processes, and the calls one
 * dictation is driven through.
 *
 * Every captured frame crosses this bridge and is relayed to the worker over
 * loopback HTTP. The indirection is the point: the worker listens on a port
 * only this process may reach, and its bearer token never enters the renderer,
 * so page script can neither address the engine nor read the secret that
 * authorises it.
 */

const { join } = require("node:path");
const { MODEL_PACKAGES, requireModel } = require("./languages.cjs");
const { createModelStore, sweepPartials } = require("./models.cjs");
const { decodeFrame, int16ToFloat32 } = require("./pcm.cjs");
const { createEnginePool } = require("./pool.cjs");
const { decoderOptions, mergeSettings } = require("./settings.cjs");
const { readSettings, writeSettings } = require("./settings-store.cjs");
const { createTranscript, joinText } = require("./transcript.cjs");

/** One notification per visible percent: per-chunk progress would flood the renderer. */
const PROGRESS_STEP = 2;

function activate(ctx) {
	const dataDirectory = ctx.dataDirectory;
	sweepPartials(dataDirectory);

	let settings = readSettings(dataDirectory);
	const store = createModelStore({ directory: dataDirectory });
	const pool = createEnginePool({
		wasmPath: join(ctx.directory, "assets", "tinyasr.wasm"),
		mtWasmPath: join(ctx.directory, "assets", "tinyasr-mt.wasm"),
		modelsDirectory: store.modelsDirectory,
		getEngineOptions: () => decoderOptions(settings),
		getIdleMs: () => settings.idleMinutes * 60_000,
	});

	const notify = (topic, data) => ctx.events.emit(topic, data);

	const sessions = new Map();
	// Sessions whose decoder is closing but not closed yet. They are out of the
	// map so an in-flight frame finds nothing to push into, yet they still hold
	// their worker: recycling it here would cut the sentence being drained.
	let closing = 0;
	let serial = 0;
	// Set when a settings change lands mid-dictation: the running session keeps
	// its worker, and the last one to close replaces it.
	let stale = false;

	/** The state the frontend paints, kept plain so it survives the JSON bridge. */
	function state() {
		return {
			settings,
			// What the warm engine actually got, which is not always what the
			// settings ask for: a machine without atomics support falls back to
			// the single-threaded engine, and the settings panel repeats this.
			threads: warmThreads().threads,
			pooled: warmThreads().pooled,
			installed: MODEL_PACKAGES.filter(one => store.installed(one.name)).map(one => one.name),
		};
	}

	/**
	 * What the warm worker reports about itself, or nulls when none is up.
	 *
	 * A worker that exists but has not spawned yet reports nulls too: "not
	 * running" and "running the fallback" must not look the same.
	 */
	function warmThreads() {
		for (const model of MODEL_PACKAGES) {
			const worker = pool.peek(model.name);
			if (worker?.threads) return { threads: worker.threads, pooled: worker.pooled };
		}
		return { threads: null, pooled: null };
	}

	function meter(name) {
		let shown = -PROGRESS_STEP;
		return ({ received, total }) => {
			const percent = total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0;
			if (percent !== 100 && percent < shown + PROGRESS_STEP) return;
			shown = percent;
			notify("download-progress", { model: name, percent, received, total });
		};
	}

	/**
	 * Brings one package onto disk.
	 *
	 * Concurrent requests for a package collapse onto a single transfer inside
	 * the store, so two starts never run rival 30 MB downloads; the second waits
	 * for the first. The signal reaches `fetch`, so a cancelled `ready` stops
	 * the transfer instead of leaving it running for nobody.
	 */
	async function prepare(language, signal) {
		const model = requireModel(language);
		await store.ensure(model.name, { signal, onProgress: meter(model.name) });
		return model.name;
	}

	async function open(language) {
		const requested = requireModel(language);
		const worker = pool.workerFor(requested.name);
		const { beam, lowCpu } = decoderOptions(settings);
		const query = `language=${encodeURIComponent(language.trim())}&beam=${beam}&lowCpu=${lowCpu ? 1 : 0}`;
		const opened = await worker.request(`/stream/start?${query}`, { method: "POST", body: "" });
		const session = {
			id: `s${(serial += 1)}`,
			worker,
			transcript: createTranscript(),
			chunkMs: opened?.chunkMs ?? 0,
			tail: Promise.resolve(),
			closed: false,
		};
		sessions.set(session.id, session);
		return session;
	}

	/**
	 * Worker calls for one session run strictly one after another.
	 *
	 * The recogniser keeps one decoder per session, and `finish` frees it: a push
	 * still decoding when that happens would feed a freed session and trap the
	 * worker. Serializing is also what keeps the transcript in audio order.
	 */
	function enqueue(session, call) {
		const run = session.tail.then(call, call);
		session.tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * Feeds one capture frame and answers with whatever text it committed.
	 *
	 * A frame that arrives after the host ended the run is a race with teardown,
	 * not a fault, so it is dropped rather than raised: `finish`/`cancel` are
	 * already idempotent for the same reason.
	 */
	async function push(id, frame) {
		const session = sessions.get(id);
		if (!session || session.closed) return { text: "" };
		const audio = int16ToFloat32(decodeFrame(frame));
		const payload = await enqueue(session, () =>
			session.closed
				? null
				: session.worker.request("/stream/push", {
						method: "POST",
						headers: { "content-type": "application/octet-stream" },
						body: audio.buffer,
					}),
		);
		if (!payload) return { text: "" };
		return { text: session.transcript.consume(payload.events) };
	}

	/**
	 * Ends one session.
	 *
	 * `discard` closes the decoder without draining it, which is what a cancel
	 * means. The session leaves the map first, so a frame still in flight finds
	 * nothing to push into rather than a decoder freed underneath it.
	 */
	async function close(id, discard) {
		const session = sessions.get(id);
		if (!session || session.closed) return { text: "" };
		session.closed = true;
		sessions.delete(id);
		closing += 1;
		let payload;
		try {
			payload = await enqueue(session, () =>
				session.worker.request(`/stream/finish${discard ? "?discard=1" : ""}`, { method: "POST" }),
			);
		} finally {
			closing -= 1;
		}
		const text = discard
			? ""
			: joinText(session.transcript.consume(payload?.events), session.transcript.settle());
		// A pending recycle is housekeeping: stopping a worker takes as long as its
		// shutdown, and the last word of a dictation must not wait for that.
		if (idle() && stale) {
			stale = false;
			void pool.recycle();
		}
		return { text };
	}

	/** True when no dictation is holding a worker, not even one that is draining. */
	function idle() {
		return sessions.size === 0 && closing === 0;
	}

	async function applySettings(patch) {
		const before = decoderOptions(settings);
		settings = mergeSettings(settings, patch);
		writeSettings(dataDirectory, settings);
		const after = decoderOptions(settings);
		// The decoder and the thread count are fixed when a model loads, so a
		// change to either only takes effect on a fresh worker. A live dictation
		// keeps the worker it started on — killing it would cut the sentence —
		// and the change waits for the last session to close.
		const changed = before.beam !== after.beam || before.lowCpu !== after.lowCpu || before.threads !== after.threads;
		if (!changed) pool.armAll();
		else if (!idle()) stale = true;
		else await pool.recycle();
		return state();
	}

	ctx.handle("state", () => state());

	ctx.handle("prepare", async input => {
		await prepare(input?.language, ctx.signal);
		return state();
	});

	ctx.handle("cancel-download", input => {
		store.cancel(requireModel(input?.language).name);
		return null;
	});

	ctx.handle("open", async input => {
		const session = await open(input?.language);
		return { session: session.id, chunkMs: session.chunkMs };
	});

	ctx.handle("push", input => push(input?.session, input?.frame));
	ctx.handle("finish", input => close(input?.session, false));
	ctx.handle("cancel", input => close(input?.session, true));

	ctx.handle("save-settings", input => applySettings(input?.settings));

	ctx.cleanup(async () => {
		for (const session of sessions.values()) session.closed = true;
		sessions.clear();
		await pool.dispose();
	});
}

module.exports = { activate };
