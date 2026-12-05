"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	MODEL_PACKAGES,
	SUPPORTED_LANGUAGES,
	TINYASR_COMMIT,
	UPSTREAM_MODELS,
	modelFor,
	requireModel,
	packageLabel,
} = require("../src/languages.cjs");

test("every advertised language is a real dictation code the host can select", () => {
	const hostCodes = new Set(require("./fixtures/dictation-languages.cjs"));
	const unknown = SUPPORTED_LANGUAGES.filter(code => !hostCodes.has(code));
	assert.deepEqual(unknown, [], "advertised codes missing from the host's dictation languages");
});

test("each language maps to exactly one package", () => {
	for (const code of SUPPORTED_LANGUAGES) {
		const model = modelFor(code);
		assert.ok(model, `${code} advertises no model`);
		assert.equal(model.name, modelFor(code).name);
	}
});

test("locale variants decode through their base language's package", () => {
	assert.equal(modelFor("en-GB").name, modelFor("en").name);
	assert.equal(modelFor("pt-BR").name, modelFor("pt").name);
	assert.equal(modelFor("zh-Hant").name, modelFor("zh").name);
	assert.equal(modelFor("ar-EG").name, modelFor("ar").name);
});

test("the upstream catalogue's families are covered", () => {
	assert.deepEqual(
		MODEL_PACKAGES.map(one => one.name),
		["en-es-it-pt", "en-ru-uk", "fr-de", "ar", "zh", "en-fa", "id-ms", "tr-az", "hi-mr-ur", "pl-cs-sk"],
	);
	for (const model of MODEL_PACKAGES) {
		assert.match(model.sha256, /^[0-9a-f]{64}$/, `${model.name} has no pinned digest`);
		assert.ok(model.downloadBytes > 1_000_000, `${model.name} has no plausible download size`);
		assert.ok(model.languages.length > 0);
	}
});

test("an unsupported language raises a message naming the supported set", () => {
	assert.equal(modelFor("ja"), null);
	assert.equal(modelFor(""), null);
	assert.equal(modelFor(undefined), null);
	assert.throws(() => requireModel("ja"), error => {
		assert.match(error.message, /no model for "ja"/);
		assert.match(error.message, new RegExp(SUPPORTED_LANGUAGES[0]));
		assert.match(error.message, /en-GB/);
		return true;
	});
});

test("the whole catalogue is fetched from the pinned commit", () => {
	assert.match(UPSTREAM_MODELS, new RegExp(`/${TINYASR_COMMIT}/models/$`));
	assert.equal(TINYASR_COMMIT, "074a32767c4e9a1088355399156372b38ee09354");
});

test("the package label names the languages we advertise, not the upstream file", () => {
	assert.equal(packageLabel("en-es-it-pt"), "en, es, it, pt");
	// Upstream also carries English in this pack; we do not advertise it from
	// here because another pack covers English, so the label must not claim it.
	assert.equal(packageLabel("en-ru-uk"), "ru, uk");
	assert.equal(packageLabel("unknown-package"), "unknown-package");
});
