import type { HorizonName, MarketName, ReportConstraints, ReportSlot, RiskRadarSnapshot, SignalSource, StockPick, StrengthName } from "./types.ts";

/** 判断是否为北交所老号段（43x/83x/87x 绝大多数已迁移至 920xxx）。 */
export function isLegacyBseCode(rawCode: string): boolean {
  const digits = rawCode.replace(/\D/g, "");
  return /^(?:43|83|87)\d{4}$/.test(digits);
}

/** 根据 6 位 A 股代码前缀严格判定所属市场；非法代码返回 null。 */
export function marketFromCode(rawCode: string): { code: string; market: MarketName } | null {
  const digits = rawCode.replace(/\D/g, "");
  if (!/^\d{6}$/.test(digits)) return null;
  if (/^(?:60\d|000|001|002|003)/.test(digits)) return { code: digits, market: "主板" };
  if (/^(?:300|301)/.test(digits)) return { code: digits, market: "创业板" };
  if (/^(?:688|689)/.test(digits)) return { code: digits, market: "科创板" };
  if (/^(?:8\d{2}|43\d|920)/.test(digits)) return { code: digits, market: "北交所" };
  return null;
}

function normalizeHorizon(v: unknown): HorizonName {
  return v === "中线" ? "中线" : "短线";
}

function normalizeStrength(v: unknown): StrengthName {
  if (v === "强" || v === "中" || v === "弱") return v;
  return "中";
}

function normalizeSignal(v: unknown, fallback: SignalSource): SignalSource {
  if (v === "双信号共振" || v === "新闻联播政策" || v === "财联社催化") return v;
  return fallback;
}

/** 校验并清洗模型输出的个股清单：拦截非法代码、按代码前缀纠正市场、按 code 去重。 */
export function sanitizeStocks(
  rawList: unknown,
  opts: {
    defaultSignal?: SignalSource;
    hotSectorNames?: ReadonlySet<string>;
    validSectorNames?: ReadonlySet<string>;
  } = {},
): StockPick[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const out: StockPick[] = [];
  const defaultSignal = opts.defaultSignal ?? "财联社催化";

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? "").trim();
    const checked = marketFromCode(String(rec.code ?? ""));
    if (!name || !checked || seen.has(checked.code)) continue;
    seen.add(checked.code);

    const rawSector = String(rec.sector ?? "").trim();
    const sector = opts.validSectorNames && opts.validSectorNames.size > 0 && !opts.validSectorNames.has(rawSector)
      ? rawSector || "综合主线"
      : rawSector || "综合主线";
    let signal = normalizeSignal(rec.signal_source, defaultSignal);
    if (opts.hotSectorNames?.has(sector) && signal === "财联社催化") {
      signal = "双信号共振";
    }

    const gainRange = String(rec.gain_range ?? "").trim();
    out.push({
      name: name.slice(0, 30),
      code: checked.code,
      market: checked.market,
      sector: sector.slice(0, 30),
      sub_concept: String(rec.sub_concept ?? "").trim().slice(0, 30),
      signal_source: signal,
      gain_range: gainRange && gainRange !== "不确定" ? gainRange.slice(0, 24) : "",
      logic: String(rec.logic ?? "").trim().slice(0, 140),
      risk: String(rec.risk ?? "").trim().slice(0, 80) || "注意题材兑现与仓位控制",
      horizon: normalizeHorizon(rec.horizon),
      strength: normalizeStrength(rec.strength),
      strength_reason: String(rec.strength_reason ?? "").trim().slice(0, 40) || "消息催化",
    });
  }
  return out.slice(0, 10);
}

export function hasRiskName(name: string) {
  return /^(?:S?\*?ST|退市)|退$/i.test(name.trim());
}

// The model's research notes stay independent of the quant shortlist and trading score.
export function sanitizeReportStocks(
  raw: unknown, slot: ReportSlot, constraints?: ReportConstraints, radar?: RiskRadarSnapshot | null,
): StockPick[] {
  const allowed = (values: string[] | undefined, value: string) => !values?.length || values.includes(value);
  return sanitizeStocks(raw, { defaultSignal: slot === "evening" ? "新闻联播政策" : "财联社催化" })
    .filter(s => !!s.logic && !hasRiskName(s.name) && !isLegacyBseCode(s.code)
      && !["HIGH", "CRITICAL"].includes(radar?.riskByCode[s.code]?.level ?? "")
      && allowed(constraints?.markets, s.market) && allowed(constraints?.horizons, s.horizon)
      && allowed(constraints?.strengths, s.strength))
    .map(s => ({ ...s, gain_range: "" }));
}
