"use strict";

/**
 * The settings record and the rows the host renders for it.
 *
 * Pure on purpose: the backend persists the record and the frontend publishes
 * the rows, so this module stays free of Node built-ins and can be bundled into
 * the renderer unchanged. The host presents settings rows but never stores
 * them, so the values live in a file the plugin owns in its data directory.
 */

/**
 * `decoding` is the beam width of the recogniser's full-context passes: the
 * model's default, or greedy, which is the fastest and least accurate.
 * `threads` is how many threads recognition may use; zero means "as many as the
 * machine allows", which the engine caps at four, where the measured curve
 * flattens. `lowCpu` throttles intermediate passes. `idleMinutes` is how long a
 * loaded model stays resident after the last dictation; zero keeps it for the
 * life of the process.
 */
const DEFAULT_SETTINGS = Object.freeze({ decoding: "balanced", threads: 0, lowCpu: false, idleMinutes: 5 });

const DECODING = Object.freeze({
	balanced: { label: "Balanced", beam: 0 },
	greedy: { label: "Fastest (greedy)", beam: 1 },
});

/** What the thread row offers: the engine caps anything else at four. */
const THREAD_CHOICES = Object.freeze([
	{ value: 0, label: "Automatic" },
	{ value: 1, label: "One (lowest power)" },
	{ value: 2, label: "Two" },
	{ value: 3, label: "Three" },
	{ value: 4, label: "Four" },
]);

const IDLE_LIMIT_MINUTES = 120;

/** Highest value the thread row can store. */
const MAX_THREAD_CHOICE = THREAD_CHOICES[THREAD_CHOICES.length - 1].value;

/** Coerces whatever is on disk into a usable, bounded record. */
function sanitizeSettings(input) {
	const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
	const idle = Number(source.idleMinutes);
	const threads = Number(source.threads);
	const decoding =
		typeof source.decoding === "string" && Object.hasOwn(DECODING, source.decoding)
			? source.decoding
			: DEFAULT_SETTINGS.decoding;
	return {
		decoding,
		threads: Number.isFinite(threads)
			? Math.min(MAX_THREAD_CHOICE, Math.max(0, Math.round(threads)))
			: DEFAULT_SETTINGS.threads,
		lowCpu: typeof source.lowCpu === "boolean" ? source.lowCpu : DEFAULT_SETTINGS.lowCpu,
		idleMinutes: Number.isFinite(idle)
			? Math.min(IDLE_LIMIT_MINUTES, Math.max(0, Math.round(idle)))
			: DEFAULT_SETTINGS.idleMinutes,
	};
}

/** Applies a partial update on top of a known-good record. */
function mergeSettings(current, patch) {
	const update = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
	return sanitizeSettings({ ...current, ...update });
}

/** The engine arguments these settings select. */
const decoderOptions = settings => ({
	beam: DECODING[settings.decoding].beam,
	lowCpu: settings.lowCpu,
	threads: settings.threads,
});

/**
 * The sentence a row adds when the engine could not run threaded at all.
 *
 * `pooled` is the engine's own report of which build it managed to run, so only
 * it can be believed: a machine asked for "automatic" runs one thread on the
 * fallback too, and nothing else would look wrong. A deliberate one-thread
 * choice is the same engine and not a fault, so it gets no note.
 */
function fallbackNote(pooled, requested) {
	if (pooled !== false || requested === 1) return "";
	return " This machine cannot run the threaded engine, whatever is chosen here.";
}

/**
 * Settings rows in host form.
 *
 * `onChange` resolves once the backend has persisted the value, so the host
 * never renders a choice that was not saved. `pooled` is what the running
 * engine actually got, which is not always what the settings ask for: a machine
 * without atomics support falls back to the single-threaded build, and the row
 * is the only place a user could notice.
 */
function settingsRows(settings, apply, { pooled = null } = {}) {
	const row = (key, label, type, value, extras = {}) => ({
		key,
		label,
		type,
		value,
		...extras,
		onChange: next => apply({ [key]: next }),
	});
	return [
		row("decoding", "Recognition speed", "dropdown", settings.decoding, {
			description: "Greedy decoding is the fastest pass over each sentence and the least accurate.",
			options: Object.entries(DECODING).map(([value, { label }]) => ({ value, label })),
		}),
		row("threads", "Recognition threads", "dropdown", String(settings.threads), {
			description:
				"Recognition is most of the work, and it spreads well: four threads finish a 4.8 s clip in about 3 s where one takes about 4. Past four the helpers wait on each other, so the engine stops there. The time is paid for in more CPU overall, so one thread is the quieter choice on battery." +
				fallbackNote(pooled, settings.threads),
			options: THREAD_CHOICES.map(choice => ({ value: String(choice.value), label: choice.label })),
		}),
		row("lowCpu", "Low CPU mode", "toggle", settings.lowCpu, {
			description:
				"Decodes less often while you speak, leaving the cores to the rest of the app. It does not force a single thread.",
		}),
		row("idleMinutes", "Keep the model loaded (minutes)", "slider", settings.idleMinutes, {
			description:
				"A loaded model holds its memory until its process closes. Zero keeps it loaded for the session.",
			min: 0,
			max: IDLE_LIMIT_MINUTES,
			step: 1,
		}),
	];
}

module.exports = {
	DEFAULT_SETTINGS,
	MAX_THREAD_CHOICE,
	sanitizeSettings,
	mergeSettings,
	decoderOptions,
	settingsRows,
};
