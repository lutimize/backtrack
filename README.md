# Backtrack

**Live lecture captions that run in your browser, with one key that brings back the sentence you just missed.**

Try it: https://backtrack-lecture.vercel.app · Demo video: https://www.youtube.com/watch?v=U58gwB91N0U · Built for Ryze Hacks 2026 (Accessible Education, Student Wellbeing and Productivity)

![Backtrack holding a missed sentence while the captions continue](docs/screens/3-pinned.png)

## The problem

In a lecture, one missed sentence can cost the next ten minutes. It happens to students who are listening in their second language, students who are hard of hearing, and students whose attention slips for a few seconds (ADHD, a long day). Asking the teacher to repeat is awkward, and ordinary live captions do not help much: the text keeps scrolling, so the line you lost is already gone by the time you look for it.

## What it does

1. **Captions as it happens.** Whisper runs inside the page and turns speech into whole sentences a few seconds behind the speaker. Sources: the microphone, an audio file, or the built-in demo lecture.
2. **`Space` = Backtrack.** The sentence you most likely missed (the one being spoken about 1.5 s before you pressed, to allow for reaction time) is held on the right, large and still, with the 20 seconds around it. The captions keep arriving on the left. `↑`/`↓` move between sentences; `Esc` goes back to live.
3. **`R` = hear it again.** Plays that sentence from the audio kept in memory, at 0.9x. A recording pauses while it plays.
4. **`P` = pin as confusing.** Pins the held sentence, or the sentence being spoken if nothing is held. Pressing it again on a pinned sentence in the panel removes the pin.
5. **Review cards.** After class each pinned sentence becomes a card with the sentence before and after, a box for your own question, and a Markdown download to bring to office hours.
6. **Reading settings.** Four text sizes, three line spacings, an easy-read font (Atkinson Hyperlegible) and a high-contrast mode. Everything works from the keyboard.

Privacy: audio never leaves the device. The only network traffic is the one-time model download from Hugging Face and the web fonts. Sessions (text and pins, no audio) are kept in this browser's IndexedDB and can be deleted from the start page.

## How it works

```
mic (AudioWorklet) or file (decoded, played back)          Web Worker
        │ 16 kHz mono                                   ┌───────────────────────┐
        ▼                                               │ transformers.js       │
   Chunker: cuts 4–10 s windows at the quietest ───────▶│ Whisper tiny.en (q8,  │
   50 ms frame or at a pause, so words are not split    │ WebAssembly)          │
                                                        └──────────┬────────────┘
   TranscriptBuffer: timed fragments → sentences  ◀────────────────┘ text + timestamps
        │
        ├─ backtrackView(at): sentences overlapping [at − 20 s, at], focus = spoken at at − 1.5 s
        └─ buildCards(pins): one card per pinned sentence, merged, with context
```

- `src/core/` holds the logic with no browser dependencies, covered by unit tests: `chunker.ts` (window cutting), `transcript.ts` (sentence assembly, run-on guard, Whisper noise tags), `backtrack.ts` (missed-sentence rule, look-back window, pins to cards, Markdown).
- `src/asr.worker.ts` runs Whisper. CPU/WebAssembly with 8-bit weights on purpose: Whisper tiny.en is about 39 MB that way. The WebGPU build of the same model is about 114 MB to download, and the CPU path was already far faster than real time in testing.
- The page is cross-origin isolated (`COOP`/`COEP: credentialless`, see `vercel.json`) so onnxruntime-web can use WebAssembly threads.
- Vite + TypeScript, no UI framework. Static site on Vercel; there is no server.

## Measured results

All numbers below come from `npm run e2e` (headless Chromium, real model, the built-in demo lecture: 1 min 48 s of Michael Faraday's *Chemical History of a Candle*, Lecture I, LibriVox recording). They are from one Windows desktop; slower laptops and phones will be slower.

| Run | Windows | Audio | Model time | Real-time factor | Text on screen after the window ends (median / max) | Word errors (WER) |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 18 | 108.8 s | 35.3 s | 0.32 | 2.33 s / 5.82 s | 13 / 273 = 4.8% |
| 2 | 18 | 108.8 s | 33.3 s | 0.31 | 2.29 s / 6.04 s | 11 / 273 = 4.0% |
| 3 | 18 | 108.8 s | 30.9 s | 0.28 | 1.92 s / 5.79 s | 11 / 273 = 4.0% |

Real-time factor = model time / audio length (below 1 means faster than the lecturer speaks). A window is 4 to 10 s of audio, so a caption appears roughly one window plus 1.9 to 2.3 s (median) after the words were spoken.

The desktop was running other programs during these runs, so an idle machine is faster.

Word error rate is measured against Faraday's printed text (`docs/reference-excerpt.txt`, Project Gutenberg #14474) with `node tools/wer.mjs`. The reader sometimes differs from the print, and those differences count as errors too. Typical mistakes: "taking out" for "taken out", "registrar of force" for "resister of force". This is one short recording by one reader; it is not a general accuracy claim.

## Run it

```bash
npm install
npm run dev            # http://localhost:5173
npm test               # unit tests (vitest)
npm run build && npx vite preview --port 4317
CHROME=/path/to/chromium npm run e2e     # headless end-to-end run, writes docs/screens/*.png
```

`tools/record_demo.mjs` and `tools/compose_demo.py` produce the demo video from a real headless run of the app (screencast frames + the playback log to rebuild the sound track).

## Limits and next steps

- English only (Whisper `.en` models). Next: multilingual Whisper and an optional translation of the held sentence into the student's first language.
- Captions trail the speaker by the window length plus inference time; a streaming decoder would cut that.
- A microphone at the back of a lecture hall hears a noisy room. A clip-on mic or the lecture stream works better.
- Accuracy drops on names and old or technical words (the demo shows a few). Pinned cards are the place to check them.

## Credits

- Speech recognition: [Whisper](https://github.com/openai/whisper) (OpenAI, MIT) via [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0), ONNX weights from `onnx-community/whisper-tiny.en` and `whisper-base.en`.
- Demo audio: *The Chemical History of a Candle*, Lecture I, by Michael Faraday (1848–49). [LibriVox recording](https://librivox.org/the-chemical-history-of-a-candle-by-michael-faraday/) read by Availle, public domain. The app uses an excerpt from 2:19 to 4:08. Reference text: Project Gutenberg eBook #14474 (public domain).
- Fonts: Geist and Geist Mono (OFL), Newsreader (OFL), Atkinson Hyperlegible (OFL), from Google Fonts.
- Built during Ryze Hacks 2026 (December 10–17, 2026) with the help of Claude Code (AI coding assistant). All code in this repository was written during the hackathon.

## License

MIT for the code. The demo audio and reference text are public domain.
