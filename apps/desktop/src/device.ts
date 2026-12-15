import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import type { ClientController, DeviceStatus, statusLine } from "@yesimbot/device-client";

// This computer as a device of a website's account, in Electron's utility process: the runtime's own device client,
// driven over the parent port. The client's self-update is not used; the app updates as a whole.
const { values } = parseArgs({ options: { client: { type: "string" }, state: { type: "string" } }, strict: true });
if (!values.client || !values.state) throw new Error("device needs --client and --state");
const state = values.state;
// Each change of the gateway connection goes to device.log and to the app, which shows it in the tray.
const controller = import(pathToFileURL(values.client).href).then((module: { ClientController: typeof ClientController; statusLine: typeof statusLine }) =>
  module.ClientController.open({
    state,
    onStatus: (status) => {
      process.stdout.write(`${module.statusLine(status)}\n`);
      process.parentPort.postMessage({ status } satisfies DeviceStatusMessage);
    },
  }),
);

export type DeviceRequest = { id: number } & (
  | { type: "pair"; code: string; name: string }
  | { type: "start" }
  | { type: "reconnect" }
  | { type: "unpair" }
  | { type: "exit" }
);

export interface DeviceReply {
  id: number;
  error?: string;
}

/** Sent unasked whenever the connection to the gateway changes. */
export interface DeviceStatusMessage {
  status: DeviceStatus;
}

process.parentPort.on("message", (event: { data: DeviceRequest }) => void handle(event.data));

async function handle(request: DeviceRequest): Promise<void> {
  let error: string | undefined;
  try {
    const client = await controller;
    if (request.type === "pair") await client.pair(request.code, request.name);
    else if (request.type === "start") await client.start();
    else if (request.type === "reconnect") client.reconnect();
    else if (request.type === "unpair") await client.unpair();
    else await client.close();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  process.parentPort.postMessage({ id: request.id, ...(error ? { error } : {}) } satisfies DeviceReply);
  if (request.type === "exit") process.exit(0);
}
