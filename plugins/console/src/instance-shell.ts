import { spawn } from "node:child_process";
import { delimiter, join, resolve } from "node:path";

import type { AgentTool } from "@yesimbot/agent-runtime";
import { redact } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { Host } from "./host.js";
import type { InstanceToolFactory } from "./instance-work.js";

/**
 * A shell on the server this instance runs on, for the bot to keep its own MCP servers going: install their
 * dependencies, run and debug their scripts, look at processes and files. The command runs until it ends; ending the
 * turn ends it with every process it started. What it prints comes back whole, secrets masked.
 */
export function createShellTool(ctx: Host, tool: InstanceToolFactory): AgentTool {
  return tool(
    "instance_shell",
    `在本实例宿主程序所在的服务器（容器）里用 /bin/sh 执行一条命令，返回退出码和输出（标准输出与错误输出按顺序合在一起，已知密钥已打码）。cwd 是相对实例目录（${ctx.baseDir}）的工作目录，默认就是实例目录；MCP 服务器的脚本和依赖放在 mcp/ 下。mcp/bin 排在 PATH 最前（uv、npm 在这里），自己装的命令也放这里，换镜像后仍在。用它装依赖（npm、uv pip）、运行和调试 MCP 脚本、查看进程和文件。命令一直运行到结束，本轮被取消时连同它启动的进程一起结束；要常驻的进程把输出重定向到文件再放后台（cmd > out.log 2>&1 &），否则这条命令不会返回。改配置用 instance_config_*，不要直接改 config/ 下的文件。`,
    true,
    { command: z.string().min(1), cwd: z.string().max(4096).optional() },
    async (value, authorize, execution) => {
      const cwd = resolve(ctx.baseDir, value.cwd === undefined ? "." : String(value.cwd));
      authorize();
      const path = [join(resolve(ctx.baseDir), "mcp", "bin"), process.env.PATH].filter(Boolean).join(delimiter);
      return runShell(String(value.command), cwd, { ...process.env, PATH: path }, execution.abortSignal);
    },
  );
}

/** `command` under /bin/sh in its own process group, which an abort ends whole. */
export function runShell(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ exitCode: number | null; signal?: string; output: string }> {
  return new Promise((done, fail) => {
    // Error output joins standard output in the shell itself, so the two keep the order they were written in.
    const child = spawn("/bin/sh", ["-c", `exec 2>&1\n${command}`], { cwd, env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    const stop = () => {
      try {
        process.kill(-child.pid!, "SIGTERM");
      } catch {
        // The group is gone already.
      }
    };
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", stop);
      fail(error);
    });
    child.once("close", (exitCode, exitSignal) => {
      signal?.removeEventListener("abort", stop);
      done({ exitCode, ...(exitSignal ? { signal: exitSignal } : {}), output: redact(output) });
    });
  });
}
