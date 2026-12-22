import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";

import { afterEach, expect, it, vi } from "vitest";

import type { AdminSession } from "../src/admin-auth.js";
import { SPEECH_PATH, installSpeech } from "../src/webui/speech.js";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A speech service answering `status` and `body`, and the forms it was sent. */
async function service(status: number, body: unknown) {
  const files: Buffer[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": request.headers["content-type"]! } }).formData();
    files.push(Buffer.from(await (form.get("file") as File).arrayBuffer()));
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { files, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/audio/transcriptions` };
}

function site(endpoint: string) {
  type Http = { status?: number; body?: unknown; req: PassThrough; get(name: string): string; set: ReturnType<typeof vi.fn> };
  const routes = new Map<string, (http: Http) => unknown>();
  const auth = { session: { role: "owner" } as AdminSession | undefined, sameOrigin: true };
  const on = (method: string) => (path: string, handler: (http: Http) => unknown) => routes.set(`${method} ${path}`, handler);
  installSpeech(
    { server: { get: on("GET"), post: on("POST") } } as never,
    { sessionFromCookie: () => auth.session, sameOrigin: () => auth.sameOrigin } as never,
    endpoint,
  );
  const call = async (method: string, bytes?: Buffer) => {
    const http: Http = { req: new PassThrough(), get: () => "", set: vi.fn() };
    http.req.end(bytes);
    await routes.get(`${method} ${SPEECH_PATH}`)!(http);
    return { status: http.status ?? 200, body: http.body };
  };
  return { auth, call };
}

it("turns a recording into text for the owner and for members", async () => {
  const speech = await service(200, { text: "明天下午三点开会。" });
  const f = site(speech.endpoint);
  for (const role of ["owner", "member"] as const) {
    f.auth.session = { role } as AdminSession;
    expect(await f.call("GET")).toEqual({ status: 200, body: { available: true } });
    expect(await f.call("POST", Buffer.from("opus"))).toEqual({ status: 200, body: { text: "明天下午三点开会。" } });
  }
  expect(speech.files.map(String)).toEqual(["opus", "opus"]);
});

it("offers nothing without a service", async () => {
  const f = site("");
  expect(await f.call("GET")).toEqual({ status: 200, body: { available: false } });
  expect(await f.call("POST", Buffer.from("opus"))).toEqual({ status: 404, body: { message: "speech_unavailable" } });
});

it("takes recordings only from a signed-in page of this site", async () => {
  const speech = await service(200, { text: "" });
  const f = site(speech.endpoint);
  f.auth.sameOrigin = false;
  expect((await f.call("POST", Buffer.from("opus"))).body).toEqual({ message: "same_origin_required" });
  f.auth.session = undefined;
  expect((await f.call("GET")).status).toBe(401);
  expect((await f.call("POST", Buffer.from("opus"))).body).toEqual({ message: "login_required" });
  expect(speech.files).toEqual([]);
});

it("says when the service fails, and refuses an empty recording", async () => {
  const f = site((await service(500, { error: { message: "transcription_failed" } })).endpoint);
  expect(await f.call("POST", Buffer.from("opus"))).toEqual({ status: 502, body: { message: "speech_failed" } });
  expect(await f.call("POST")).toEqual({ status: 400, body: { message: "invalid_recording" } });
});
