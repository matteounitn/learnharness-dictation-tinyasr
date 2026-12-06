"use strict";

/**
 * The process that owns the tinyasr engine (GPL-3.0-or-later).
 *
 * The WebAssembly build is compiled with `panic = "abort"`, so an internal
 * failure traps the instance and cannot be caught from JavaScript. Living in
 * its own process means a bad frame kills this worker instead of the server
 * that runs LearnHarness; the parent sees the exit and spawns a fresh worker on
 * the next dictation.
 *
 * Protocol: exactly one line, `{"port":<number>,"threads":<n>,"pooled":<bool>}`, on stdout once the server
 * listens on an ephemeral loopback port. The parent then speaks HTTP with the
 * bearer token it passed through the environment, which is deleted here
 * immediately so nothing this process starts can read it.
 */

const { timingSafeEqual } = require("node:crypto");
const { createServer } = require("node:http");
const { SAMPLE_RATE, loadEngine } = require("./engine.cjs");

/** A capture frame is 4 KiB; this only stops an absurd body from a stray client. */
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

const TOKEN_VARIABLE = "LEARNHARNESS_TINYASR_TOKEN";

function readConfig() {
	const raw = process.argv[2];
	if (!raw) throw new Error("the tinyasr worker was started without a configuration");
	const config = JSON.parse(raw);
	// `mtWasmPath` is optional: without it the engine falls back to the
	// single-threaded build, which is a complete engine at a lower speed.
	for (const key of ["wasmPath", "modelPath", "vadPath"]) {
		if (typeof config[key] !== "string" || !config[key]) {
			throw new Error(`the tinyasr worker configuration is missing ${key}`);
		}
	}
	return config;
}

/** Constant time: a loopback port is not by itself an authorisation. */
function authorized(header, expected) {
	if (typeof header !== "string") return false;
	const given = Buffer.from(header);
	const wanted = Buffer.from(`Bearer ${expected}`);
	return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function reply(response, status, payload) {
	const body = JSON.stringify(payload);
	response.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
	});
	response.end(body);
}

function readBody(request) {
	return new Promise((resolve, reject) => {
		const declared = Number(request.headers["content-length"] ?? 0);
		if (!Number.isFinite(declared) || declared <= 0) {
			reject(Object.assign(new Error("missing audio body"), { status: 400 }));
			return;
		}
		if (declared > MAX_AUDIO_BYTES) {
			reject(Object.assign(new Error("audio body is too large"), { status: 413 }));
			return;
		}
		const parts = [];
		let size = 0;
		request.on("data", part => {
			size += part.length;
			if (size > MAX_AUDIO_BYTES) {
				reject(Object.assign(new Error("audio body is too large"), { status: 413 }));
				request.destroy();
				return;
			}
			parts.push(part);
		});
		request.on("end", () => resolve(new Uint8Array(Buffer.concat(parts))));
		request.on("error", reject);
	});
}

