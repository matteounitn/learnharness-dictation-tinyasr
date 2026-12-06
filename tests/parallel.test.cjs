"use strict";

/**
 * The helper pool on its own, without a model.
 *
 * The protocol is a blocking wait on a shared counter. The case that matters is
 * a helper that stops reporting: the wait loop blocks the event loop, so the
 * helper's `exit` event cannot be delivered while it runs and no listener can
 * rescue the wait. Without a deadline that is a hang, and a hang in a dictation
 * is a microphone that never stops.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { MAX_THREADS, STEP_TIMEOUT_MS, threadCount, startPool } = require("../src/parallel.cjs");

const ROOT = resolve(__dirname, "..");
const MT_WASM = join(ROOT, "assets", "tinyasr-mt.wasm");
const guarded = existsSync(MT_WASM) ? {} : { skip: "assets/tinyasr-mt.wasm is missing" };

test("the machine's core count is clamped to the engine's ceiling", () => {
	assert.equal(threadCount(1), 1);
	assert.equal(threadCount(4), 4);
	assert.equal(threadCount(64), MAX_THREADS, "the measured curve flattens at four, so more is wasted");
	assert.ok(threadCount(0) >= 1 && threadCount(0) <= MAX_THREADS);
	assert.ok(threadCount(undefined) >= 1 && threadCount(undefined) <= MAX_THREADS);
});

test("the step timeout is long enough to be a fault, not a slow machine", () => {
	// A step takes microseconds; anything near a second is already a fault.
	assert.ok(STEP_TIMEOUT_MS >= 1_000 && STEP_TIMEOUT_MS <= 60_000);
});

test("a step whose helpers never report raises instead of hanging", { ...guarded, timeout: 90_000 }, async () => {
	const module = await WebAssembly.compile(readFileSync(MT_WASM));
	const memory = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
	// The main thread's own share is a no-op, so the only thing that can end the
	// wait is the deadline. The helpers get the real module and land on a task
	// they cannot run, which is how a helper that stops reporting looks.
	let cursor = 1024;
	const api = {
		tinyasr_alloc: bytes => {
			const at = cursor;
			cursor += Math.max(16, bytes);
			return at;
		},
		__tls_size: { value: 16 },
		tinyasr_web_task: () => {},
	};
	const pool = await startPool({ module, memory, api, control: new SharedArrayBuffer(64), threads: 2 });
	try {
		// A task index outside the module's table traps inside the helper, which is
		// what a helper that stops reporting looks like: the done counter stays
		// short and no event can be delivered while the loop blocks. The count has
		// to be large enough that the helper is still taking indices, otherwise it
		// sees the step end, reports done and the wait is over before it traps.
		const started = Date.now();
		assert.throws(() => pool.parallelFor(200_000, 1_000_000, 0), /a recognition thread stopped/);
		const waited = Date.now() - started;
		assert.ok(waited >= STEP_TIMEOUT_MS - 1_000, `the deadline must be what ended the wait, waited ${waited} ms`);
	} finally {
		await pool.close();
	}
});
