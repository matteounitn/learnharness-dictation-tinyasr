"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { gzipSync } = require("node:zlib");
const { createModelStore, sweepPartials } = require("../src/models.cjs");

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const gzip = text => gzipSync(Buffer.from(text));

/**
 * Serves the same `.gz` routes the upstream repository exposes, from memory.
 *
 * The store then runs its real fetch → gunzip → hash → rename path, and the
 * request log makes "one transfer at a time" observable.
 */
async function catalogue(files, sliceDelay) {
	const requests = [];
	const server = createServer((request, response) => {
		requests.push(request.url);
		const body = files[request.url];
		if (!body) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "content-length": body.length });
		// Delivered in slices so an abort has an in-flight transfer to stop.
		const size = Math.ceil(body.length / 3);
		const send = offset => {
			response.write(body.subarray(offset, offset + size));
			if (offset + size < body.length) setTimeout(() => send(offset + size), sliceDelay);
			else response.end();
		};
		send(0);
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	return {
		baseUrl: `http://127.0.0.1:${server.address().port}/`,
		requests,
		close: () => new Promise(resolve => server.close(resolve)),
	};
}

const VAD_TEXT = "voice activity detection";
const MODEL_TEXT = "the model payload";

function fixture(options = {}) {
	const model = Buffer.from(options.model ?? MODEL_TEXT);
	return {
		packages: [{ name: "test-pack", languages: ["en"], sha256: options.modelSha256 ?? digest(model) }],
		vad: { file: "silero_vad.onnx", sha256: options.vadSha256 ?? digest(Buffer.from(VAD_TEXT)) },
		files: {
			"/silero_vad.onnx.gz": gzip(VAD_TEXT),
			"/test-pack.tzf.gz": gzip(MODEL_TEXT),
		},
		model,
	};
}

const partials = directory => {
	try {
		return readdirSync(directory).filter(name => name.endsWith(".part"));
	} catch {
		return [];
	}
};

/** Waits for a cancelled transfer to finish unwinding before inspecting the disk. */
async function settle(directory) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (partials(directory).length === 0) return;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error(`a temporary download survived cancellation: ${partials(directory).join(", ")}`);
}

/** Runs one case against a fresh store, data directory and fixture server. */
async function withStore(run, options = {}) {
	const data = fixture(options);
	const server = await catalogue(data.files, options.sliceDelay ?? 5);
	const directory = mkdtempSync(join(tmpdir(), "tinyasr-store-"));
	try {
		await run({
			store: createModelStore({ directory, baseUrl: server.baseUrl, packages: data.packages, vad: data.vad }),
			directory,
			data,
			server,
		});
	} finally {
		await server.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

test("a verified package lands decompressed and installed", async () => {
	await withStore(async ({ store, data }) => {
		assert.equal(store.installed("test-pack"), false);
		const progress = [];
		await store.ensure("test-pack", { onProgress: event => progress.push(event) });
		assert.equal(store.installed("test-pack"), true);
		assert.deepEqual(readFileSync(store.modelPath("test-pack")), data.model);
		assert.equal(readFileSync(store.vadPath, "utf8"), VAD_TEXT);
		assert.ok(progress.some(event => event.received > 0), "progress was never reported");
		assert.ok(progress.every(event => event.total > 0), "progress never reported a total");
	});
});

test("an already installed package is not fetched again", async () => {
	await withStore(async ({ store, server }) => {
		await store.ensure("test-pack");
		const before = server.requests.length;
		await store.ensure("test-pack");
		assert.equal(server.requests.length, before);
	});
});

test("a corrupt payload is rejected with both digests and leaves nothing installed", async () => {
	await withStore(
		async ({ store, data }) => {
			await assert.rejects(store.ensure("test-pack"), error => {
				assert.match(error.message, /test-pack\.tzf did not match its pinned SHA-256/);
				assert.match(error.message, new RegExp(`expected 0{64}`));
				assert.match(error.message, new RegExp(digest(data.model)));
				assert.match(error.message, /Nothing was installed/);
				return true;
			});
			assert.equal(store.installed("test-pack"), false);
			assert.deepEqual(partials(store.modelsDirectory), []);
		},
		{ modelSha256: "0".repeat(64) },
	);
});

test("a corrupt voice-activity model is rejected before the model is fetched", async () => {
	await withStore(
		async ({ store, server }) => {
			await assert.rejects(store.ensure("test-pack"), /silero_vad\.onnx did not match/);
			assert.equal(store.installed("test-pack"), false);
			assert.equal(server.requests.filter(url => url.includes("test-pack")).length, 0);
		},
		{ vadSha256: "1".repeat(64) },
	);
});

test("a refused request reports the status instead of installing a file", async () => {
	await withStore(async ({ store, data }) => {
		delete data.files["/test-pack.tzf.gz"];
		await assert.rejects(store.ensure("test-pack"), /refused with HTTP 404/);
		assert.equal(store.installed("test-pack"), false);
	});
});

test("an unknown package name never reaches the network", async () => {
	await withStore(async ({ store, server }) => {
		await assert.rejects(store.ensure("absent-pack"), /no tinyasr model named absent-pack/);
		assert.deepEqual(server.requests, []);
	});
});

test("two starts for one package share a single transfer", async () => {
	await withStore(async ({ store, server }) => {
		await Promise.all([store.ensure("test-pack"), store.ensure("test-pack")]);
		assert.equal(store.installed("test-pack"), true);
		assert.equal(server.requests.filter(url => url.includes("test-pack")).length, 1);
	});
});

test("an aborted transfer rejects, cleans up, and a retry succeeds", async () => {
	await withStore(async ({ store }) => {
		const abort = new AbortController();
		const started = Promise.withResolvers();
		const run = store.ensure("test-pack", {
			signal: abort.signal,
			onProgress: () => started.resolve(),
		});
		await started.promise;
		abort.abort(new Error("the learner cancelled"));
		await assert.rejects(run, /the learner cancelled/);
		await settle(store.modelsDirectory);
		assert.equal(store.installed("test-pack"), false);
		await store.ensure("test-pack");
		assert.equal(store.installed("test-pack"), true);
	});
}, { sliceDelay: 120 });

test("cancelling stops the transfer in flight for that package", async () => {
	await withStore(async ({ store }) => {
		const run = store.ensure("test-pack", { onProgress: () => store.cancel("test-pack") });
		await assert.rejects(run, /test-pack model download was cancelled/);
		assert.equal(store.installed("test-pack"), false);
	});
});

test("a waiter whose own signal aborts stops waiting without killing the transfer", async () => {
	await withStore(async ({ store }) => {
		const abort = new AbortController();
		const first = store.ensure("test-pack");
		const second = store.ensure("test-pack", { signal: abort.signal });
		abort.abort(new Error("this start was abandoned"));
		await assert.rejects(second, /this start was abandoned/);
		await first;
		assert.equal(store.installed("test-pack"), true);
	});
});

test("a crash leftover is swept before the next start", async () => {
	await withStore(async ({ store }) => {
		mkdirSync(store.modelsDirectory, { recursive: true });
		writeFileSync(join(store.modelsDirectory, "en-es-it-pt.tzf.part"), "torn");
		sweepPartials(store.modelsDirectory.replace(/\/models$/, ""));
		assert.deepEqual(readdirSync(store.modelsDirectory), []);
	});
});
