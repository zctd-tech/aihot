import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class QuantBridgeBusyError extends Error {
  readonly code = "conflict";
}

function resolveQuantPython(): string {
  const fromEnv = process.env.STOCK_QUANT_PYTHON?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const defaultVenv = path.join(os.homedir(), ".local", "share", "aihot-stock-quant-venv", "bin", "python");
  if (existsSync(defaultVenv)) return defaultVenv;
  return "python3";
}

export async function runQuantCli<T = Record<string, unknown>>(
  args: string[],
  opts: { timeoutMs?: number; lockKey?: string } = {},
): Promise<T> {
  const py = resolveQuantPython();
  const timeout = opts.timeoutMs ?? 600_000;
  const { stdout } = await execFileAsync(py, ["-m", "aihot_quant.cli", ...args], {
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      PYTHONUNBUFFERED: "1",
    },
  });
  const trimmed = stdout.trim();
  const lastLine = trimmed.split("\n").reverse().find((l) => l.trim().startsWith("{")) ?? trimmed;
  const result = JSON.parse(lastLine) as T & { busy?: boolean };
  if (result.busy) {
    throw new QuantBridgeBusyError(`量化任务「${opts.lockKey ?? args[0]}」与正在运行的任务冲突，请稍后重试`);
  }
  return result;
}
