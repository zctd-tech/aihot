import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sql } from "../db.ts";

const execFileAsync = promisify(execFile);
const NOTICE_KEY = "model.gemini.deepseek-fallback-notice";
const NOTICE_INTERVAL_MS = 30 * 60_000;
const FAILURE_WINDOW_MS = 15 * 60_000;

interface NoticeState {
  at?: number;
  count?: number;
  windowStart?: number;
}

function alertThreshold(): number {
  const raw = Number(process.env.AIHOT_WECHAT_ALERT_THRESHOLD ?? 3);
  return Number.isInteger(raw) && raw >= 1 ? raw : 3;
}

export async function notifyGeminiDeepSeekFallback(opts: {
  purpose: string;
  subject: string;
  primaryService?: string;
  primaryModel?: string;
  success: boolean;
  errors: string[];
  fallbackError?: string;
}): Promise<void> {
  const script = process.env.AIHOT_WECHAT_ALERT_SCRIPT?.trim();
  if (!script) return;
  const now = Date.now();
  const threshold = alertThreshold();

  const decision = await sql.begin(async tx => {
    await tx`
      INSERT INTO settings (key, value, updated_by)
      VALUES (${NOTICE_KEY}, ${tx.json({ at: 0, count: 0, windowStart: 0 } as never)}, 'model.failover')
      ON CONFLICT (key) DO NOTHING`;
    const [row] = await tx<{ value: NoticeState }[]>`SELECT value FROM settings WHERE key = ${NOTICE_KEY} FOR UPDATE`;
    const prev = row?.value ?? {};
    const inWindow = typeof prev.windowStart === "number" && now - prev.windowStart <= FAILURE_WINDOW_MS;
    const count = (inWindow ? Number(prev.count ?? 0) : 0) + 1;
    const windowStart = inWindow ? prev.windowStart! : now;
    const lastSentAt = Number(prev.at ?? 0);
    const shouldSend = count >= threshold && now - lastSentAt >= NOTICE_INTERVAL_MS;
    const next: NoticeState = {
      at: shouldSend ? now : lastSentAt,
      count: shouldSend ? 0 : count,
      windowStart: shouldSend ? 0 : windowStart,
    };
    await tx`UPDATE settings SET value = ${tx.json(next as never)}, updated_at = now() WHERE key = ${NOTICE_KEY}`;
    return { shouldSend, count };
  });
  if (!decision.shouldSend) return;

  const isKimi = opts.primaryService === "kimi";
  const kimiModelLabel = opts.primaryModel?.trim() || "k3";
  const headline = isKimi
    ? `Kimi（${kimiModelLabel}）近 15 分钟内已累计降级 ${decision.count} 次，当前已切换至 DeepSeek（deepseek-flash）。`
    : `Gemini 4 Neon 近 15 分钟内已累计降级 ${decision.count} 次，当前已切换至 DeepSeek（deepseek-flash）。`;
  const errorLabel = isKimi ? "Kimi" : "Gemini";
  const lines = [
    "**AIHOT 模型降级通知**",
    "",
    headline,
    `步骤：${opts.purpose}`,
    `对象：${opts.subject}`,
    `DeepSeek 结果：${opts.success ? "调用成功" : "调用也未成功，请检查运行记录"}`,
    ...opts.errors.slice(0, 2).map(error => `${errorLabel}：${error.slice(0, 180)}`),
    ...(opts.fallbackError ? [`DeepSeek：${opts.fallbackError.slice(0, 180)}`] : []),
    "",
    "30 分钟内同类降级不重复提醒。",
  ];
  try {
    await execFileAsync(script, [lines.join("\n")], { timeout: 10_000, maxBuffer: 64 * 1024 });
  } catch (error) {
    console.warn(`[model/failover] WeChat alert failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
