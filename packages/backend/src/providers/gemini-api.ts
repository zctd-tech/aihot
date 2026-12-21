import { spawn } from "node:child_process";
import type { ModelPreset } from "@aihot/contracts/site-config";
import { sql } from "../db.ts";
import { assertAccepted, ProviderRejectedError, type CallOutcome } from "./receipts.ts";

export const isGeminiApiService = (service: string) => service === "gemini-api";

const GEMINI_DEFAULT_BUDGETS: Record<string, { perMinute: number; perHour: number; perDay: number; note: string }> = {
  "gemini-api": { perMinute: 60, perHour: 1000, perDay: 10000, note: "模型调用熔断（Gemini API 主 Key）" },
};
const ensuredBudgets = new Set<string>();

export async function ensureGeminiBudget(service: string): Promise<void> {
  if (ensuredBudgets.has(service)) return;
  const defaults = GEMINI_DEFAULT_BUDGETS[service];
  if (!defaults) return;
  await sql`
    INSERT INTO budgets (service, per_minute, per_hour, per_day, note)
    VALUES (${service}, ${defaults.perMinute}, ${defaults.perHour}, ${defaults.perDay}, ${defaults.note})
    ON CONFLICT (service) DO NOTHING`;
  ensuredBudgets.add(service);
}

type JsonObject = Record<string, unknown>;

function jsonObject(text: string): JsonObject | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const value = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
    } catch {
      return null;
    }
  }
}

function errorMessage(raw: string, parsed: JsonObject | null): { code: string; message: string } {
  const nested = parsed?.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
    ? parsed.error as JsonObject
    : null;
  return {
    code: String(nested?.code ?? parsed?.error_type ?? ""),
    message: String(nested?.message ?? parsed?.message ?? raw ?? "gemini-api failed").slice(0, 1000),
  };
}

async function execute(
  spec: ModelPreset,
  executable: string,
  input: string,
  apiKey: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const args = [
    "--no-interactive", "--no-retries", "--agent-mode", "--output-format", "json",
    "generate", "--body", "@-", "--stream=false",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: { ...process.env, ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout, stderr });
    };
    const terminateChild = () => {
      child.kill("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 3_000);
        killTimer.unref();
      }
    };
    const timer = setTimeout(() => {
      terminateChild();
      finish(new Error(`gemini-api timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("error", error => finish(new ProviderRejectedError(`connect failed: ${String(error)}`, null, true)));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 20 * 1024 * 1024) {
        terminateChild();
        finish(new ProviderRejectedError("gemini-api output exceeded 20 MB", 200, false));
      }
    });
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-1_000_000); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", code => {
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      if (code === 0) {
        finish();
        return;
      }
      const raw = stderr.trim() || stdout.trim();
      const parsed = jsonObject(raw);
      const status = Number(parsed?.status_code ?? (code === 3 ? 401 : 0));
      const detail = errorMessage(raw, parsed);
      if (status >= 400) {
        try {
          assertAccepted(spec.service, status, JSON.stringify({ error: detail }));
        } catch (error) {
          finish(error as Error);
          return;
        }
      }
      finish(new ProviderRejectedError(
        `${spec.service} exit ${code}: ${detail.message}`,
        null,
        code !== 2,
        code === 3,
      ));
    });
  });
}

function outputText(interaction: JsonObject): string {
  if (typeof interaction.output_text === "string") return interaction.output_text;
  if (!Array.isArray(interaction.steps)) return "";
  let text = "";
  for (const step of interaction.steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) continue;
    const entry = step as JsonObject;
    if (entry.type !== "model_output" || !Array.isArray(entry.content)) continue;
    for (const part of entry.content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const block = part as JsonObject;
      if (block.type === "text" && typeof block.text === "string") text += block.text;
    }
  }
  return text;
}

function usage(interaction: JsonObject): Record<string, unknown> | null {
  const raw = interaction.usage;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as JsonObject;
  return {
    ...value,
    prompt_tokens: Number(value.total_input_tokens ?? 0),
    completion_tokens: Number(value.total_output_tokens ?? 0),
    prompt_tokens_details: { cached_tokens: Number(value.total_cached_tokens ?? 0) },
  };
}

export async function runGeminiApi(opts: {
  spec: ModelPreset;
  executable: string;
  apiKey: string;
  system: string;
  userText: string;
  temperature: number;
  maxTokens: number;
  json: boolean;
  timeoutMs: number;
}): Promise<CallOutcome> {
  const started = performance.now();
  const body: JsonObject = {
    model: opts.spec.model,
    input: opts.userText,
    ...(opts.system ? { system_instruction: opts.system } : {}),
    generation_config: { max_output_tokens: opts.maxTokens, temperature: opts.temperature },
    ...(opts.json ? { response_format: { type: "text", mime_type: "application/json" } } : {}),
    store: false,
    ...(opts.spec.extra ?? {}),
  };
  const result = await execute(opts.spec, opts.executable, JSON.stringify(body), opts.apiKey, opts.timeoutMs);
  const interaction = jsonObject(result.stdout);
  if (!interaction) throw new Error(`gemini-api returned a non-JSON response: ${result.stdout.slice(0, 500)}`);
  const status = String(interaction.status ?? "completed");
  if (status === "failed" || status === "cancelled") {
    const detail = errorMessage(result.stderr, interaction);
    throw new ProviderRejectedError(`gemini-api status=${status}: ${detail.message}`, 200, false);
  }
  const content = outputText(interaction);
  const normalizedUsage = usage(interaction);
  return {
    response: {
      id: interaction.id ?? null,
      status,
      choices: [{
        message: { content },
        finish_reason: status === "incomplete" || status === "budget_exceeded" ? "length" : "stop",
      }],
      ...(normalizedUsage ? { usage: normalizedUsage } : {}),
      _latencyMs: Math.round(performance.now() - started),
    },
    requestId: typeof interaction.id === "string" ? interaction.id : null,
    usage: normalizedUsage,
    cost: null,
  };
}
