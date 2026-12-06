"use strict";

/**
 * The frontend half, driven through a fake plugin context and a minimal DOM.
 *
 * This is where the contract with the host actually lives: which callbacks the
 * engine raises, what `ready` does before a microphone opens, and that the host
 * is never asked to tear down a run that the engine already ended.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const MAIN = pathToFileURL(join(__dirname, "..", "src", "main.js")).href;

/** Only the nodes `main.js` touches, so no DOM library is needed. */
function fakeElement(tag) {
	return {
		tag,
		textContent: "",
		type: "",
		max: 0,
		value: 0,
		children: [],
		listeners: new Map(),
		addEventListener(name, listener) {
			this.listeners.set(name, listener);
		},
		append(...nodes) {
			this.children.push(...nodes);
		},
	};
}

globalThis.document = { createElement: fakeElement };

function fakeContext({ installed = [], settings = {}, call } = {}) {
	const engine = { current: null };
	const rows = [];
	const cleanups = [];
	const notifications = new Set();
	const calls = [];
	const ctx = {
		manifest: { id: "dictation-tinyasr" },
		signal: new AbortController().signal,
		cleanup: fn => cleanups.push(fn),
		registerDictationEngine: registered => {
			engine.current = registered;
			return () => {};
		},
		registerSettings: schema => {
			rows.push(schema);
			return { update: next => rows.push(next), dispose: () => {} };
		},
		onNotification: listener => {
			notifications.add(listener);
			return () => notifications.delete(listener);
		},
		ui: {
			openDialog: (props, options) => {
				props.content(fakeElement("dialog"), options.signal);
				engine.dialogClosed = false;
				return {
					update: () => {},
					dispose: () => {
						engine.dialogClosed = true;
					},
				};
			},
		},
		async call(operation, input) {
			calls.push([operation, input]);
			if (call) return call(operation, input);
			if (operation === "state") return { installed, settings };
			return null;
		},
	};
	return { ctx, engine, rows, cleanups, notifications, calls };
}

async function activate(options) {
	const harness = fakeContext(options);
	const frontend = await import(MAIN);
	await frontend.activate(harness.ctx);
	// Activation itself reads `state`; each test starts from a clean call log.
	harness.calls.length = 0;
	return harness;
}

test("activation registers the engine and publishes its settings rows", async () => {
	const { engine, rows } = await activate();
	assert.equal(engine.current.id, "tinyasr");
	assert.equal(engine.current.label, "Local (tinyasr)");
	assert.equal(engine.current.languages.length, 52);
	assert.ok(engine.current.languages.includes("it"));
	assert.ok(!engine.current.languages.includes("multi"), "multilingual mode is not a single-language model");
	assert.equal(typeof engine.current.ready, "function");
	assert.equal(typeof engine.current.open, "function");
	assert.equal(rows.length, 1);
	assert.deepEqual(
		rows[0].rows.map(row => row.key),
		["decoding", "threads", "lowCpu", "idleMinutes"],
	);
});

test("activation on a host without the extension point names the build that has it", async () => {
	const harness = fakeContext({});
	delete harness.ctx.registerDictationEngine;
	const frontend = await import(MAIN);
	await assert.rejects(frontend.activate(harness.ctx), error => {
		assert.match(error.message, /needs a LearnHarness build with the plugin dictation engine extension point/);
		assert.match(error.message, /feat\/dictation-local-engine/);
		return true;
	});
});

test("a language with no model is refused with a message naming the engine", async () => {
	const { engine, calls } = await activate({ installed: [] });
	const status = await engine.current.ready("ja", { signal: new AbortController().signal });
	assert.equal(status.ready, false);
	assert.match(status.detail, /Local \(tinyasr\) cannot transcribe ja/);
	assert.equal(calls.length, 0, "an unsupported language must not start a download");
});

test("an installed model is ready without touching the network", async () => {
	const { engine, calls } = await activate({ installed: ["en-es-it-pt"] });
	const status = await engine.current.ready("it", { signal: new AbortController().signal });
	assert.deepEqual(status, { ready: true });
	assert.deepEqual(
		calls.map(([operation]) => operation),
		["state"],
	);
});

test("a missing model downloads during ready and then reports ready", async () => {
	const { engine, calls, notifications } = await activate({
		installed: [],
		call: operation => (operation === "prepare" ? { installed: ["en-es-it-pt"] } : { installed: [], settings: {} }),
	});
	const controller = new AbortController();
	const status = await engine.current.ready("it", { signal: controller.signal });
	assert.deepEqual(status, { ready: true });
	assert.ok(
		calls.some(([operation]) => operation === "prepare"),
		"the model must be downloaded before the microphone opens",
	);
	// The dialog's progress listener is dropped once ready returns.
	assert.equal(notifications.size, 0);
});

test("a failed download is reported as a reason, not as a throw", async () => {
	const { engine } = await activate({
		installed: [],
		call: operation => {
			if (operation === "prepare") throw new Error("the model download was refused with HTTP 503");
			return { installed: [], settings: {} };
		},
	});
	const status = await engine.current.ready("it", { signal: new AbortController().signal });
	assert.equal(status.ready, false);
	assert.match(status.detail, /HTTP 503/);
	assert.match(status.detail, /try again/);
});

test("cancelling the start cancels the transfer instead of leaving it running", async () => {
	const seen = [];
	const { engine } = await activate({
		installed: [],
		call: (operation, input) => {
			seen.push(operation);
			if (operation === "cancel-download") return null;
			if (operation === "prepare") return new Promise(() => {});
			return { installed: [], settings: {} };
		},
	});
	const controller = new AbortController();
	const pending = engine.current.ready("it", { signal: controller.signal });
	controller.abort();
	await Promise.resolve();
	assert.ok(seen.includes("cancel-download"), "aborting the start must stop the transfer");
	void pending;
});

