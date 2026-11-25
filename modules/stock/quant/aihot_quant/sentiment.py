from __future__ import annotations

import math
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import numpy as np
import pandas as pd

from aihot_quant.config import SHANGHAI_TZ
from aihot_quant.db import QuantDatabase

# High-severity RISK_ONLY triggers (isolated from alpha averaging; trigger L2 Risk Gate veto)
RISK_ONLY_KEYWORDS: tuple[str, ...] = (
    "立案调查", "证监会立案", "涉嫌信息披露违法", "退市风险警示", "实施退市",
    "财务造假", "虚增利润", "重大诉讼", "债务违约", "破产重整", "实控人被留置",
    "董事长被留置", "监管处罚决定", "行政处罚事先告知", "业绩变脸", "由盈转亏",
    "大额商誉减值", "违规担保", "资金占用", "清仓式减持", "被实施ST", "被实施*ST",
)

POSITIVE_LEXICON: dict[str, float] = {
    "涨停": 1.4, "预增": 1.6, "扭亏为盈": 1.8, "净利润增长": 1.5, "业绩超预期": 1.9,
    "重大合同": 1.5, "中标": 1.3, "回购": 1.3, "增持": 1.3, "突破": 1.1,
    "国产替代": 1.2, "订单暴增": 1.7, "产能满载": 1.3, "涨价": 1.2, "景气": 1.1,
    "利好": 1.3, "政策支持": 1.3, "专项补贴": 1.2, "加速落地": 1.1, "创新高": 1.2,
    "上调评级": 1.4, "买入评级": 1.2, "战略合作": 1.0, "分红": 0.9, "放量": 0.8,
    "算力": 0.7, "机器人": 0.7, "商业航天": 0.8, "低空经济": 0.8, "复苏": 0.9,
}

NEGATIVE_LEXICON: dict[str, float] = {
    "跌停": 1.5, "预减": 1.5, "预亏": 1.8, "净利润下降": 1.5, "业绩不及预期": 1.8,
    "减持": 1.3, "问询函": 1.2, "警示函": 1.4, "立案": 2.2, "处罚": 1.6,
    "亏损": 1.5, "下滑": 1.1, "承压": 1.0, "利空": 1.4, "暴跌": 1.6,
    "违约": 1.9, "诉讼": 1.2, "停产": 1.5, "终止": 1.1, "下调评级": 1.5,
    "解禁": 1.0, "质押平仓": 1.8, "退市": 2.4, "商誉减值": 1.6, "风险提示": 1.0,
}

NEGATION_TOKENS = ("不", "未", "无", "并非", "否认", "没有", "消除")
CODE_PATTERN = re.compile(r"(?<!\d)((?:60[0135]|68[89]|00[0123]|30[01])\d{3})(?!\d)")


@dataclass(frozen=True)
class SentimentResult:
    p_pos: float
    p_neu: float
    p_neg: float
    sentiment_score: float
    calibrated_conf: float
    entropy: float
    abstained: bool
    event_role: str


def classify_event_role(title: str, content: str) -> str:
    """Separate RISK_ONLY events from TRADE_SIGNAL so negative bombs are never diluted by bullish chatter."""
    text = f"{title} {content}"
    for kw in RISK_ONLY_KEYWORDS:
        if kw in text:
            return "RISK_ONLY"
    return "TRADE_SIGNAL"


