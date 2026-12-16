import { createHash } from "node:crypto";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
import type { TelegraphLevel } from "./types.ts";

const V1_URL = "https://www.cls.cn/v1/roll/get_roll_list";

const HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Referer: "https://www.cls.cn/telegraph",
  Accept: "application/json, text/plain, */*",
};

export interface ClsRawItem {
  id: number;
  ctime: number;
  level: TelegraphLevel;
  title: string | null;
  content: string;
}

/** 财联社参数签名：按 key 升序拼接 -> SHA-1 -> MD5。 */
export function makeClsSign(params: Record<string, string>): string {
  const joined = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  const sha1 = createHash("sha1").update(joined).digest("hex");
  return createHash("md5").update(sha1).digest("hex");
}

function normalizeLevel(v: unknown): TelegraphLevel {
  if (v === "A" || v === "B" || v === "C") return v;
  return "C";
}

function parseRollData(raw: unknown): ClsRawItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ClsRawItem[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = Number(r.id);
    const ctime = Number(r.ctime);
    const content = String(r.content ?? r.brief ?? "").trim();
    const title = String(r.title ?? "").trim() || null;
    if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(ctime) || ctime <= 0 || (!content && !title)) continue;
    out.push({
      id,
      ctime,
      level: normalizeLevel(r.level),
      title,
      content: content || title || "",
    });
  }
  return out;
}

/**
 * 拉取最新财联社电报（v1 官方签名接口，单次上限 30 条；旧 nodeapi/updateTelegraphList 已 404 下线）。
 * 15s 增量轮询与断档补拉统一走本接口，入库侧以 id 主键幂等 upsert（支持后置标红等级升级同步）。
 */
export async function fetchClsList(
  count = 20,
  lastTime?: number,
  category: "" | "red" = "",
): Promise<ClsRawItem[]> {
  const rn = String(Math.max(1, Math.min(count, 30)));
  const params: Record<string, string> = {
    app: "CailianpressWeb",
    os: "web",
    sv: "8.4.6",
    refresh_type: "1",
    rn,
    last_time: String(lastTime ?? Math.floor(Date.now() / 1000)),
    category,
  };
  params.sign = makeClsSign(params);
  const url = `${V1_URL}?${new URLSearchParams(params).toString()}`;
  const res = await directFetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`CLS list HTTP ${res.status}`);
  const data = (await res.json()) as { errno?: number; msg?: string; data?: { roll_data?: unknown } };
  if (data.errno !== 0) throw new Error(`CLS list errno=${data.errno} msg=${data.msg ?? ""}`);
  return parseRollData(data.data?.roll_data);
}
