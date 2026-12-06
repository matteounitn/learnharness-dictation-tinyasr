"use strict";

/**
 * One helper thread of the multi-threaded tinyasr build.
 *
 * It instantiates the same module on the shared memory with its own stack and
 * thread-local storage, then runs its share of every parallel step the library
 * publishes: take indices from the shared counter until none are left, then
 * report that this step is done.
 *
 * A worker entry point must be a module of its own. The protocol mirrors the
 * upstream page's helper (`web/index.html`), which is what the engine's Rust
 * side expects.
 */

const { parentPort } = require("node:worker_threads");

parentPort.once("message", ({ module, memory, control, top, tls, spin }) => {
	const ctl = new Int32Array(control);
	// A helper never starts a step of its own: the library's nested-parallel
	// guard is an error, and the upstream page passes the same one.
	const api = new WebAssembly.Instance(module, {
		env: {
			memory,
			now: () => performance.now() / 1000,
			parallel_for: () => {
				throw new Error("nested parallel step");
			},
		},
	}).exports;

	// Stack and thread-local block are per instance, so each helper points its
	// own at the space the pool carved out for it. The order is the upstream
	// page's (`stack_pointer`, then `__wasm_init_tls`): thread-local init runs
	// compiled code, and that code has to already be on this thread's stack.
	api.__stack_pointer.value = top;
	api.__wasm_init_tls(tls);

	let seen = 0;
	parentPort.postMessage({ ready: true });

	for (;;) {
		// Sleep once the step is unlikely to arrive at once; the pool nudges the
		// whole pool awake on every step, so a sleeping helper costs nothing.
		for (let spins = 0; Atomics.load(ctl, 0) === seen; spins += 1) {
			if (spins > spin) Atomics.wait(ctl, 0, seen);
		}
		seen = Atomics.load(ctl, 0);
		const count = ctl[1];
		const task = ctl[4];
		const context = ctl[5];
		for (;;) {
			const index = Atomics.add(ctl, 2, 1);
			if (index >= count) break;
			api.tinyasr_web_task(task, context, index);
		}
		Atomics.add(ctl, 3, 1);
		Atomics.notify(ctl, 3);
	}
});
