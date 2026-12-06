"use strict";

/**
 * The helper pool for the multi-threaded tinyasr build.
 *
 * `tinyasr-mt.wasm` is compiled with atomics: it imports a shared
 * `env.memory` and an `env.parallel_for(n, task, ctx)`, and exposes
 * `tinyasr_web_task(task, ctx, i)` so a host thread can run one share of a
 * step. The library starts no thread of its own (see `tinyasr_set_parallel_for`
 * in `include/tinyasr.h`): providing the pool is the host's job.
 *
 * The protocol is the upstream page's (`web/index.html`), because that is the
 * contract the engine's Rust side was written against: a step is published in
 * a shared control block, every helper takes indices from a shared counter
 * until none are left, then reports that it finished this step. The calling
 * thread does the same work, so a pool of N helpers uses N + 1 threads.
 *
 * This runs under Node's `worker_threads` inside the engine's own child
 * process, not in a page: `SharedArrayBuffer` is available without the
 * cross-origin isolation headers a browser would need.
 */

const { availableParallelism } = require("node:os");
const { join } = require("node:path");
const { Worker } = require("node:worker_threads");

/** Ceiling on threads, whatever the machine reports. See `threadCount`. */
const MAX_THREADS = 4;

/** Stack per helper: the library's tasks are shallow, so 1 MiB is generous. */
const STACK_BYTES = 1 << 20;

/** Checks before a helper sleeps; a step usually arrives within microseconds. */
const SPIN = 2000;

/**
 * How long the calling thread waits for the helpers to report a step.
 *
 * The wait below blocks the event loop, so a helper's `exit` event cannot be
 * delivered while it runs: `lost` stays at its last value and waiting on it
 * would wait forever. Wall clock is the only check that still works, and a step
 * normally takes microseconds, so this is orders of magnitude of headroom.
 */
const STEP_TIMEOUT_MS = 10_000;

/** Control block layout, matching the upstream page. */
const STEP = 0;
const COUNT = 1;
const NEXT = 2;
const DONE = 3;
const TASK = 4;
const CONTEXT = 5;

/** The helper entry point, next to this module once the build has run. */
const HELPER = join(__dirname, "parallel-helper.cjs");

/**
 * How many threads to use for recognition.
 *
 * The measured curve on a Ryzen 7 5800H flattens at four threads (22% saved at
 * two, 27% at three, 29% at four, no further gain at six or eight): past that
 * the helpers wait on each other more than they compute, and the extra cores
 * cost clock speed. The cap keeps a big machine from paying that.
 *
 * @param {number | undefined} requested threads asked for by the settings,
 *   where zero or a missing value means "as many as the machine allows"
 * @returns {number} total threads, at least 1
 */
function threadCount(requested) {
	if (Number.isInteger(requested) && requested >= 1) return Math.min(requested, MAX_THREADS);
	let cores = 1;
	try {
		cores = availableParallelism();
	} catch {
		cores = 1;
	}
	return Math.max(1, Math.min(cores, MAX_THREADS));
}

/**
 * The error a broken pool raises.
 *
 * It is fatal for the whole instance, not for one request: a helper that died
 * mid-step leaves the Wasm frames that were running on it unfinished, so the
 * instance can no longer be trusted. The worker exits on this and the host
 * spawns a fresh one.
 */
function poolLost() {
	const error = new Error("a recognition thread stopped");
	error.fatal = true;
	return error;
}

/**
 * Starts helpers on a shared module and returns the pool.
 *
 * @param {object} options
 * @param {WebAssembly.Module} options.module the compiled `-mt` build
 * @param {WebAssembly.Memory} options.memory the shared memory it imports
 * @param {object} options.api the instance's exports, read before the helpers start
 * @param {SharedArrayBuffer} options.control the control block
 * @param {number} options.threads total threads, helpers being `threads - 1`
 * @returns {Promise<{ helpers: Worker[], parallelFor: (n: number, task: number, ctx: number) => void, steps: () => number, close: () => Promise<void> }>}
 */
