import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

try {
  const result = spawnSync("/usr/bin/supervisorctl", ["-c", "/opt/yesimbot/docker/supervisord.conf", "status"], { encoding: "utf8", timeout: 4000 });
  // supervisorctl returns 3 when optional NapCat is intentionally stopped.
  if (result.error || (result.status !== 0 && result.status !== 3)) throw new Error("Supervisor unavailable");
  const status = result.stdout;
  // The app image's NapCat runs in its own container; the account manager watches that one. QQ switched to an
  // external OneBot client leaves NapCat stopped.
  const napcat = !!process.env.QQ_ACCOUNT && process.env.YESIMBOT_IMAGE !== "app" && !qqExternal();
  for (const service of ["koishi", ...(napcat ? ["napcat"] : [])]) {
    if (!new RegExp(`^${service}\\s+RUNNING\\b`, "m").test(status)) throw new Error("Service unavailable");
  }
  for (const url of ["http://127.0.0.1:5140/yesimbot/admin/session", ...(napcat ? ["http://127.0.0.1:6099/"] : [])]) {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error("HTTP unavailable");
    await response.body?.cancel();
  }
} catch (error) {
  console.error("The host or NapCat is unavailable:", error);
  process.exitCode = 1;
}

function qqExternal() {
  const file = join(process.env.KOISHI_STATE_DIR || "/var/lib/yesimbot", "config/adapter-onebot.json");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  return JSON.parse(text).config?.mode === "external";
}
