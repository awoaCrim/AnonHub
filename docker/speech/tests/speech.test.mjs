import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import { createServer } from "../server.mjs";
import { SpeechError, joinText, quietestCut, transcribe } from "../speech.mjs";

const RATE = 16_000;

/** A mono 16-bit WAV of the samples. */
function wav(samples) {
  const data = Buffer.from(Int16Array.from(samples, (value) => value * 32767).buffer);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

async function serve(transcribe) {
  const server = createServer(transcribe).listen(0, "127.0.0.1");
  await once(server, "listening");
  const post = (file) => {
    const form = new FormData();
    if (file) form.set("file", new Blob([file]), "voice.ogg");
    return fetch(`http://127.0.0.1:${server.address().port}/v1/audio/transcriptions`, { method: "POST", body: form });
  };
  return { post, close: () => server.close() };
}

test("cuts long audio at its quietest moment and loses nothing", async () => {
  const samples = new Float32Array(50 * RATE).fill(0.5);
  samples.fill(0, 24 * RATE, 25 * RATE);
  const cut = quietestCut(samples, 20 * RATE, 28 * RATE);
  assert.ok(cut >= 24 * RATE && cut <= 25 * RATE);
  const heard = [];
  const text = await transcribe(async (piece) => `第${heard.push(piece.length)}段。`, wav(samples));
  assert.equal(text, "第1段。第2段。");
  assert.equal(heard[0] + heard[1], samples.length);
});

test("joins pieces without breaking Chinese or running English words together", () => {
  assert.equal(joinText([" 今天", "", "天气不错。", "好"]), "今天天气不错。好");
  assert.equal(joinText(["Hello there.", "How are you?"]), "Hello there. How are you?");
  assert.equal(joinText(["记得带伞。", "。"]), "记得带伞。");
});

test("refuses what is no audio", async () => {
  await assert.rejects(
    transcribe(async () => "", Buffer.from("not audio")),
    (error) => error instanceof SpeechError && error.message === "invalid_audio",
  );
});

test("answers as OpenAI's API does, one recording at a time, and goes on after a failure", async () => {
  let running = 0;
  const server = await serve(async (audio) => {
    assert.equal(++running, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    running--;
    if (audio.toString() === "bad") throw new SpeechError("invalid_audio");
    return audio.toString();
  });
  try {
    const [bad, one, two] = await Promise.all([server.post("bad"), server.post("一"), server.post("二")]);
    assert.deepEqual([bad.status, await bad.json()], [400, { error: { message: "invalid_audio" } }]);
    assert.deepEqual([await one.json(), await two.json()], [{ text: "一" }, { text: "二" }]);
    assert.equal((await server.post()).status, 400);
  } finally {
    server.close();
  }
});
