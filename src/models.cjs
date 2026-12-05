"use strict";

/**
 * Model storage in the plugin's writable data directory.
 *
 * A transfer writes to `<target>.part` and renames only after the SHA-256 of
 * its *decompressed* content matches the pinned digest, so a partial or
 * corrupted download can never be mistaken for an installed model and a failed
 * or aborted transfer leaves nothing behind. Transfers are serialized and a
 * second request for a package already in flight joins that one instead of
 * starting a rival 30 MB download.
 */

const { createHash } = require("node:crypto");
const { createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } = require("node:fs");
const { basename, join } = require("node:path");
const { Readable, Transform } = require("node:stream");
const { finished, pipeline } = require("node:stream/promises");
const { createGunzip } = require("node:zlib");
const { MODEL_PACKAGES, UPSTREAM_MODELS, VAD } = require("./languages.cjs");

const exists = path => {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
};

/** A dropped or cancelled waiter rejects instead of hanging on a foreign run. */
function untilAborted(promise, signal) {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		promise.then(
			value => {
				signal.removeEventListener("abort", stop);
				resolve(value);
			},
			error => {
				signal.removeEventListener("abort", stop);
				reject(error);
			},
		);
	});
}

function createModelStore({ directory, baseUrl = UPSTREAM_MODELS, packages = MODEL_PACKAGES, vad = VAD }) {
	const modelsDirectory = join(directory, "models");
	const downloads = new Map();
	const waiting = new Map();
	let tail = Promise.resolve();

	const modelPath = name => join(modelsDirectory, `${name}.tzf`);
	const vadPath = join(modelsDirectory, vad.file);

	/** A package is installed once its model and the shared VAD are both there. */
	const installed = name => exists(modelPath(name)) && exists(vadPath);

	/**
	 * Streams one `.gz` into place, hashing the decompressed bytes.
	 *
	 * The hash covers exactly what is written, so verification and installation
	 * cannot disagree. The rename is the commit point and the temporary file is
	 * removed on every failure path, including an abort, so an interrupted
	 * download restarts cleanly rather than resuming into a corrupt file.
	 */
	async function transfer(url, destination, checksum, { signal, onProgress }) {
		const response = await fetch(url, { signal });
		if (!response.ok) throw new Error(`the model download was refused with HTTP ${response.status}`);
		mkdirSync(modelsDirectory, { recursive: true });
		const part = `${destination}.part`;
		const hash = createHash("sha256");
		const total = Number(response.headers.get("content-length")) || 0;
		const file = createWriteStream(part);
		let received = 0;
		try {
			await pipeline(
				Readable.fromWeb(response.body),
				new Transform({
					transform(chunk, _encoding, done) {
						received += chunk.length;
						onProgress?.({ received, total });
						done(null, chunk);
					},
				}),
				createGunzip(),
				new Transform({
					transform(chunk, _encoding, done) {
						hash.update(chunk);
						done(null, chunk);
					},
				}),
				file,
			);
			const actual = hash.digest("hex");
			if (actual !== checksum) {
				throw new Error(
					`${basename(destination)} did not match its pinned SHA-256 ` +
						`(expected ${checksum}, got ${actual}). Nothing was installed.`,
				);
			}
			renameSync(part, destination);
		} finally {
			// The write handle opens asynchronously, so an abort can reach here
			// before the file exists; removing it then would let the pending open
			// recreate an empty `.part`. Waiting for the close makes the removal
			// final, which is what "nothing was installed" promises.
			if (!file.closed) {
				file.destroy();
				await finished(file).catch(() => {});
			}
			rmSync(part, { force: true });
		}
	}

	async function download(name, { signal, onProgress } = {}) {
		const controller = new AbortController();
		downloads.set(name, controller);
		const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		try {
			if (!exists(vadPath)) {
				await transfer(`${baseUrl}${vad.file}.gz`, vadPath, vad.sha256, { signal: lifetime, onProgress });
			}
			const model = packages.find(one => one.name === name);
			if (!model) throw new Error(`there is no tinyasr model named ${name}`);
			await transfer(`${baseUrl}${name}.tzf.gz`, modelPath(name), model.sha256, { signal: lifetime, onProgress });
		} finally {
			downloads.delete(name);
		}
	}

	/** Resolves once a package and the shared VAD model are on disk. */
	function ensure(name, options = {}) {
		if (!packages.some(one => one.name === name)) {
			return Promise.reject(new Error(`there is no tinyasr model named ${name}`));
		}
		if (installed(name)) return Promise.resolve();
		const running = waiting.get(name);
		if (running) return untilAborted(running, options.signal);
		const run = tail.then(() => download(name, options));
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		waiting.set(name, run);
		const settle = () => {
			if (waiting.get(name) === run) waiting.delete(name);
		};
		void run.then(settle, settle);
		return untilAborted(run, options.signal);
	}

	/** Stops the transfer in flight for one package. */
	function cancel(name) {
		downloads.get(name)?.abort(new Error(`the ${name} model download was cancelled`));
	}

	return { modelsDirectory, modelPath, vadPath, installed, ensure, cancel };
}

/** Removes `.part` leftovers from a transfer a crash interrupted. */
function sweepPartials(directory) {
	const modelsDirectory = join(directory, "models");
	if (!exists(modelsDirectory)) return;
	for (const name of readdirSync(modelsDirectory)) {
		if (name.endsWith(".part")) rmSync(join(modelsDirectory, name), { force: true });
	}
}

module.exports = { createModelStore, sweepPartials };
