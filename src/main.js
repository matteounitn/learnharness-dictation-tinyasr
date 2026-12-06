/**
 * The frontend half: registers the local engine and drives one dictation.
 *
 * The renderer never talks to the worker. Frames are base64-encoded into plugin
 * calls and the backend relays them over loopback HTTP, so the worker's bearer
 * token and port never enter this context and page script can neither read the
 * secret nor address the engine directly.
 *
 * This engine never ends a session on its own: `open` runs when the learner
 * starts, `finish`/`cancel` when they stop. The host's `onClose` is for a
 * transport that closes by itself after the last commit — there is no such
 * trigger here — so it is never called: the host already tears the run down
 * after `finish()`, and raising `onClose` from there would re-enter that
 * teardown and cancel the session a second time. A worker that dies mid-run is
 * reported through `onError`, because it lost audio.
 */

import { SUPPORTED_LANGUAGES, modelFor } from "./languages.cjs";
import { settingsRows } from "./settings.cjs";

const ENGINE_ID = "tinyasr";
const ENGINE_LABEL = "Local (tinyasr)";

const MIB = 1024 * 1024;

const message = error => (error instanceof Error ? error.message : String(error));

/** Base64 for one linear16 frame, in slices small enough for one call. */
function encodeFrame(frame) {
	const bytes = new Uint8Array(frame);
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) {
		binary += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000));
	}
	return btoa(binary);
}

/** The capture worklet reuses its buffer, so a queued frame is copied out. */
const copyFrame = frame => new Uint8Array(frame).slice().buffer;

function appendFrame(left, right) {
	const joined = new Uint8Array(left.byteLength + right.byteLength);
	joined.set(new Uint8Array(left));
	joined.set(new Uint8Array(right), left.byteLength);
	return joined.buffer;
}

/**
 * The dialog `ready` shows while the model downloads.
 *
 * `ready` runs before the microphone opens, so this is the only feedback
 * between choosing the engine and being able to speak. Closing or cancelling it
 * cancels the transfer, and the host then refuses the start with the reason
 * `ready` returns rather than opening a microphone against an engine that has
 * no model.
 */
function downloadDialog(ctx, model) {
	const abort = new AbortController();
	/** Stops the transfer itself: closing the dialog alone would only hide it. */
	const cancel = () => {
		if (abort.signal.aborted) return;
		abort.abort();
		void ctx.call("cancel-download", { language: model.languages[0] }).catch(() => {});
	};
	let bar = null;
	const handle = ctx.ui.openDialog(
		{
			title: "Downloading the dictation model",
			onClose: cancel,
			content(container, signal) {
				const text = document.createElement("p");
				text.textContent =
					`tinyasr needs a ${Math.round(model.downloadBytes / MIB)} MiB model for this language. ` +
					"It is downloaded once from the tinyasr project; later dictations start immediately. " +
					"tinyasr is GPL-3.0-or-later.";
				bar = document.createElement("progress");
				bar.max = 100;
				bar.value = 0;
				const button = document.createElement("button");
				button.type = "button";
				button.textContent = "Cancel download";
				button.addEventListener("click", cancel, { signal });
				container.append(text, bar, button);
			},
		},
		{ signal: abort.signal },
	);
	const unsubscribe = ctx.onNotification(event => {
		const data = event.data;
		if (event.topic !== "download-progress" || !data || data.model !== model.name || !bar) return;
		bar.value = data.percent;
	});
	return {
		signal: abort.signal,
		/** Hides the dialog. Teardown only: the transfer keeps its own state. */
		close() {
			unsubscribe();
			handle.dispose();
		},
		/** Stops the transfer. Safe to call twice, and on an already finished one. */
		cancel,
	};
}

