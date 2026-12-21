import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

/** The combined image's supervisor (`docker/supervisord.conf`): NapCat and agent-wechat run beside the host under it. */
export const SUPERVISOR_CONFIG = "/opt/yesimbot/docker/supervisord.conf";

/** A chat backend built into this container. */
export type BuiltinProgram = "napcat" | "agent-wechat";

/**
 * Starts or stops a chat backend built into this container, for a platform switched between its built-in backend and
 * an external one. Only the combined image has them: the app image leaves them to the account's own containers and a
 * local install has no supervisor, so there is nothing to switch. Container restarts follow the setting through
 * `docker/entrypoint.sh`.
 */
export async function setBuiltinProgram(name: BuiltinProgram, running: boolean, config = SUPERVISOR_CONFIG): Promise<void> {
  if (process.env.YESIMBOT_IMAGE === "app" || !existsSync(config)) return;
  const isRunning = async () => new RegExp(`^${name}\\s+RUNNING\\b`, "m").test(await supervisorctl(config, "status", name));
  if ((await isRunning()) === running) return;
  await supervisorctl(config, running ? "start" : "stop", name);
  if ((await isRunning()) !== running) throw new Error(`builtin_program_${running ? "start" : "stop"}_failed`);
}

/** Its output whatever the exit code: `status` exits 3 for a stopped program, and that is still the answer. */
function supervisorctl(config: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/supervisorctl", ["-c", config, ...args], { timeout: 60_000 }, (error, stdout) => {
      if (error && !(args[0] === "status" && error.code === 3)) reject(error);
      else resolve(String(stdout ?? ""));
    });
  });
}
