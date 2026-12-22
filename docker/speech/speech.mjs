import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SAMPLE_RATE = 16_000;
/** SenseVoice takes clips of up to 30 s: longer audio is cut at the quietest moment between these two (samples). */
const CUT_FROM = 20 * SAMPLE_RATE;
const CUT_TO = 28 * SAMPLE_RATE;
/** The stretch whose loudness decides where a cut goes: 0.2 s. */
const QUIET = SAMPLE_RATE / 5;
/** The voice detector takes samples in steps of this many. */
const VOICE_WINDOW = 512;

export class SpeechError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.status = status;
  }
}

/**
 * What turns samples into their words, loaded once and kept: loading takes far longer than a sentence. The recognizer
 * makes up a word for a room's noise, so it hears only what the voice detector finds speech in.
 */
export async function loadRecognizer(directory = join(import.meta.dirname, "model"), numThreads = 4) {
  const { OfflineRecognizer, Vad } = createRequire(import.meta.url)("sherpa-onnx-node");
  const detector = new Vad(
    {
      sileroVad: { model: join(directory, "silero_vad.onnx"), threshold: 0.5, minSilenceDuration: 0.25, minSpeechDuration: 0.1, windowSize: VOICE_WINDOW },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: "cpu",
    },
    CUT_TO / SAMPLE_RATE,
  );
  const spoken = (samples) => {
    detector.reset();
    for (let start = 0; start + VOICE_WINDOW <= samples.length; start += VOICE_WINDOW) detector.acceptWaveform(samples.subarray(start, start + VOICE_WINDOW));
    detector.flush();
    const found = !detector.isEmpty();
    detector.clear();
    return found;
  };
  const recognizer = await OfflineRecognizer.createAsync({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: join(directory, "model.int8.onnx"), language: "auto", useInverseTextNormalization: 1 },
      tokens: join(directory, "tokens.txt"),
      numThreads,
      provider: "cpu",
    },
  });
  return async (samples) => {
    if (!spoken(samples)) return "";
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
    return (await recognizer.decodeAsync(stream)).text;
  };
}

/** The middle of the quietest stretch between `from` and `to`, so a cut falls between words. */
export function quietestCut(samples, from, to) {
  let best = to;
  let lowest = Infinity;
  for (let start = from; start + QUIET <= to; start += QUIET / 2) {
    let energy = 0;
    for (let index = start; index < start + QUIET; index++) energy += samples[index] * samples[index];
    if (energy < lowest) {
      lowest = energy;
      best = start + QUIET / 2;
    }
  }
  return best;
}

/** Text pieces as one text, without those that are only punctuation; a space only between two that both meet in Latin letters or digits. */
export function joinText(pieces) {
  return pieces
    .map((piece) => piece.trim())
    .filter((piece) => /[\p{L}\p{N}]/u.test(piece))
    .reduce((text, piece) => (text && /[\w.,!?;:]$/.test(text) && /^\w/.test(piece) ? `${text} ${piece}` : text + piece), "");
}

/** The words in an audio file of any format FFmpeg reads; "" when nobody spoke. */
export async function transcribe(recognize, audio) {
  const directory = await mkdtemp(join(tmpdir(), "speech-"));
  try {
    // A file, not a pipe: an MP4 may keep its index at the end.
    const file = join(directory, "audio");
    await writeFile(file, audio);
    const pieces = [];
    let held = new Float32Array(0);
    for await (const samples of decode(file)) {
      held = concat(held, samples);
      while (held.length >= CUT_TO) {
        const cut = quietestCut(held, CUT_FROM, CUT_TO);
        pieces.push(await recognize(held.subarray(0, cut)));
        held = held.slice(cut);
      }
    }
    if (held.length) pieces.push(await recognize(held));
    return joinText(pieces);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The audio as mono 16 kHz samples, as FFmpeg produces them. */
async function* decode(file) {
  const ffmpeg = spawn(
    "ffmpeg",
    ["-v", "error", "-nostdin", "-protocol_whitelist", "file,pipe", "-i", file, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "f32le", "pipe:1"],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let problem = "";
  ffmpeg.stderr.setEncoding("utf8").on("data", (text) => (problem += text));
  const exit = new Promise((resolve, reject) => ffmpeg.once("error", reject).once("close", resolve));
  exit.catch(() => {});
  try {
    let rest = Buffer.alloc(0);
    for await (const chunk of ffmpeg.stdout) {
      const bytes = Buffer.concat([rest, chunk]);
      const whole = bytes.length - (bytes.length % 4);
      rest = bytes.subarray(whole);
      // Copied: a Float32Array needs its bytes aligned.
      if (whole) yield new Float32Array(Uint8Array.from(bytes.subarray(0, whole)).buffer);
    }
    if ((await exit) !== 0) {
      console.error("audio could not be decoded:", problem.trim());
      throw new SpeechError("invalid_audio");
    }
  } finally {
    ffmpeg.kill("SIGKILL");
  }
}

function concat(first, second) {
  const all = new Float32Array(first.length + second.length);
  all.set(first);
  all.set(second, first.length);
  return all;
}