function registerEngine(ctx, onState) {
	// The extension point is newer than the manifest's apiVersion, so an older
	// host reaches this line without it: say which LearnHarness build is needed
	// rather than failing with "ctx.registerDictationEngine is not a function",
	// which explains nothing to whoever installed this.
	if (typeof ctx.registerDictationEngine !== "function") {
		throw new Error(
			"Local dictation (tinyasr) needs a LearnHarness build with the plugin dictation engine extension point. " +
				"The current build does not have it; use the fork that adds it: " +
				"https://github.com/matteounitn/learnharness (branch feat/dictation-local-engine).",
		);
	}
	ctx.registerDictationEngine({
		id: ENGINE_ID,
		label: ENGINE_LABEL,
		languages: SUPPORTED_LANGUAGES,
		async ready(language, { signal }) {
			const model = modelFor(language);
			if (!model) {
				return { ready: false, detail: `${ENGINE_LABEL} cannot transcribe ${language}. Keep the cloud engine for it.` };
			}
			if ((await ctx.call("state")).installed.includes(model.name)) return { ready: true };
			const dialog = downloadDialog(ctx, model);
			// The host aborts this signal when the learner cancels the start, so the
			// transfer has to stop too instead of running on with nobody waiting.
			const stop = () => dialog.cancel();
			if (signal.aborted) stop();
			else signal.addEventListener("abort", stop, { once: true });
			try {
				await ctx.call("prepare", { language });
				return { ready: true };
			} catch (cause) {
				if (dialog.signal.aborted) return { ready: false, detail: "The dictation model download was cancelled." };
				return { ready: false, detail: `${message(cause)}. Check the connection and try again.` };
			} finally {
				signal.removeEventListener("abort", stop);
				dialog.close();
			}
		},
		async open({ language, onTranscript, onError, signal }) {
			const { session } = await ctx.call("open", { language });
			// The worker is born in this call, so this is the first moment the engine
			// can report the threads it actually got. The row is cosmetic: a failed
			// read must not cost the dictation that just opened.
			onState(await ctx.call("state").catch(() => null));
			/** Set once the run ends: no frame is accepted and no word is emitted after it. */
			let sealed = false;
			/** The single terminal call, shared so two stop paths cannot both reach the worker. */
			let ending = null;
			let queued = null;
			let pumping = null;

			const pump = async () => {
				while (queued) {
					const audio = queued;
					queued = null;
					const { text } = await ctx.call("push", { session, frame: encodeFrame(audio) });
					if (text && !sealed) onTranscript(text);
				}
			};
			const schedule = () => {
				pumping ??= pump().finally(() => {
					pumping = null;
				});
				return pumping;
			};
			const stop = operation => {
				if (ending) return ending;
				sealed = true;
				ending = ctx.call(operation, { session }).then(
					result => {
						// The tail is committed by the backend while closing, so it
						// is delivered here rather than dropped with the session.
						if (operation === "finish" && result.text) onTranscript(result.text);
					},
					cause => {
						if (operation === "finish") onError(cause instanceof Error ? cause : new Error(message(cause)));
					},
				);
				return ending;
			};

			signal.addEventListener("abort", () => void stop("cancel"), { once: true });

			return {
				push(frame) {
					if (sealed) return;
					// A frame arriving while a call is in flight is folded into the
					// next one instead of queueing a call per frame, so the engine
					// sees the backlog in a single pass and latency grows in steps.
					queued = queued ? appendFrame(queued, frame) : copyFrame(frame);
					void schedule().catch(failure => {
						if (sealed) return;
						onError(failure instanceof Error ? failure : new Error(message(failure)));
						// The worker lost frames, so the run is over; the backend has to
						// drop its session too or the dead one stays in its map.
						void stop("cancel");
					});
				},
				async finish() {
					// Frames still queued when the learner stopped are part of the
					// recording: the tail must cover the whole run, not what happened
					// to already be in flight.
					while (pumping) await pumping;
					await stop("finish");
				},
				cancel() {
					void stop("cancel");
				},
			};
		},
	});
}

/**
 * Publishes the settings rows the host renders.
 *
 * The host presents but never stores plugin settings, so every change is saved
 * by the backend first and the rows are republished from the accepted record.
 */
function settingsPublisher(ctx) {
	let schema = null;
	// What the engine actually got, so a row can say when the machine cannot run
	// the threaded build; nulls until the backend has reported a warm worker.
	let engineState = { pooled: null };
	const publish = settings => {
		const next = { rows: settingsRows(settings, save, engineState) };
		if (schema) schema.update(next);
		else schema = ctx.registerSettings(next);
	};
	const refresh = state => {
		// A caller that could not read the state passes null: the rows keep the
		// settings they were last given rather than reverting to a blank engine.
		if (!state) return;
		engineState = { pooled: state.pooled ?? null };
		publish(state.settings);
	};
	const save = async patch => refresh(await ctx.call("save-settings", { settings: patch }));
	return { refresh, dispose: () => schema?.dispose() };
}

export async function activate(ctx) {
	const settings = settingsPublisher(ctx);
	settings.refresh(await ctx.call("state"));
	registerEngine(ctx, settings.refresh);
	ctx.cleanup(() => settings.dispose());
}