async function startPool({ module, memory, api, control, threads }) {
	const ctl = new Int32Array(control);
	const wanted = Math.max(0, threads - 1);
	const helpers = [];
	// A helper that dies mid-step would leave the wait below short a report. Its
	// `exit` event cannot be delivered while that loop blocks the event loop, so
	// this counter only ever fires for a death before the loop started; the loop
	// itself relies on the deadline below.
	let lost = 0;
	// Steps the helpers actually ran: evidence that the library is using the
	// pool, rather than the engine looking threaded while decoding in one go.
	let steps = 0;

	try {
		await Promise.all(
			Array.from({ length: wanted }, () =>
				new Promise((resolve, reject) => {
					// Each helper needs its own stack and thread-local storage carved
					// out of the shared heap; the offsets are handed to it, not shared.
					const stack = api.tinyasr_alloc(STACK_BYTES);
					if (!stack) {
						reject(new Error("the recognition heap has no room for another thread's stack"));
						return;
					}
					const tls = api.tinyasr_alloc(api.__tls_size.value);
					if (!tls) {
						reject(new Error("the recognition heap has no room for another thread's locals"));
						return;
					}
					const worker = new Worker(HELPER);
					worker.once("error", reject);
					worker.once("exit", (code) => {
						lost += 1;
						reject(new Error(`a recognition thread exited with ${code}`));
					});
					worker.once("message", resolve);
					worker.postMessage({ module, memory, control, top: stack + STACK_BYTES, tls, spin: SPIN });
					helpers.push(worker);
				}),
			),
		);
	} catch (error) {
		// A pool that failed to start is not a pool, and the helpers already up
		// would otherwise keep spinning on a step nobody will publish.
		await Promise.all(helpers.map((worker) => worker.terminate()));
		helpers.length = 0;
		throw error;
	}

	/**
	 * Runs one step: the calling thread and every helper take indices from the
	 * shared counter until it passes `count`, then we wait for the helpers.
	 *
	 * @param {number} count number of tasks in the step
	 * @param {number} task index of the task function in the module's table
	 * @param {number} context the task's opaque context pointer
	 */
	function parallelFor(count, task, context) {
		if (lost > 0) throw poolLost();
		if (count < 1) return;
		if (count === 1) {
			// The library does not publish single-task steps, so this is a guard
			// rather than a path: running it here beats publishing a step whose
			// round trip costs more than the task.
			api.tinyasr_web_task(task, context, 0);
			return;
		}
		steps += 1;
		ctl[COUNT] = count;
		ctl[TASK] = task;
		ctl[CONTEXT] = context;
		Atomics.store(ctl, NEXT, 0);
		Atomics.store(ctl, DONE, 0);
		Atomics.add(ctl, STEP, 1);
		// `notify` wakes one waiter; with several helpers asleep, a lone wake-up
		// would leave the rest spinning until the step after this one.
		Atomics.notify(ctl, STEP, wanted);
		for (;;) {
			const index = Atomics.add(ctl, NEXT, 1);
			if (index >= count) break;
			api.tinyasr_web_task(task, context, index);
		}
		// Every helper reports once per step; `ctx` must stay alive until then.
		// `lost` cannot change while this loop blocks the event loop, so the
		// deadline is what tells a slow step from helpers that are gone.
		const deadline = Date.now() + STEP_TIMEOUT_MS;
		while (Atomics.load(ctl, DONE) < wanted) {
			if (lost > 0) throw poolLost();
			if (Date.now() > deadline) {
				lost += 1;
				throw poolLost();
			}
			Atomics.wait(ctl, DONE, Atomics.load(ctl, DONE), 1);
		}
	}

	return {
		helpers,
		parallelFor,
		/** How many steps ran across the whole pool so far. */
		steps: () => steps,
		close: async () => {
			await Promise.all(helpers.map((worker) => worker.terminate()));
			helpers.length = 0;
		},
	};
}

module.exports = { MAX_THREADS, STACK_BYTES, SPIN, STEP_TIMEOUT_MS, threadCount, startPool };
