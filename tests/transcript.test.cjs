"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createTranscript, wordsText, joinText } = require("../src/transcript.cjs");

const commit = (...words) => ({ type: "commit", words: words.map(text => ({ text, start: 0, end: 1 })) });
const partial = (open, tail = []) => ({
	type: "partial",
	open: open.map(text => ({ text })),
	tail: tail.map(text => ({ text })),
});

test("a commit becomes transcript and a partial never does", () => {
	const transcript = createTranscript();
	assert.equal(transcript.consume([partial(["hello"])]), "");
	assert.equal(transcript.consume([commit("hello", "world")]), "hello world");
	assert.equal(transcript.consume([partial(["and"])]), "");
	assert.equal(transcript.consume([commit("and", "again")]), "and again");
});

test("a partial replaces the previous one instead of accumulating", () => {
	const transcript = createTranscript();
	transcript.consume([partial(["hel"])]);
	transcript.consume([partial(["hello", "there"])]);
	assert.equal(transcript.settle(), "hello there");
});

test("stopping mid-sentence keeps the words already recognised", () => {
	const transcript = createTranscript();
	transcript.consume([commit("first")]);
	transcript.consume([partial(["second", "sentence"])]);
	assert.equal(transcript.settle(), "second sentence");
	assert.equal(transcript.settle(), "", "settling twice must not repeat the sentence");
});

test("a commit closes the open sentence so it is not repeated at the end", () => {
	const transcript = createTranscript();
	transcript.consume([partial(["draft"])]);
	transcript.consume([commit("final", "words")]);
	assert.equal(transcript.settle(), "");
});

test("several commits in one payload arrive in order", () => {
	const transcript = createTranscript();
	assert.equal(transcript.consume([commit("one"), commit("two"), commit("three")]), "one two three");
});

test("other events are ignored", () => {
	const transcript = createTranscript();
	assert.equal(transcript.consume([{ type: "eou", at: 1, p: 0.9 }, { type: "language", lang: "en" }]), "");
	assert.equal(transcript.consume(undefined), "");
	assert.equal(transcript.consume([]), "");
});

test("punctuation and spacing in the word list are normalised", () => {
	assert.equal(wordsText([{ text: "Hello," }, { text: "  " }, { text: "world." }]), "Hello, world.");
	assert.equal(wordsText([{ text: 1 }, { text: "ok" }]), "ok");
	assert.equal(wordsText(undefined), "");
});

test("joining keeps a single separator and tolerates empty sides", () => {
	assert.equal(joinText("", "next"), "next");
	assert.equal(joinText("first", ""), "first");
	assert.equal(joinText("first", "next"), "first next");
});
