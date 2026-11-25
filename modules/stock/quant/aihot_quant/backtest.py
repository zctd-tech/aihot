from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from aihot_quant.config import QuantConfig, normalize_instrument


@dataclass
class SimPosition:
    instrument: str
    quantity: int
    buy_date: date
    buy_price: float
    buy_notional: float
    buy_fee: float
    entry_rank: int
    rank_grace_used: bool = False


def calc_trade_fee(
    notional: float,
    side: str,
    cfg: QuantConfig,
) -> float:
    commission = max(cfg.min_commission, notional * cfg.commission_rate)
    transfer = notional * cfg.transfer_fee_rate
    stamp = notional * cfg.stamp_tax_rate if side == "SELL" else 0.0
    return round(commission + transfer + stamp, 4)


def run_t1_portfolio_backtest(
    cfg: QuantConfig,
    daily_df: pd.DataFrame,
    predictions_df: pd.DataFrame,
    *,
    model_id: str = "ENSEMBLE_FUSION",
    strategy_name: str = "T1_MultiSlot_Rank5_Grace1_Max5d",
    initial_cash: float | None = None,
    max_positions: int | None = None,
    exit_position: int | None = None,
    exit_fallback_position: int | None = None,
    rank_grace_days: int | None = None,
    max_holding_days: int | None = None,
) -> dict[str, Any]:
    """
    A-share realistic T+1 portfolio backtester with:
      - Dual Gross (research alpha) & Net (real commission/stamp tax/transfer fee) accounting
      - Multi-position allocation (default 3 slots, 100-share lots)
      - Limit-up/down lock rejection, recent limit-down filter, sold-same-day lock
      - Rank retention + grace zone + max holding days forced exit
    """
    cash_init = float(initial_cash or cfg.initial_cash)
    slots = int(max_positions or cfg.max_positions)
    exit_pos = int(exit_position or cfg.exit_position)
    fallback_pos = int(exit_fallback_position or cfg.exit_fallback_position)
    grace = cfg.rank_grace_days if rank_grace_days is None else int(rank_grace_days)
    max_hold = int(max_holding_days or cfg.max_holding_days)

    pred = predictions_df.dropna(subset=["score"]).copy()
    pred["trade_date"] = pd.to_datetime(pred["trade_date"])
    if cfg.allowed_prefixes:
        pred = pred[pred["instrument"].str.startswith(cfg.allowed_prefixes)]

    daily = daily_df.copy()
    daily["trade_date"] = pd.to_datetime(daily["trade_date"])
    daily_lookup: dict[tuple[pd.Timestamp, str], dict[str, Any]] = {}
    for row in daily.itertuples(index=False):
        daily_lookup[(pd.Timestamp(row.trade_date), str(row.instrument))] = {
            "vwap": float(row.vwap),
            "close": float(row.close),
            "limit_up_locked": bool(getattr(row, "is_limit_up_locked", False)),
            "limit_down_locked": bool(getattr(row, "is_limit_down_locked", False)),
            "recent_ld": int(getattr(row, "recent_limit_downs_10d", 0)),
            "is_st": bool(getattr(row, "is_st", False)),
        }

    calendar = sorted(daily["trade_date"].unique())
    pred_dates = sorted(pred["trade_date"].unique())
    if len(pred_dates) < 3:
        raise ValueError("Not enough prediction dates for backtest")

    ranked_by_day: dict[pd.Timestamp, list[str]] = {}
    for d, grp in pred.groupby("trade_date", sort=True):
        ranked_by_day[pd.Timestamp(d)] = list(grp.sort_values("score", ascending=False)["instrument"].astype(str))

    start_idx = calendar.index(pred_dates[0])
    sim_dates = calendar[start_idx:]

    cash_net = cash_init
    positions: dict[str, SimPosition] = {}
    trades: list[dict[str, Any]] = []
    equity_curve: list[dict[str, Any]] = []
    realized_gross = 0.0
    realized_net = 0.0

    for i in range(1, len(sim_dates)):
        prev_ts = pd.Timestamp(sim_dates[i - 1])
        cur_ts = pd.Timestamp(sim_dates[i])
        cur_date = cur_ts.date()
        candidates = ranked_by_day.get(prev_ts, [])
        rank_map = {inst: r for r, inst in enumerate(candidates, start=1)}
        sold_today: set[str] = set()

        # 1. Morning T+1 Sell check
        for inst in list(positions.keys()):
            pos = positions[inst]
            if cur_date <= pos.buy_date:
                continue
            hold_days = sum(1 for d in calendar if pos.buy_date < pd.Timestamp(d).date() <= cur_date)
            cur_rank = rank_map.get(inst)
            keep = False
            if hold_days < max_hold and cur_rank is not None:
                if cur_rank <= exit_pos:
                    pos.rank_grace_used = False
                    keep = True
                elif cur_rank <= fallback_pos and grace > 0 and not pos.rank_grace_used:
                    pos.rank_grace_used = True
                    keep = True
            if keep:
                continue

            bar = daily_lookup.get((cur_ts, inst))
            if bar is None or bar["limit_down_locked"] or bar["vwap"] <= 0:
                continue
            sell_px = bar["vwap"] * (1.0 - cfg.slippage_bps / 10_000.0)
            sell_amt = sell_px * pos.quantity
            sell_fee = calc_trade_fee(sell_amt, "SELL", cfg)
            gross_pnl = sell_amt - pos.buy_notional
            net_pnl = gross_pnl - pos.buy_fee - sell_fee
            realized_gross += gross_pnl
            realized_net += net_pnl
            cash_net += sell_amt - sell_fee
            trades.append(
                {
                    "instrument": inst,
                    "buyDate": pos.buy_date.isoformat(),
                    "sellDate": cur_date.isoformat(),
                    "quantity": pos.quantity,
                    "buyPrice": round(pos.buy_price, 4),
                    "sellPrice": round(sell_px, 4),
                    "grossProfit": round(gross_pnl, 2),
                    "netProfit": round(net_pnl, 2),
                    "grossReturn": round(gross_pnl / max(pos.buy_notional, 1e-6), 5),
                    "netReturn": round(net_pnl / max(pos.buy_notional + pos.buy_fee, 1e-6), 5),
                    "holdingDays": hold_days,
                    "exitReason": "MAX_HOLDING_DAYS" if hold_days >= max_hold else "RANK_EXIT",
                }
            )
            sold_today.add(inst)
            del positions[inst]

        # 2. Afternoon Buy check (fill open slots up to max_positions)
        if i < len(sim_dates) - 1 and candidates:
            open_slots = slots - len(positions)
            if open_slots > 0 and cash_net > 500.0:
                per_slot_budget = cash_net / open_slots
                for rank_idx, inst in enumerate(candidates, start=1):
                    if len(positions) >= slots:
                        break
                    if inst in positions or inst in sold_today:
                        continue
                    bar = daily_lookup.get((cur_ts, inst))
                    if bar is None or bar["limit_up_locked"] or bar["is_st"]:
                        continue
                    if bar["recent_ld"] > cfg.max_recent_limit_downs:
                        continue
                    buy_px = bar["vwap"] * (1.0 + cfg.slippage_bps / 10_000.0)
                    if not (cfg.min_price <= buy_px <= cfg.max_price):
                        continue
                    budget = min(per_slot_budget, cash_net)
                    lots = int(budget // (buy_px * 100.0))
                    qty = lots * 100
                    while qty > 0:
                        notional = buy_px * qty
                        fee = calc_trade_fee(notional, "BUY", cfg)
                        if notional + fee <= cash_net:
                            break
                        qty -= 100
                    if qty <= 0:
                        continue
                    notional = buy_px * qty
                    fee = calc_trade_fee(notional, "BUY", cfg)
                    cash_net -= notional + fee
                    positions[inst] = SimPosition(
                        instrument=inst,
                        quantity=qty,
                        buy_date=cur_date,
                        buy_price=buy_px,
                        buy_notional=notional,
                        buy_fee=fee,
                        entry_rank=rank_idx,
                    )

        # Daily equity snapshot
        mv = 0.0
        for inst, pos in positions.items():
            bar = daily_lookup.get((cur_ts, inst))
            px = bar["close"] if bar else pos.buy_price
            mv += px * pos.quantity
        equity_curve.append(
            {
                "date": cur_date.isoformat(),
                "equity": round(cash_net + mv, 2),
                "realizedGrossEquity": round(cash_init + realized_gross, 2),
                "realizedNetEquity": round(cash_init + realized_net, 2),
                "positions": len(positions),
            }
        )

    eq_vals = np.array([row["realizedGrossEquity"] for row in equity_curve] or [cash_init], dtype=float)
    peaks = np.maximum.accumulate(eq_vals)
    dd_series = (peaks - eq_vals) / np.maximum(peaks, 1e-6)
    max_dd = float(dd_series.max()) if len(dd_series) else 0.0

    closed = len(trades)
    wins = sum(1 for t in trades if t["grossProfit"] > 0)
    win_rate = wins / closed if closed > 0 else 0.0
    avg_hold = float(np.mean([t["holdingDays"] for t in trades])) if trades else 0.0

    # Cross-sectional RankIC on test period
    daily_rics = []
    if "label" in pred.columns:
        for _, grp in pred.dropna(subset=["score", "label"]).groupby("trade_date"):
            if len(grp) >= 5 and grp["score"].nunique() >= 2 and grp["label"].nunique() >= 2:
                daily_rics.append(float(grp["score"].corr(grp["label"], method="spearman")))
    rank_ic = float(np.nanmean(daily_rics)) if daily_rics else 0.0

    sig_key = json.dumps(
        {
            "modelId": model_id,
            "strategy": strategy_name,
            "cash": cash_init,
            "slots": slots,
            "exit": exit_pos,
            "fallback": fallback_pos,
            "grace": grace,
            "maxHold": max_hold,
            "start": sim_dates[0].date().isoformat(),
            "end": sim_dates[-1].date().isoformat(),
        },
        sort_keys=True,
    )
    digest = hashlib.sha256(sig_key.encode()).hexdigest()[:10]
    backtest_id = f"bt_{sim_dates[-1].date().strftime('%Y%m%d')}_{model_id.lower()}_{digest}"

    cfg.backtests_dir.mkdir(parents=True, exist_ok=True)
    bt_dir = cfg.backtests_dir / backtest_id
    bt_dir.mkdir(parents=True, exist_ok=True)
    pd.DataFrame.from_records(trades).to_parquet(bt_dir / "trades.parquet", index=False)
    pd.DataFrame.from_records(equity_curve).to_parquet(bt_dir / "daily_equity.parquet", index=False)

    return {
        "backtest_id": backtest_id,
        "source_kind": "QUANT_MODEL",
        "model_id": model_id,
        "strategy_name": strategy_name,
        "initial_cash": cash_init,
        "test_start": sim_dates[0].date().isoformat(),
        "test_end": sim_dates[-1].date().isoformat(),
        "closed_trades": closed,
        "gross_profit": round(realized_gross, 2),
        "gross_return": round(realized_gross / cash_init, 5),
        "net_profit": round(realized_net, 2),
        "net_return": round(realized_net / cash_init, 5),
        "max_drawdown": round(max_dd, 5),
        "win_rate": round(win_rate, 4),
        "rank_ic": round(rank_ic, 5),
        "avg_holding_days": round(avg_hold, 2),
        "summary": {
            "maxPositions": slots,
            "exitPosition": exit_pos,
            "exitFallbackPosition": fallback_pos,
            "rankGraceDays": grace,
            "maxHoldingDays": max_hold,
            "recentTrades": trades[-12:],
        },
        "equity_curve": equity_curve[-90:],
    }


def audit_aihot_report_picks(
    cfg: QuantConfig,
    reports: list[dict[str, Any]],
    daily_df: pd.DataFrame,
) -> dict[str, Any]:
    """
    Quantitatively verify AIHOT historical stock_reports LLM picks under realistic T+1 VWAP rules.
    Turns subjective daily report review into objective win-rate & return attribution.
    """
    daily = daily_df.copy()
    daily["trade_date"] = pd.to_datetime(daily["trade_date"])
    by_inst: dict[str, pd.DataFrame] = {
        str(inst): grp.sort_values("trade_date").reset_index(drop=True)
        for inst, grp in daily.groupby("instrument", sort=False)
    }

    pick_results: list[dict[str, Any]] = []
    for rep in reports:
        rep_date = pd.Timestamp(str(rep["report_date"]))
        slot = str(rep["slot"])
        stocks = rep.get("stocks_json") or []
        if not isinstance(stocks, list):
            continue
        for st in stocks:
            if not isinstance(st, dict) or not st.get("code"):
                continue
            try:
                inst = normalize_instrument(str(st["code"]))
            except ValueError:
                continue
            hist = by_inst.get(inst)
            if hist is None or hist.empty:
                continue
            future = hist[hist["trade_date"] > rep_date]
            if len(future) < 2:
                # Pending maturation: record latest close vs entry if 1 bar exists
                if len(future) == 1:
                    bar0 = future.iloc[0]
                    pick_results.append(
                        {
                            "reportDate": str(rep["report_date"]),
                            "slot": slot,
                            "instrument": inst,
                            "name": str(st.get("name") or inst),
                            "signalSource": str(st.get("signal_source") or ""),
                            "strength": str(st.get("strength") or ""),
                            "status": "PENDING_T1",
                            "t1Return": None,
                            "t3Return": None,
                            "entryPrice": round(float(bar0["vwap"]), 2),
                        }
                    )
                continue
            buy_px = float(future.iloc[0]["vwap"]) * (1.0 + cfg.slippage_bps / 10_000.0)
            sell1_px = float(future.iloc[1]["vwap"]) * (1.0 - cfg.slippage_bps / 10_000.0)
            t1_ret = (sell1_px / buy_px - 1.0) if buy_px > 0 else 0.0
            t3_ret = None
            if len(future) >= 4:
                sell3_px = float(future.iloc[3]["vwap"]) * (1.0 - cfg.slippage_bps / 10_000.0)
                t3_ret = (sell3_px / buy_px - 1.0) if buy_px > 0 else 0.0
            pick_results.append(
                {
                    "reportDate": str(rep["report_date"]),
                    "slot": slot,
                    "instrument": inst,
                    "name": str(st.get("name") or inst),
                    "signalSource": str(st.get("signal_source") or ""),
                    "strength": str(st.get("strength") or ""),
                    "status": "REALIZED",
                    "t1Return": round(t1_ret, 5),
                    "t3Return": round(t3_ret, 5) if t3_ret is not None else None,
                    "entryPrice": round(buy_px, 2),
                    "exitPrice": round(sell1_px, 2),
                }
            )

    matured = [p for p in pick_results if p["status"] == "REALIZED" and p["t1Return"] is not None]
    wins = sum(1 for p in matured if p["t1Return"] > 0)
    win_rate = wins / len(matured) if matured else 0.0
    avg_t1 = float(np.mean([p["t1Return"] for p in matured])) if matured else 0.0
    cum_gross = float(np.prod([1.0 + p["t1Return"] for p in matured]) - 1.0) if matured else 0.0

    # Breakdown by signal_source
    by_signal: dict[str, dict[str, Any]] = {}
    for p in matured:
        src = p["signalSource"] or "未分类"
        bucket = by_signal.setdefault(src, {"count": 0, "wins": 0, "returns": []})
        bucket["count"] += 1
        if p["t1Return"] > 0:
            bucket["wins"] += 1
        bucket["returns"].append(p["t1Return"])
    signal_stats = {
        k: {
            "count": v["count"],
            "winRate": round(v["wins"] / max(v["count"], 1), 4),
            "avgT1Return": round(float(np.mean(v["returns"])), 5),
        }
        for k, v in by_signal.items()
    }

    dates = sorted({str(r["report_date"]) for r in reports})
    return {
        "backtest_id": "aihot_reports_t1_audit_latest",
        "source_kind": "AIHOT_REPORT",
        "model_id": "AIHOT_LLM_PICKS",
        "strategy_name": "AIHOT 历史时段研报选股 T+1 实证验真",
        "initial_cash": cfg.initial_cash,
        "test_start": dates[0] if dates else None,
        "test_end": dates[-1] if dates else None,
        "closed_trades": len(matured),
        "gross_profit": round(cfg.initial_cash * cum_gross, 2),
        "gross_return": round(cum_gross, 5),
        "net_profit": round(cfg.initial_cash * (cum_gross - len(matured) * 0.0012), 2),
        "net_return": round(cum_gross - len(matured) * 0.0012, 5),
        "max_drawdown": 0.0,
        "win_rate": round(win_rate, 4),
        "rank_ic": 0.0,
        "avg_holding_days": 1.0,
        "summary": {
            "totalPicksTracked": len(pick_results),
            "maturedCount": len(matured),
            "pendingCount": len(pick_results) - len(matured),
            "avgT1Return": round(avg_t1, 5),
            "bySignalSource": signal_stats,
            "picks": pick_results[-30:],
        },
        "equity_curve": [],
    }
