"use strict";

/**
 * Turns recogniser events into the text the host appends to the input.
 *
 * The model re-decodes the sentence being spoken on every push, so a `partial`
 * replaces whatever the previous one said and is never transcript. Only a
 * `commit` is final: it carries the words of one closed sentence. The host
 * appends what this returns, so each sentence is emitted exactly once and never
 * rewritten — emitting a partial would duplicate the sentence when the commit
 * for it arrives.
 */

const joinText = (left, right) => (left === "" ? right : right === "" ? left : `${left} ${right}`);

/** Plain text of one event's word list. */
function wordsText(words) {
	if (!Array.isArray(words)) return "";
	return words
		.map(word => (typeof word?.text === "string" ? word.text : ""))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

function createTranscript() {
	let open = "";
	return {
		/** Text these events finalise, in order; empty when nothing committed. */
		consume(events) {
			let committed = "";
			for (const event of events ?? []) {
				if (event?.type === "partial") {
					open = joinText(wordsText(event.open), wordsText(event.tail));
				} else if (event?.type === "commit") {
					committed = joinText(committed, wordsText(event.words));
					open = "";
				}
			}
			return committed;
		},
		/**
		 * The sentence still open when audio stopped.
		 *
		 * Stopping mid-sentence must keep the words already recognised rather
		 * than drop the whole sentence; this is the one place a `partial`
		 * becomes transcript, on the way out.
		 */
		settle() {
			const text = open;
			open = "";
			return text;
		},
	};
}

module.exports = { createTranscript, wordsText, joinText };