test("a whole dictation reaches onTranscript and never calls onClose", async () => {
	const { engine } = await activate({
		installed: ["en-es-it-pt"],
		call: (operation, input) => {
			if (operation === "open") return { session: "s1", chunkMs: 320 };
			if (operation === "push") return { text: input.frame === "" ? "" : "ciao " };
			if (operation === "finish") return { text: "mondo" };
			return { installed: [], settings: {} };
		},
	});
	const heard = [];
	const errors = [];
	let closed = 0;
	const session = await engine.current.open({
		language: "it",
		onTranscript: text => heard.push(text),
		onError: error => errors.push(error),
		onClose: () => {
			closed += 1;
		},
		signal: new AbortController().signal,
	});
	session.push(new Int16Array(2048).buffer);
	session.push(new Int16Array(2048).buffer);
	await session.finish();
	assert.deepEqual(heard.join(""), "ciao ciao mondo");
	assert.deepEqual(errors, []);
	assert.equal(closed, 0, "the engine must not re-enter the host's teardown after finish()");
});

test("a frame arriving after finish is dropped rather than pushed", async () => {
	const pushed = [];
	const { engine } = await activate({
		installed: ["en-es-it-pt"],
		call: operation => {
			if (operation === "open") return { session: "s1" };
			if (operation === "push") pushed.push(1);
			if (operation === "finish") return { text: "" };
			return { installed: [], settings: {} };
		},
	});
	const session = await engine.current.open({
		language: "it",
		onTranscript: () => {},
		onError: () => {},
		onClose: () => {},
		signal: new AbortController().signal,
	});
	await session.finish();
	const before = pushed.length;
	session.push(new Int16Array(2048).buffer);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(pushed.length, before, "a late frame must not reopen the session");
});

test("cancelling the run tells the backend once and reports no transcript", async () => {
	const calls = [];
	const { engine } = await activate({
		installed: ["en-es-it-pt"],
		call: (operation, input) => {
			calls.push(operation);
			if (operation === "open") return { session: "s1" };
			return { installed: [], settings: {} };
		},
	});
	const heard = [];
	const controller = new AbortController();
	const session = await engine.current.open({
		language: "it",
		onTranscript: text => heard.push(text),
		onError: () => {},
		onClose: () => {},
		signal: controller.signal,
	});
	controller.abort();
	await new Promise(resolve => setImmediate(resolve));
	session.cancel();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(heard, []);
	assert.equal(calls.filter(name => name === "cancel").length, 1, "teardown must reach the backend exactly once");
});

test("a failing push reports the error and ends the run", async () => {
	const calls = [];
	const { engine } = await activate({
		installed: ["en-es-it-pt"],
		call: (operation, input) => {
			calls.push([operation, input]);
			if (operation === "open") return { session: "s1" };
			if (operation === "push") throw new Error("the dictation engine answered 500");
			return { installed: [], settings: {} };
		},
	});
	const errors = [];
	const session = await engine.current.open({
		language: "it",
		onTranscript: () => {},
		onError: error => errors.push(error),
		onClose: () => {},
		signal: new AbortController().signal,
	});
	session.push(new Int16Array(2048).buffer);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(errors.length, 1);
	assert.match(errors[0].message, /500/);
	assert.ok(
		calls.some(([operation]) => operation === "cancel"),
		"a dead session must be dropped by the backend, not left in its map",
	);
});

test("the thread row says so when the machine runs the fallback engine", async () => {
	// The backend reports which build it managed to run; the row is the only
	// place a user could notice that the setting bought nothing.
	const settings = { decoding: "balanced", threads: 0, lowCpu: false, idleMinutes: 5 };
	const harness = await activate({
		settings,
		call: async () => ({ settings, threads: 1, pooled: false, installed: [] }),
	});
	const threads = harness.rows.at(-1).rows.find(row => row.key === "threads");
	assert.match(threads.description, /cannot run the threaded engine, whatever is chosen here/);
});

test("opening a dictation republishes the row with the engine the worker got", async () => {
	// The worker is born inside `open`, not while the model is downloaded, so
	// that call is the first moment a fallback is observable. Without this the
	// row would stay silent until the user happened to change a setting.
	let pooled = true;
	const settings = { decoding: "balanced", threads: 0, lowCpu: false, idleMinutes: 5 };
	const harness = await activate({
		settings,
		call: async operation => ({
			settings,
			threads: pooled ? 4 : 1,
			pooled,
			installed: ["en-es-it-pt"],
			session: "s1",
		}),
	});
	const rowBefore = harness.rows.at(-1).rows.find(row => row.key === "threads");
	assert.doesNotMatch(rowBefore.description, /cannot run the threaded engine/);
	assert.equal(harness.calls.filter(([name]) => name === "open").length, 0, "nothing is open yet");
	const run = await harness.engine.current.open({
		language: "it",
		onTranscript: () => {},
		onError: () => {},
		signal: new AbortController().signal,
	});
	// The engine fell back to the single-threaded build, and the next open says so.
	pooled = false;
	await run.finish();
	await harness.engine.current.open({
		language: "it",
		onTranscript: () => {},
		onError: () => {},
		signal: new AbortController().signal,
	});
	const rowAfter = harness.rows.at(-1).rows.find(row => row.key === "threads");
	assert.match(rowAfter.description, /cannot run the threaded engine/);
});
