import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// The bot itself, in Electron's utility process: apps/server's own entry with the instance as its state. Windows has no
// SIGTERM for a child, so the app asks over the parent port and the host stops as it would on the signal.
const { values } = parseArgs({ options: { main: { type: "string" }, state: { type: "string" } }, strict: true });
if (!values.main || !values.state) throw new Error("host needs --main and --state");
process.argv = [process.argv[0]!, values.main, "--state", values.state];
process.parentPort.on("message", (event: { data: unknown }) => {
  if ((event.data as { type?: unknown } | null)?.type === "exit") process.emit("SIGTERM");
});
void import(pathToFileURL(values.main).href);
