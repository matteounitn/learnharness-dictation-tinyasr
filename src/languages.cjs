"use strict";

/**
 * The tinyasr catalogue: which model package serves which dictation language,
 * where it comes from, and the SHA-256 its payload must hash to.
 *
 * This one file is the shared source of truth. The backend requires it and the
 * frontend imports it, so the half that advertises a language and the half that
 * downloads for it cannot disagree.
 *
 * Upstream publishes one package per language family and a package decodes
 * every language in it. Each code is bound to exactly one package even where
 * several contain it (`en` ships in `en-es-it-pt`, `en-ru-uk` and `en-fa`), so
 * changing the dictation language never downloads a second 30 MB copy. Locale
 * variants ride their base language and are listed explicitly, because the host
 * compares the engine's `languages` with the exact code in the preference.
 *
 * Only codes the host can select appear here. Upstream also publishes `uz` and
 * `en-km`, and `az` inside `tr-az`, but no such code exists in the host's
 * dictation languages, so they are left out rather than advertised and refused.
 */

/**
 * The upstream revision every asset is pinned to.
 *
 * Models are fetched from a commit rather than from `main` because a checksum
 * only means something against a fixed subject: a package that changed under a
 * published hash would install a file this plugin then refuses to load.
 */
const TINYASR_COMMIT = "074a32767c4e9a1088355399156372b38ee09354";
const UPSTREAM_MODELS = `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_COMMIT}/models/`;

/**
 * Hashes cover the *decompressed* payload, not the `.gz` on the wire.
 *
 * The bytes written to disk are the bytes handed to the engine, so a match
 * proves the model is the one this plugin was tested against. How upstream
 * framed the archive is not part of the model and is not pinned.
 */
const MODEL_PACKAGES = Object.freeze([
	{
		name: "en-es-it-pt",
		languages: ["en", "en-US", "en-AU", "en-GB", "en-IN", "en-NZ", "es", "es-419", "it", "pt", "pt-BR", "pt-PT"],
		sha256: "93d31b5893148bc52012611ad0075fd84d1b51eee5b32bac8fca39fa1c8afdf3",
		downloadBytes: 32_201_841,
	},
	{
		name: "en-ru-uk",
		languages: ["ru", "uk"],
		sha256: "78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69",
		downloadBytes: 33_400_935,
	},
	{
		name: "fr-de",
		languages: ["fr", "fr-CA", "de", "de-CH"],
		sha256: "18d414e8063fc51930fde88790432d1072043f8a23962c494371471d3cdbb4dc",
		downloadBytes: 32_274_593,
	},
	{
		name: "ar",
		languages: ["ar", "ar-AE", "ar-SA", "ar-QA", "ar-KW", "ar-SY", "ar-LB", "ar-PS", "ar-JO", "ar-EG", "ar-SD", "ar-TD", "ar-MA", "ar-DZ", "ar-TN", "ar-IQ", "ar-IR"],
		sha256: "9d7104277ee5cb5e6e2b66ad135ea1eea841ea43b1eb4108227e1ad47bcfaf41",
		downloadBytes: 31_288_207,
	},
	{
		name: "zh",
		languages: ["zh", "zh-CN", "zh-Hans", "zh-TW", "zh-Hant"],
		sha256: "77e634e6b16298862169df056b9f279dc9d4fd13f982eccc4f690c86a35e1bdd",
		downloadBytes: 37_248_441,
	},
	{
		name: "en-fa",
		languages: ["fa"],
		sha256: "35464d05b0f542c898a1194fb7d5abcb99f2743760abcf4dc48934e08a0583c8",
		downloadBytes: 30_111_631,
	},
	{
		name: "id-ms",
		languages: ["id", "ms"],
		sha256: "6cf71c6dff66da4e56b82cba4aa1b2042674cd3da3ba599e84e9fdf9b3533b3b",
		downloadBytes: 31_307_751,
	},
	{
		name: "tr-az",
		languages: ["tr", "tr-TR"],
		sha256: "7026d94521e77c9a85daa14a24a5b255cb27fce9455de2bb4d1c92a3ff2cd3e6",
		downloadBytes: 31_313_514,
	},
	{
		name: "hi-mr-ur",
		languages: ["hi", "mr", "ur"],
		sha256: "8b936c34c4aa1857425c016e5e304db87419129d3509835fd539ade5ddd4a133",
		downloadBytes: 31_845_599,
	},
	{
		name: "pl-cs-sk",
		languages: ["pl", "cs", "cs-CZ", "sk"],
		sha256: "85fe86f3c4dd21c290d8e564def1b3c0b45c92590a39f17baf3205d16189ca84",
		downloadBytes: 31_813_790,
	},
]);

/** The voice-activity model every package needs, shared across languages. */
const VAD = Object.freeze({
	file: "silero_vad.onnx",
	sha256: "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
	downloadBytes: 1_936_861,
});

const PACKAGE_BY_LANGUAGE = new Map(
	MODEL_PACKAGES.flatMap(one => one.languages.map(code => [code, one])),
);

/** Every dictation code this engine can be selected for. */
const SUPPORTED_LANGUAGES = Object.freeze([...PACKAGE_BY_LANGUAGE.keys()]);

/** The package that transcribes a language, or null when none does. */
function modelFor(language) {
	const code = typeof language === "string" ? language.trim() : "";
	return PACKAGE_BY_LANGUAGE.get(code) ?? null;
}

/**
 * The package a language needs.
 *
 * Throws rather than returning null because every caller is a start path that
 * must fail loudly: silently dictating into no model would drop the words.
 */
function requireModel(language) {
	const model = modelFor(language);
	if (model) return model;
	const code = typeof language === "string" && language.trim() !== "" ? language.trim() : "this language";
	throw new Error(
		`tinyasr has no model for "${code}". It covers ${SUPPORTED_LANGUAGES.join(", ")}, ` +
			"where locale variants decode through their base language.",
	);
}

/** The base languages of a package, as a compact human label. */
function packageLabel(name) {
	const model = MODEL_PACKAGES.find(one => one.name === name);
	if (!model) return name;
	return [...new Set(model.languages.map(code => code.split("-")[0]))].join(", ");
}

module.exports = {
	TINYASR_COMMIT,
	UPSTREAM_MODELS,
	MODEL_PACKAGES,
	VAD,
	SUPPORTED_LANGUAGES,
	modelFor,
	requireModel,
	packageLabel,
};