async function main() {
	const config = readConfig();
	const token = process.env[TOKEN_VARIABLE];
	if (!token) throw new Error("the tinyasr worker was started without a token");
	delete process.env[TOKEN_VARIABLE];

	const engine = await loadEngine(config);
	process.stderr.write(`tinyasr: engine ready on ${engine.threads} thread${engine.threads === 1 ? "" : "s"}\n`);

	// One live session at a time: a loaded model carries one decoder, and the
	// host gives dictation a single microphone.
	let live = null;

	function closeLive(produce) {
		const current = live;
		live = null;
		if (!current) return [];
		if (!produce) {
			current.dispose();
			return [];
		}
		return current.finish();
	}

	/**
	 * `/stream/start` opens a session, `/stream/push` feeds raw little-endian
	 * float32 mono 16 kHz samples and answers with the events they produced,
	 * `/stream/finish` closes it and returns the final events. Every transition
	 * is explicit, so an abandoned dictation frees the decoder instead of
	 * pinning it for the life of the process.
	 */
	async function handleStream(request, response, path) {
		if (request.method !== "POST") {
			reply(response, 405, { error: "method not allowed" });
			return;
		}
		const url = new URL(request.url, "http://127.0.0.1");

		if (path === "/stream/start") {
			closeLive(false);
			// An empty `?language=` means "let the model decide", not "decode
			// every language": each candidate costs a full extra pass.
			const requested = url.searchParams.get("language");
			const language = requested === null || requested.trim() === "" ? "auto" : requested.trim();
			const beam = Number(url.searchParams.get("beam") ?? 0) || 0;
			const lowCpu = url.searchParams.get("lowCpu") !== "0";
			await readBody(request).catch(() => new Uint8Array(0));
			live = engine.openStream(language, { beam, lowCpu });
			reply(response, 200, { language, chunkMs: engine.chunkMs, sampleRate: SAMPLE_RATE });
			return;
		}

		if (path === "/stream/push") {
			if (!live) {
				reply(response, 409, { error: "no dictation stream is open" });
				return;
			}
			const audio = await readBody(request);
			if (audio.byteLength % 4 !== 0) {
				reply(response, 400, { error: "dictation audio must be float32 samples" });
				return;
			}
			// A plain copy: the request buffer is not guaranteed to be 4-byte
			// aligned, and the engine reads through a typed view.
			const samples = new Float32Array(audio.byteLength / 4);
			new Uint8Array(samples.buffer).set(audio);
			const started = performance.now();
			const events = live.push(samples);
			reply(response, 200, {
				events,
				inferenceSeconds: (performance.now() - started) / 1000,
				audioSeconds: samples.length / SAMPLE_RATE,
			});
			return;
		}

		if (path === "/stream/finish") {
			reply(response, 200, { events: closeLive(url.searchParams.get("discard") !== "1") });
			return;
		}

		reply(response, 404, { error: "not found" });
	}

	const server = createServer((request, response) => {
		void (async () => {
			const path = request.url?.split("?")[0] ?? "";
			if (path !== "/health" && !path.startsWith("/stream/")) {
				reply(response, 404, { error: "not found" });
				return;
			}
			if (!authorized(request.headers.authorization, token)) {
				reply(response, 401, { error: "unauthorized" });
				return;
			}
			try {
				if (path === "/health") {
					reply(response, 200, {
						ok: true,
						version: engine.version,
						chunkMs: engine.chunkMs,
						languages: engine.languages,
						// What the engine actually got: `pooled` false means the atomics
						// build did not run and this is the single-threaded fallback.
						threads: engine.threads,
						pooled: engine.pooled,
						steps: engine.steps(),
						streaming: live !== null,
					});
					return;
				}
				await handleStream(request, response, path);
			} catch (error) {
				reply(response, error?.status ?? 500, { error: error?.message ?? "dictation failed" });
				// A lost helper leaves the Wasm frames that ran on it unfinished, so
				// this instance cannot be trusted with another step. Answering the
				// request first tells the caller what happened; exiting hands the
				// next dictation to a fresh worker instead of a wedged one.
				if (error?.fatal) setTimeout(() => process.exit(1), 50).unref();
			}
		})();
	});

	server.keepAliveTimeout = 5000;
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	// The announcement carries what the engine actually got: the host repeats it
	// in the settings row, so the silent single-threaded fallback is visible
	// instead of looking like the thread setting did nothing.
	process.stdout.write(
		`${JSON.stringify({ port: server.address().port, threads: engine.threads, pooled: engine.pooled })}\n`,
	);
	// The parent reads one line and may close the pipe; without a listener that
	// EPIPE is an unhandled `error` and would kill the worker mid-dictation.
	process.stdout.on("error", () => {});

	const shutdown = () => {
		closeLive(false);
		server.close(async () => {
			await engine.dispose();
			process.exit(0);
		});
		// Never hang on a socket the parent forgot about.
		setTimeout(() => process.exit(0), 2000).unref();
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	process.stdin.on("end", shutdown);
	process.stdin.resume();
}

main().catch(error => {
	process.stderr.write(`${error?.stack ?? error}\n`, () => process.exit(1));
});
