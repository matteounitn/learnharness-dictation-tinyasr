# Local dictation for LearnHarness (tinyasr)

A LearnHarness plugin that adds a **local** dictation engine next to the built-in
cloud recogniser. Speech is transcribed on your machine by
[tinyasr](https://github.com/dkaraush/tinyasr) — a small streaming speech model
running as WebAssembly inside a Node child process — so no audio leaves the
computer.

- Engine id `tinyasr`, shown in **Settings → Dictation** as “Local (tinyasr)”.
- 52 dictation language codes across 10 model families (see below).
- Models download on first use of a language and are cached in the plugin's own
  data directory. Nothing is downloaded before you use it.
- tinyasr is **GPL-3.0-or-later**, so this plugin is too; see `LICENSE` and
  `NOTICE.tinyasr`.

> **Read the requirements first.** This plugin needs a LearnHarness build that
> has the plugin dictation engine extension point. No released version has it
> yet — see [Requirements](#requirements).

## Requirements

- **A LearnHarness build that exposes `registerDictationEngine`.** No released
  version has it: the extension point currently lives only on the fork
  [`matteounitn/learnharness`](https://github.com/matteounitn/learnharness),
  branch [`feat/dictation-local-engine`](https://github.com/matteounitn/learnharness/tree/feat/dictation-local-engine).
  Build that branch (or install the app built from it) and this plugin works;
  on any stock release, including 0.8.0, **Settings → Dictation has no Engine
  row** and the plugin refuses to activate with a message saying so. This
  plugin is the reference implementation of an extension point that has not
  been merged upstream yet.
- Node.js 22+ for building.
- About 32–52 MiB on disk per language family you actually dictate in, plus
  2.1 MiB for the shared voice-activity model. A dictation also holds the model
  in memory while it runs.

## Install

### From a build (recommended)

```sh
npm install
npm run sdk          # optional: type declarations for editors, needs a LearnHarness checkout
npm run build
```

`dist/` is the complete plugin package (`manifest.json`, `main.js`,
`backend.cjs`, `worker.cjs`, `parallel-helper.cjs`, `assets/tinyasr.wasm`,
`assets/tinyasr-mt.wasm`, `LICENSE`, `NOTICE.tinyasr`, this README).

Install it with the bundled helper, pointing at the plugins directory shown in
**Settings → Community plugins**:

```sh
npm run install:local -- "<plugins-directory>"
```

That builds first, then copies `dist/` into `<plugins-directory>/dictation-tinyasr/dist/`
and leaves any existing `data/` alone. Afterwards refresh the plugin list and
enable **Local dictation (tinyasr)**; restart LearnHarness if the plugin was
already loaded.

### Manually

Copy the contents of `dist/` so that

```text
<plugins-directory>/dictation-tinyasr/dist/manifest.json
<plugins-directory>/dictation-tinyasr/dist/backend.cjs
...
```

exists, then refresh and enable.

Then pick the engine in **Settings → Dictation → Engine** and choose a language.
The first dictation in a language family shows a download dialog; it can be
cancelled and will restart from the beginning next time.

## How it works

```
capture worklet ──int16 frames──▶ frontend (main.js)
                                     │  base64 over ctx.call("push")
                                     ▼
                              backend.cjs ──float32 HTTP──▶ worker.cjs
                                     │                     │        │
                              models on disk        tinyasr-mt.wasm │
                                                           └── helper ── helper
```

The worker loads the threaded build and spreads the beam search over helper
threads, and falls back to the single-threaded module when the machine cannot
run it.

Three properties are load-bearing:

1. **The bearer token and the loopback port never reach the renderer.** The
   worker listens on `127.0.0.1` with a random port and requires
   `Authorization: Bearer <random token>`; that token is generated in the
   backend, passed to the child through its environment and deleted from
   `process.env` there. The frontend only ever sees plugin calls, so page script
   can neither read the secret nor address the engine directly.
2. **A download never leaves something that looks installed.** The `.gz` is
   streamed to `<target>.part`, the SHA-256 of the decompressed bytes is checked
   against a pinned digest, and only then is the file renamed into place. A
   failed or cancelled transfer removes the temporary file, so a retry starts
   clean rather than resuming into a corrupt model.
3. **The engine lives in its own process.** tinyasr is built with
   `panic = "abort"`, so an internal wasm trap cannot be caught from JavaScript
   and would take the whole server down. In a child process it kills only
   itself, and the next dictation starts a fresh worker.

## Settings

**Settings → Community plugins → Local dictation (tinyasr) → Configure**:

| Setting | Default | What it does |
| --- | --- | --- |
| Recognition speed | Balanced | Greedy takes the first path through each sentence: the fastest pass, the least accurate. |
| Recognition threads | Automatic (up to four) | How many threads recognition may use. Four is where the measured curve flattens; a fifth only makes the helpers wait. |
| Low CPU mode | off | Decodes less often while you speak. It does not force a single thread. |
| Keep the model loaded | 5 minutes | A loaded model holds its memory until its process closes; zero keeps it for the session. |

The thread count and the decoder choice are fixed when a model loads, so
changing one closes the warm worker and the next dictation spawns a fresh one.
That costs about a quarter of a second on the next start. Changing either while
a dictation is open waits for that dictation to finish, which is why the new
value applies from the next one.

If the machine cannot run the threaded build at all, the recogniser falls back
to the single-threaded module and the thread row says so: a setting that buys
nothing should not look like one that does.

Measured on a Ryzen 7 5800H with the Italian pack, recognition alone (no model
download, warm worker), wall clock to finish a dictation:

| Audio | One thread | Two threads | Four threads |
| --- | --- | --- | --- |
| 4.8 s, time to finish | 4.1–4.4 s | 3.3–3.6 s | 2.8–3.2 s |
| 4.8 s, CPU spent | 4.2–4.5 s | 5.2–5.5 s | 6.6–7.0 s |
| 30 s, time to finish | 26.5 s | — | 18.3 s |
| 30 s, CPU spent | 25.8 s | — | 48.9 s |

The ranges are there because this is a laptop, not a benchmark rig, and the
spread between runs of the same build is a few hundred milliseconds.

The transcript is the same text at any thread count. The time saved is paid for
in total CPU: helpers work less efficiently than one thread doing everything,
they just finish sooner. Over a long dictation the four-thread engine can spend
almost twice the CPU of the one-thread engine for a third less waiting, so
threads are a latency choice, not an efficiency one. The default is automatic,
and the same row pins a laptop on battery to one thread.

Low CPU mode costs nothing measurable once recognition is spread over threads:
it throttles the intermediate passes, and those are no longer the bottleneck.
Over a 30 s dictation, four threads with low CPU on and off came out within
noise of each other (18.6 s against 18.2 s of CPU).

The int16→float32 conversion happens in the backend, because the capture worklet
emits linear16 and tinyasr's streaming entry point reads float32. Frames that
arrive while the engine is busy are coalesced into the next request instead of
queueing one call per frame.

## Languages

| Dictation codes | Upstream package | Model |
| --- | --- | --- |
| en, en-US, en-AU, en-GB, en-IN, en-NZ, es, es-419, it, pt, pt-BR, pt-PT | `en-es-it-pt.tzf.gz` | 36.9 MB |
| ru, uk | `en-ru-uk.tzf.gz` | 38.3 MB |
| fr, fr-CA, de, de-CH | `fr-de.tzf.gz` | 37.0 MB |
| ar and 16 `ar-*` variants | `ar.tzf.gz` | 47.7 MB |
| zh, zh-CN, zh-Hans, zh-TW, zh-Hant | `zh.tzf.gz` | 49.9 MB |
| fa | `en-fa.tzf.gz` | 34.6 MB |
| id, ms | `id-ms.tzf.gz` | 37.0 MB |
| tr, tr-TR | `tr-az.tzf.gz` | 37.0 MB |
| hi, mr, ur | `hi-mr-ur.tzf.gz` | 42.9 MB |
| pl, cs, cs-CZ, sk | `pl-cs-sk.tzf.gz` | 39.7 MB |

Every other dictation language is reported as unsupported and keeps using the
cloud engine. The engine registers only these codes, so LearnHarness refuses the
engine for anything else instead of silently recording nothing.

Each family ships several languages in one file, so the download is per family,
not per language: dictating in Italian first costs the 36.9 MB pack once, and
Portuguese afterwards is free.

## Licences and data provenance

- The plugin is **GPL-3.0-or-later** (`LICENSE`), because it links tinyasr.
- `assets/tinyasr.wasm` is the upstream `web/tinyasr-relaxed.wasm` at commit
  [`074a327`](https://github.com/dkaraush/tinyasr/commit/074a32767c4e9a1088355399156372b38ee09354),
  redistributed unchanged under GPL-3.0-or-later.
- `assets/tinyasr-mt.wasm` is the upstream `web/tinyasr-mt-relaxed.wasm` at the
  same commit, the threaded build of the same recogniser, redistributed
  unchanged under the same licence. Its helper threads are ordinary Node
  `worker_threads`, so it needs no cross-origin isolation.
- **The models are not redistributed here.** They are downloaded from the
  tinyasr repository at runtime, verified against pinned SHA-256 digests, and
  stored in the plugin data directory.
- The models derive from YODAS v3 (ESPnet), which is CC BY 3.0 — attribution is
  required when using the models or their output.
- The voice-activity model (Silero VAD) is MIT.

Per-asset digests, sizes and the full attribution are in `NOTICE.tinyasr`.

## Development

```sh
npm run build    # bundle main.js / backend.cjs / worker.cjs into dist/
npm run check    # node --check every source file
npm test         # unit tests; the end-to-end suite needs TINYASR_TEST_ASSETS
npm run sdk      # regenerate type declarations from a LearnHarness checkout
```

The unit suite needs no model and no network. `tests/session.test.cjs` boots the
real WebAssembly engine in a child process and runs a whole dictation through
`backend.cjs`; a 31 MiB model is too large to keep in the repository, so that
suite only runs when it is pointed at assets and otherwise reports itself
skipped:

```sh
TINYASR_TEST_ASSETS=/path/to/assets npm test
TINYASR_TEST_ASSETS=/path/to/assets TINYASR_TEST_WAV=/path/to/speech.wav npm test
```

The assets directory needs `tinyasr.wasm`, `en-es-it-pt.tzf` and
`silero_vad.onnx`; with a speech WAV the test also asserts that transcription
produced words.

`npm run sdk` writes `.sdk/` from a LearnHarness checkout (`LEARNHARNESS_CHECKOUT`,
defaulting to `../learnharness`). It needs the checkout only for the
declarations; nothing at runtime depends on it.
