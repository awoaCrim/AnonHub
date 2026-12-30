import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import type { DeviceInvocation } from "@yesimbot/contracts";
import { manualClock, type Clock } from "@yesimbot/foundation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { LocalFilesDriver } from "../../device-client/src/drivers/files.js";
import { DeviceClient, type DeviceDriver } from "../../device-client/src/index.js";
import { GatewayClient } from "../src/client.js";
import { DeviceGateway } from "../src/gateway.js";

const runtimeToken = "a".repeat(64);
const tenant = "11111111-1111-4111-8111-111111111111",
  foreign = "22222222-2222-4222-8222-222222222222";
const directories: string[] = [],
  clients: DeviceClient[] = [],
  gateways: DeviceGateway[] = [],
  servers: Server[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  for (const gateway of gateways.splice(0)) await gateway.close();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture(clock?: Clock) {
  const directory = await mkdtemp(join(tmpdir(), "device-transport-"));
  directories.push(directory);
  const gateway = await DeviceGateway.open({
    ...(clock ? { clock } : {}),
    directory: join(directory, "gateway"),
    authenticate: async (req) => (["Bearer runtime-a", `Bearer ${runtimeToken}`].includes(req.headers.authorization ?? "") ? tenant : undefined),
  });
  gateways.push(gateway);
  const server = createServer((req, res) => void gateway.handleHttp(req, res));
  servers.push(server);
  gateway.attach(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const enroll = async (tenantId: string, drivers: DeviceDriver[], announced: { projectRoots?: string[]; workspaceRoot?: string } = {}) => {
    const pair = gateway.registry.createPairing(tenantId);
    const { credential } = await gateway.registry.enroll({
      code: pair.code,
      name: "Computer",
      platform: "linux",
      capabilities: drivers.map((d) => d.capability),
    });
    const clientDirectory = join(directory, credential.deviceId);
    const options = {
      gateway: url,
      credential,
      directory: clientDirectory,
      drivers,
      allowLoopback: true,
      reconnectMs: 100,
      ...announced,
    };
    const client = await DeviceClient.open(options);
    clients.push(client);
    client.start();
    await vi.waitFor(() => expect(client.online).toBe(true));
    return { client, credential, options };
  };
  return { directory, gateway, url, enroll };
}

function invocation(overrides: Partial<DeviceInvocation> = {}): DeviceInvocation {
  return {
    operationId: randomUUID(),
    capability: "computer.shell",
    method: "exec",
    expiresAt: Date.now() + 30_000,
    conversation: { tenantId: tenant, botId: "anon", platform: "onebot", kind: "direct", conversationId: "crimson" },
    input: { command: "example" },
    ...overrides,
  };
}

function driver(execute = vi.fn(async () => ({ status: "succeeded" as const, output: "done" }))): DeviceDriver {
  return { capability: "computer.shell", methods: { exec: { execute } } };
}

describe("real WebSocket device transport", () => {
  it("lets a device that comes back replace the connection the gateway still holds for it", async () => {
    const { gateway, url, enroll } = await fixture();
    const { client, credential } = await enroll(tenant, [driver()]);
    const dropped = new Promise((resolve) => client.once("offline", resolve));
    // E.g. after sleep: the device dials again while its old connection still looks open to the gateway.
    const socket = new WebSocket(`${url.replace("http", "ws")}/v1/connect`, {
      headers: { authorization: `Device ${credential.deviceId}:${credential.secret}` },
    });
    const welcome = new Promise<{ type: string }>((resolve, reject) => {
      socket.once("message", (data) => resolve(JSON.parse(data.toString()) as { type: string }));
      socket.once("unexpected-response", (_request, response) => reject(new Error(`http_${response.statusCode}`)));
    });
    socket.once("open", () => socket.send(JSON.stringify({ type: "hello", version: 1, deviceId: credential.deviceId, capabilities: ["computer.shell"] })));
    expect((await welcome).type).toBe("welcome");
    expect(gateway.list(tenant).find((device) => device.deviceId === credential.deviceId)?.online).toBe(true);
    // The replaced connection is closed, so the old side learns it is no longer the one online.
    await dropped;
    socket.terminate();
  });

  it("holds a call for a device that just dropped until it is back, and turns one long gone away at once", async () => {
    const clock = manualClock(Date.now());
    const { gateway, enroll } = await fixture(clock);
    const { client, credential } = await enroll(tenant, [driver()]);
    const online = () => gateway.list(tenant).find((device) => device.deviceId === credential.deviceId)?.online;
    // A drop on a slow line: the call waits for the device, which comes back on its own, and runs once.
    const dropped = new Promise((resolve) => client.once("offline", resolve));
    client.disconnect();
    await dropped;
    await vi.waitFor(() => expect(online()).toBe(false));
    expect(await gateway.invoke(tenant, credential.deviceId, invocation({ expiresAt: clock.now() + 60_000 }))).toMatchObject({
      status: "succeeded",
      output: "done",
    });
    // A device gone for minutes (switched off): no wait.
    await client.close();
    await vi.waitFor(() => expect(online()).toBe(false));
    clock.set(clock.now() + 3 * 60_000);
    const started = Date.now();
    expect(await gateway.invoke(tenant, credential.deviceId, invocation({ expiresAt: clock.now() + 60_000 }))).toMatchObject({
      status: "rejected",
      code: "device_unavailable",
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("keeps a device whose pongs are late while its frames keep coming, and drops one that has gone quiet", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const clock = manualClock(Date.parse("2026-12-15T04:14:00Z"));
      const { gateway, url, enroll } = await fixture(clock);
      const { client, credential } = await enroll(tenant, [driver()]);
      await client.close();
      // A device busy sending a large screenshot: its pong waits behind the data, but frames arrive all along.
      const socket = new WebSocket(`${url.replace("http", "ws")}/v1/connect`, {
        headers: { authorization: `Device ${credential.deviceId}:${credential.secret}` },
        autoPong: false,
      });
      const welcome = new Promise<{ connectionId: string }>((resolve) => socket.once("message", (data) => resolve(JSON.parse(data.toString()))));
      socket.once("open", () => socket.send(JSON.stringify({ type: "hello", version: 1, deviceId: credential.deviceId, capabilities: ["computer.shell"] })));
      const { connectionId } = await welcome;
      const online = () => gateway.list(tenant).find((device) => device.deviceId === credential.deviceId)?.online;
      for (let tick = 0; tick < 6; tick++) {
        socket.send(JSON.stringify({ type: "health", connectionId, health: {} }));
        await vi.waitFor(() => expect(online()).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 20));
        clock.set(clock.now() + 15_000);
        vi.advanceTimersByTime(15_000);
      }
      expect(online()).toBe(true);
      // Nothing at all for longer than three pings: gone.
      const closed = new Promise((resolve) => socket.once("close", resolve));
      for (let tick = 0; tick < 4; tick++) {
        clock.set(clock.now() + 15_000);
        vi.advanceTimersByTime(15_000);
      }
      await closed;
      expect(online()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a device while one large frame is still arriving, and drops it once the rest stops coming", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const clock = manualClock(Date.parse("2026-12-22T08:07:12Z"));
      const { gateway, url, enroll } = await fixture(clock);
      const { client, credential } = await enroll(tenant, [driver()]);
      await client.close();
      const socket = new WebSocket(`${url.replace("http", "ws")}/v1/connect`, {
        headers: { authorization: `Device ${credential.deviceId}:${credential.secret}` },
        autoPong: false,
      });
      let transport!: Duplex;
      socket.once("upgrade", (response) => (transport = response.socket));
      const welcome = new Promise((resolve) => socket.once("message", resolve));
      socket.once("open", () => socket.send(JSON.stringify({ type: "hello", version: 1, deviceId: credential.deviceId, capabilities: ["computer.shell"] })));
      await welcome;
      const online = () => gateway.list(tenant).find((device) => device.deviceId === credential.deviceId)?.online;
      const tick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        clock.set(clock.now() + 15_000);
        vi.advanceTimersByTime(15_000);
      };
      // A masked text frame of 1 MiB whose body comes a little at a time: no frame completes, no pong gets through.
      const header = Buffer.alloc(14);
      header.writeUInt8(0x81, 0);
      header.writeUInt8(0x80 | 127, 1);
      header.writeBigUInt64BE(1024n * 1024n, 2);
      transport.write(header);
      for (let count = 0; count < 8; count++) {
        transport.write(Buffer.alloc(1024));
        await tick();
      }
      expect(online()).toBe(true);
      const closed = new Promise((resolve) => socket.once("close", resolve));
      for (let count = 0; count < 4; count++) await tick();
      await closed;
      expect(online()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the client online while one large frame from the gateway is still arriving, and reconnects once it stops coming", async () => {
    const { enroll } = await fixture();
    const wait = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let transport!: Duplex;
      servers[0]!.prependListener("upgrade", (_request: unknown, socket: Duplex) => (transport = socket));
      const { client } = await enroll(tenant, [driver()]);
      const offline = vi.fn();
      client.on("offline", offline);
      const later = async (milliseconds: number) => {
        await new Promise<void>((resolve) => wait(resolve, 20));
        vi.advanceTimersByTime(milliseconds);
      };
      // An unmasked text frame of 1 MiB, a little at a time.
      const header = Buffer.alloc(10);
      header.writeUInt8(0x81, 0);
      header.writeUInt8(127, 1);
      header.writeBigUInt64BE(1024n * 1024n, 2);
      transport.write(header);
      for (let count = 0; count < 5; count++) {
        transport.write(Buffer.alloc(1024));
        await later(20_000);
      }
      expect(client.online).toBe(true);
      await later(36_000);
      await new Promise<void>((resolve) => wait(resolve, 20));
      expect(offline).toHaveBeenCalledWith("disconnected", { route: "public", cause: "closed_1006" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists what a connected client announced, its project directories and workspace root, to the runtime", async () => {
    const { url, enroll, directory } = await fixture();
    const workspaceRoot = join(directory, "workspace");
    const a = await enroll(tenant, [driver()], { projectRoots: ["/srv/app"], workspaceRoot });
    const sdk = new GatewayClient({ gateway: url, allowLoopback: true, tenantId: tenant, token: runtimeToken });
    expect((await sdk.list()).find((device) => device.deviceId === a.credential.deviceId)).toMatchObject({
      online: true,
      projectRoots: ["/srv/app"],
      workspaceRoot,
    });
  });

  it("routes to the exact tenant-owned device, denies cross-tenant requests, runs group calls, and never falls back", async () => {
    const { gateway, enroll } = await fixture();
    const callA = vi.fn(async () => ({ status: "succeeded" as const, output: "A" })),
      callB = vi.fn(async () => ({ status: "succeeded" as const, output: "B" }));
    const a = await enroll(tenant, [driver(callA)]),
      b = await enroll(foreign, [driver(callB)]);
    expect(await gateway.invoke(tenant, b.credential.deviceId, invocation())).toMatchObject({ status: "rejected" });
    expect(await gateway.invoke(tenant, randomUUID(), invocation())).toMatchObject({ status: "rejected" });
    const group = invocation();
    group.conversation.kind = "group";
    // Neither the gateway nor the client checks who asks or which kind of chat it is.
    expect(await gateway.invoke(tenant, a.credential.deviceId, group)).toEqual({ status: "succeeded", output: "A" });
    const request = invocation();
    expect(await gateway.invoke(tenant, a.credential.deviceId, request)).toEqual({ status: "succeeded", output: "A" });
    expect(await gateway.invoke(tenant, a.credential.deviceId, request)).toEqual({ status: "succeeded", output: "A" });
    expect(await gateway.invoke(tenant, a.credential.deviceId, { ...request, input: { command: "changed" } })).toMatchObject({
      status: "rejected",
      code: "operation_id_conflict",
    });
    expect(callA).toHaveBeenCalledTimes(2);
    expect(callB).not.toHaveBeenCalled();
  });

  it("recovers a lost result by querying the durable journal, including after a client restart", async () => {
    const { gateway, enroll } = await fixture();
    let finish!: () => void;
    const executed = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { status: "succeeded" as const, output: "sent once" };
    });
    const a = await enroll(tenant, [driver(executed)]);
    const request = invocation(),
      result = gateway.invoke(tenant, a.credential.deviceId, request);
    await vi.waitFor(() => expect(executed).toHaveBeenCalledTimes(1));
    a.client.disconnect();
    expect(await result).toMatchObject({ status: "unknown" });
    await vi.waitFor(() => expect(a.client.online).toBe(false));
    finish();
    await vi.waitFor(() => expect(a.client.online).toBe(true));
    expect(await gateway.invoke(tenant, a.credential.deviceId, request)).toEqual({ status: "succeeded", output: "sent once" });
    await a.client.close();
    clients.splice(clients.indexOf(a.client), 1);
    await vi.waitFor(() => expect(gateway.list(tenant)[0]?.online).toBe(false));
    const restarted = await DeviceClient.open(a.options);
    clients.push(restarted);
    restarted.start();
    await vi.waitFor(() => expect(restarted.online).toBe(true));
    expect(await gateway.invoke(tenant, a.credential.deviceId, request)).toEqual({ status: "succeeded", output: "sent once" });
    expect(executed).toHaveBeenCalledTimes(1);
  });

  it("keeps interrupted native effects unknown and never executes them a second time", async () => {
    const { gateway, enroll } = await fixture();
    const execute = vi.fn(async () => {
      throw new Error("native process lost after send");
    });
    const a = await enroll(tenant, [driver(execute)]),
      request = invocation();
    expect(await gateway.invoke(tenant, a.credential.deviceId, request)).toMatchObject({ status: "unknown" });
    expect(await gateway.invoke(tenant, a.credential.deviceId, request)).toMatchObject({ status: "unknown" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("revokes a connected device and denies further commands", async () => {
    const { gateway, enroll } = await fixture();
    const execute = vi.fn();
    const a = await enroll(tenant, [driver(execute)]);
    expect(await gateway.revoke(foreign, a.credential.deviceId)).toBe(false);
    expect(await gateway.revoke(tenant, a.credential.deviceId)).toBe(true);
    await vi.waitFor(() => expect(a.client.online).toBe(false));
    expect(await gateway.invoke(tenant, a.credential.deviceId, invocation())).toMatchObject({ status: "rejected" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires trusted runtime credentials and rejects browser-origin management requests", async () => {
    const { url } = await fixture();
    expect((await fetch(url + "/v1/devices")).status).toBe(401);
    expect((await fetch(url + "/v1/devices", { headers: { Authorization: "Bearer runtime-a", Origin: "https://evil.test" } })).status).toBe(403);
    const response = await fetch(url + "/v1/pairings", { method: "POST", headers: { Authorization: "Bearer runtime-a" } });
    expect(response.status).toBe(201);
    const { code } = (await response.json()) as { code: string };
    const enrollment = await fetch(url + "/v1/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: "Test device", platform: "win32", capabilities: [] }),
    });
    expect(enrollment.status).toBe(201);
    expect(((await enrollment.json()) as { device: { tenantId: string } }).device.tenantId).toBe(tenant);
  });

  it("allows idempotent device self-revocation without granting access to another device or management API", async () => {
    const { url, gateway, enroll } = await fixture();
    const a = await enroll(tenant, [driver()]),
      b = await enroll(foreign, [driver()]);
    const headers = { authorization: `Device ${a.credential.deviceId}:${a.credential.secret}`, "content-type": "application/json" };
    expect((await fetch(url + "/v1/devices", { headers })).status).toBe(401);
    expect(
      (await fetch(url + "/v1/device/revoke", { method: "POST", headers: { authorization: `Device ${a.credential.deviceId}:${"0".repeat(64)}` } })).status,
    ).toBe(401);
    expect((await fetch(url + "/v1/device/revoke", { method: "POST", headers: { ...headers, origin: "http://localhost" } })).status).toBe(403);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await fetch(url + "/v1/device/revoke", { method: "POST", headers, body: JSON.stringify({ deviceId: b.credential.deviceId }) })).status).toBe(200);
    }
    await vi.waitFor(() => expect(a.client.revoked).toBe(true));
    expect(gateway.registry.authenticate(a.credential.deviceId, a.credential.secret)).toBeUndefined();
    expect(gateway.registry.authenticate(b.credential.deviceId, b.credential.secret)).toBeDefined();
    expect(b.client.online).toBe(true);
  });

  it("tells a device revoked while it was away, which then stops dialling", async () => {
    const { gateway, enroll } = await fixture();
    const { client, credential } = await enroll(tenant, [driver()]);
    const refused = new Promise<string>((resolve) => client.on("offline", (reason: string) => reason === "revoked" && resolve(reason)));
    client.disconnect();
    await gateway.registry.revoke(tenant, credential.deviceId);
    await refused;
    expect(client.revoked).toBe(true);
    const again = vi.fn();
    client.on("offline", again);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(again).not.toHaveBeenCalled();
  });
});

it("cannot replay an operation by selecting a replacement device", async () => {
  const { gateway, enroll } = await fixture();
  const first = vi.fn(async () => ({ status: "succeeded" as const, output: "first" }));
  const second = vi.fn(async () => ({ status: "succeeded" as const, output: "second" }));
  const a = await enroll(tenant, [driver(first)]),
    b = await enroll(tenant, [driver(second)]),
    request = invocation();
  expect(await gateway.invoke(tenant, a.credential.deviceId, request)).toMatchObject({ status: "succeeded" });
  await gateway.revoke(tenant, a.credential.deviceId);
  expect(await gateway.invoke(tenant, b.credential.deviceId, request)).toMatchObject({ status: "rejected", code: "operation_id_conflict" });
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
});

it("transports an 8 MiB file over authenticated HTTP and WebSocket while retaining the ordinary command limit", async () => {
  const f = await fixture();
  const driver = new LocalFilesDriver(join(f.directory, "files"));
  const { credential } = await f.enroll(tenant, [driver]);
  const data = Buffer.alloc(8 * 1024 * 1024, 3).toString("base64");
  const request = invocation({ capability: "workspace.files", method: "write", input: { path: "upload.bin", data } });
  const response = await fetch(f.url + "/v1/invoke", {
    method: "POST",
    headers: { authorization: "Bearer runtime-a", "content-type": "application/json" },
    body: JSON.stringify({ deviceId: credential.deviceId, invocation: request }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "succeeded", output: { bytes: 8 * 1024 * 1024, path: expect.stringMatching(/upload\.bin$/) } });
  const read = await f.gateway.invoke(
    tenant,
    credential.deviceId,
    invocation({ capability: "workspace.files", method: "read", input: { path: "upload.bin" } }),
  );
  expect(read).toMatchObject({ status: "succeeded", output: { data } });
  expect(await f.gateway.invoke(tenant, credential.deviceId, invocation({ input: { command: "x".repeat(300 * 1024) } }))).toMatchObject({
    status: "rejected",
    code: "input_too_large",
  });
});
