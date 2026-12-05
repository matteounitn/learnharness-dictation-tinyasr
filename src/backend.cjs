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
		modelsDirectory: store.modelsDirectory,
		getIdleMs: () => settings.idleMinutes * 60_000,
	});

	const notify = (topic, data) => ctx.events.emit(topic, data);

	const sessions = new Map();
	let serial = 0;

	/** The state the frontend paints, kept plain so it survives the JSON bridge. */
	function state() {
		return {
			settings,
			installed: MODEL_PACKAGES.filter(one => store.installed(one.name)).map(one => one.name),
		};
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
		const payload = await enqueue(session, () =>
			session.worker.request(`/stream/finish${discard ? "?discard=1" : ""}`, { method: "POST" }),
		);
		if (discard) return { text: "" };
		return { text: joinText(session.transcript.consume(payload?.events), session.transcript.settle()) };
	}

	async function applySettings(patch) {
		settings = mergeSettings(settings, patch);
		writeSettings(dataDirectory, settings);
		pool.armAll();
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