def score_text_calibrated(
    title: str,
    content: str,
    *,
    temperature: float = 1.25,
    abstention_entropy_threshold: float = 0.96,
) -> SentimentResult:
    """
    Calibrated A-share financial sentiment classifier with title-priority weighting,
    local negation reversal handling, temperature scaling, Shannon entropy & abstention.
    """
    role = classify_event_role(title, content)
    text_title = title or ""
    text_body = (content or "")[:800]

    pos_raw = 0.0
    neg_raw = 0.0

    def _accumulate(segment: str, weight: float) -> tuple[float, float]:
        p_sum = 0.0
        n_sum = 0.0
        for kw, w in POSITIVE_LEXICON.items():
            idx = segment.find(kw)
            if idx >= 0:
                window = segment[max(0, idx - 4) : idx]
                if any(neg in window for neg in NEGATION_TOKENS):
                    n_sum += w * weight * 0.7
                else:
                    p_sum += w * weight
        for kw, w in NEGATIVE_LEXICON.items():
            idx = segment.find(kw)
            if idx >= 0:
                window = segment[max(0, idx - 4) : idx]
                if any(neg in window for neg in NEGATION_TOKENS):
                    p_sum += w * weight * 0.6
                else:
                    n_sum += w * weight
        return p_sum, n_sum

    tp, tn = _accumulate(text_title, 1.8)
    bp, bn = _accumulate(text_body, 1.0)
    pos_raw += tp + bp
    neg_raw += tn + bn

    if role == "RISK_ONLY":
        neg_raw += 2.5

    neu_raw = 1.15 if (pos_raw + neg_raw) < 0.8 else 0.45
    logits = np.array([pos_raw, neu_raw, neg_raw], dtype=np.float64) / max(temperature, 0.2)
    logits -= logits.max()
    probs = np.exp(logits)
    probs /= probs.sum()
    p_pos, p_neu, p_neg = float(probs[0]), float(probs[1]), float(probs[2])

    # Normalized Shannon entropy in [0, 1]
    entropy = float(-sum(p * math.log(max(p, 1e-12)) for p in (p_pos, p_neu, p_neg)) / math.log(3.0))
    margin = float(max(probs) - np.partition(probs, -2)[-2])
    calibrated_conf = float(min(0.98, max(0.05, max(probs) * (1.0 - 0.35 * entropy) + 0.15 * margin)))
    sentiment_score = float(p_pos - p_neg)
    abstained = entropy >= abstention_entropy_threshold and abs(sentiment_score) < 0.08

    return SentimentResult(
        p_pos=round(p_pos, 4),
        p_neu=round(p_neu, 4),
        p_neg=round(p_neg, 4),
        sentiment_score=round(sentiment_score, 4),
        calibrated_conf=round(calibrated_conf, 4),
        entropy=round(entropy, 4),
        abstained=abstained,
        event_role=role,
    )


def score_text_shadow_fin_v2(title: str, content: str) -> SentimentResult:
    """
    Shadow challenger model (`mengzi-calibrated-shadow-v1` / sharper contrast & asymmetric tail loss)
    producing paired scores for 20-day shadow evaluation alongside baseline.
    """
    res = score_text_calibrated(title, content, temperature=0.95, abstention_entropy_threshold=0.94)
    # Asymmetric negative risk sensitivity (A-share downside skew)
    adj_neg = min(0.98, res.p_neg * 1.12)
    adj_pos = res.p_pos
    adj_neu = max(0.01, 1.0 - adj_pos - adj_neg)
    total = adj_pos + adj_neu + adj_neg
    p_pos, p_neu, p_neg = adj_pos / total, adj_neu / total, adj_neg / total
    entropy = float(-sum(p * math.log(max(p, 1e-12)) for p in (p_pos, p_neu, p_neg)) / math.log(3.0))
    return SentimentResult(
        p_pos=round(p_pos, 4),
        p_neu=round(p_neu, 4),
        p_neg=round(p_neg, 4),
        sentiment_score=round(p_pos - p_neg, 4),
        calibrated_conf=round(min(0.98, max(0.05, max(p_pos, p_neu, p_neg) * (1.0 - 0.3 * entropy))), 4),
        entropy=round(entropy, 4),
        abstained=entropy >= 0.94 and abs(p_pos - p_neg) < 0.08,
        event_role=res.event_role,
    )


def extract_instruments_and_sectors(
    text: str,
    name_to_inst: dict[str, str],
    sector_name_to_slug: dict[str, str],
) -> tuple[list[str], list[str]]:
    instruments: list[str] = []
    seen_i: set[str] = set()
    for m in CODE_PATTERN.findall(text):
        prefix = "SH" if m.startswith("6") else "SZ"
        inst = f"{prefix}{m}"
        if inst not in seen_i:
            seen_i.add(inst)
            instruments.append(inst)
    for name, inst in name_to_inst.items():
        if len(name) >= 2 and name in text and inst not in seen_i:
            seen_i.add(inst)
            instruments.append(inst)
            if len(instruments) >= 8:
                break

    sector_slugs: list[str] = []
    seen_s: set[str] = set()
    for sname, slug in sector_name_to_slug.items():
        if len(sname) >= 2 and sname in text and slug not in seen_s:
            seen_s.add(slug)
            sector_slugs.append(slug)
            if len(sector_slugs) >= 5:
                break
    return instruments, sector_slugs


def ingest_and_score_events(
    db: QuantDatabase,
    universe_df: pd.DataFrame,
    extra_events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Ingest CLS telegraphs + XWLB items + CNINFO announcements into stock_event_facts and run paired sentiment scoring."""
    name_to_inst = {
        str(r.name): str(r.instrument)
        for r in universe_df.itertuples(index=False)
        if getattr(r, "name", None)
    }
    sectors = db.fetch_sectors_map()
    sector_name_to_slug = {str(s["name"]): str(s["slug"]) for s in sectors}

    events: list[dict[str, Any]] = []

    # 1. CLS Telegraphs
    for t in db.fetch_recent_telegraphs(limit=400):
        full_text = f"{t['title']} {t['content']} {t['ai_summary']}"
        insts, sslugs = extract_instruments_and_sectors(full_text, name_to_inst, sector_name_to_slug)
        pub = datetime.fromtimestamp(int(t["ctime"]), tz=SHANGHAI_TZ)
        role = classify_event_role(t["title"], t["content"])
        events.append(
            {
                "event_key": f"cls:{t['id']}",
                "source_type": "cls_telegraph",
                "source_id": str(t["id"]),
                "published_at": pub,
                "observed_at": pub,
                "event_role": role,
                "title": t["title"][:200],
                "content": t["content"][:1500],
                "instruments": insts,
                "sector_slugs": sslugs,
                "is_backfill": True,
                "meta": {"level": t["level"]},
            }
        )

    # 2. XWLB Items (strictly timestamped at 19:30 Asia/Shanghai of report_date)
    for x in db.fetch_recent_xwlb_items(days=30):
        pub = datetime.fromisoformat(f"{x['report_date']}T19:30:00+08:00")
        mapped_slugs: list[str] = [str(s) for s in (x.get("sector_slugs") or []) if s]
        full_text = f"{x['title']} {x['body']}"
        insts, extra_slugs = extract_instruments_and_sectors(full_text, name_to_inst, sector_name_to_slug)
        slugs = list(dict.fromkeys(mapped_slugs + extra_slugs))
        events.append(
            {
                "event_key": f"xwlb:{x['report_date']}:{x['seq']}",
                "source_type": "xwlb_policy",
                "source_id": str(x["id"]),
                "published_at": pub,
                "observed_at": pub,
                "event_role": "TRADE_SIGNAL",
                "title": str(x["title"])[:200],
                "content": str(x["body"])[:1500],
                "instruments": insts,
                "sector_slugs": slugs,
                "is_backfill": True,
                "meta": {"mood": x.get("market_mood") or "震荡"},
            }
        )

    # 3. External events (CNINFO announcements)
    for ev in extra_events or []:
        ev["event_role"] = classify_event_role(ev.get("title", ""), ev.get("content", ""))
        events.append(ev)

    upserted = db.upsert_event_facts(events)

    # Paired scoring: ACTIVE baseline + SHADOW challenger
    baseline_id = "fin-lexicon-calibrated-v1"
    shadow_id = "mengzi-shadow-calibrated-v1"

    unscored_base = db.fetch_unscored_events(baseline_id, limit=800)
    base_rows = []
    for ev in unscored_base:
        res = score_text_calibrated(ev["title"], ev["content"])
        base_rows.append(
            {
                "event_id": ev["id"],
                "model_id": baseline_id,
                "role_mode": "ACTIVE",
                "p_pos": res.p_pos,
                "p_neu": res.p_neu,
                "p_neg": res.p_neg,
                "sentiment_score": res.sentiment_score,
                "calibrated_conf": res.calibrated_conf,
                "entropy": res.entropy,
                "abstained": res.abstained,
            }
        )
    scored_base = db.save_sentiment_scores(base_rows)

    unscored_shadow = db.fetch_unscored_events(shadow_id, limit=800)
    shadow_rows = []
    for ev in unscored_shadow:
        res = score_text_shadow_fin_v2(ev["title"], ev["content"])
        shadow_rows.append(
            {
                "event_id": ev["id"],
                "model_id": shadow_id,
                "role_mode": "SHADOW",
                "p_pos": res.p_pos,
                "p_neu": res.p_neu,
                "p_neg": res.p_neg,
                "sentiment_score": res.sentiment_score,
                "calibrated_conf": res.calibrated_conf,
                "entropy": res.entropy,
                "abstained": res.abstained,
            }
        )
    scored_shadow = db.save_sentiment_scores(shadow_rows)

    risk_events = sum(1 for e in events if e.get("event_role") == "RISK_ONLY")
    return {
        "eventsIngested": upserted,
        "riskOnlyEvents": risk_events,
        "scoredActive": scored_base,
        "scoredShadow": scored_shadow,
        "activeModel": baseline_id,
        "shadowModel": shadow_id,
    }


def build_point_in_time_sentiment_snapshot(
    db: QuantDatabase,
    universe_df: pd.DataFrame,
    cutoff: datetime,
    sector_name_to_slug: dict[str, str],
) -> dict[str, dict[str, float]]:
    """
    Build point-in-time `temporal-news-v2` features per instrument strictly up to `cutoff`.
    Includes exponential time decay (half-life 48h), sector policy spill-over, and RISK_ONLY veto flag.
    """
    rows = db.fetch_point_in_time_sentiment(cutoff=cutoff, lookback_days=10)
    sector_sent: dict[str, list[tuple[float, float]]] = {}
    inst_sent: dict[str, list[tuple[float, float, float, str]]] = {}
    risk_veto: set[str] = set()

    for r in rows:
        pub = r["published_at"]
        age_hours = max(0.0, (cutoff - pub).total_seconds() / 3600.0)
        decay = math.exp(-math.log(2.0) * age_hours / 48.0)
        conf = float(r["calibrated_conf"])
        score = float(r["sentiment_score"])
        abstained = bool(r["abstained"])
        role = str(r["event_role"])

        for inst in r.get("instruments") or []:
            if role == "RISK_ONLY" and age_hours <= 72.0:
                risk_veto.add(inst)
            elif not abstained:
                inst_sent.setdefault(inst, []).append((score, decay * conf, float(r["entropy"]), str(r["source_type"])))

        if role != "RISK_ONLY" and not abstained:
            for slug in r.get("sector_slugs") or []:
                sector_sent.setdefault(slug, []).append((score, decay * conf))

    snapshot: dict[str, dict[str, float]] = {}
    for row in universe_df.itertuples(index=False):
        inst = str(row.instrument)
        sec_slug = sector_name_to_slug.get(str(getattr(row, "sector", "")), "")
        ev_list = inst_sent.get(inst, [])
        sec_list = sector_sent.get(sec_slug, [])

        if ev_list:
            w_sum = sum(w for _, w, _, _ in ev_list)
            sent_mean = sum(s * w for s, w, _, _ in ev_list) / max(w_sum, 1e-6)
            conf_mean = sum(w for _, w, _, _ in ev_list) / len(ev_list)
            ent_mean = sum(e for _, _, e, _ in ev_list) / len(ev_list)
            ev_count = float(len(ev_list))
            has_news = 1.0
        else:
            sent_mean = 0.0
            conf_mean = 0.0
            ent_mean = 1.0
            ev_count = 0.0
            has_news = 0.0

        if sec_list:
            sw = sum(w for _, w in sec_list)
            sec_mean = sum(s * w for s, w in sec_list) / max(sw, 1e-6)
            sec_count = float(len(sec_list))
        else:
            sec_mean = 0.0
            sec_count = 0.0

        blended = 0.65 * sent_mean + 0.35 * sec_mean if has_news else sec_mean * 0.6
        snapshot[inst] = {
            "sent_score": round(blended, 4),
            "sent_stock_raw": round(sent_mean, 4),
            "sent_sector_raw": round(sec_mean, 4),
            "sent_conf": round(conf_mean, 4),
            "sent_entropy": round(ent_mean, 4),
            "sent_event_count": ev_count,
            "sent_sector_count": sec_count,
            "sent_has_news": has_news,
            "risk_only_veto": 1.0 if inst in risk_veto else 0.0,
        }
    return snapshot
