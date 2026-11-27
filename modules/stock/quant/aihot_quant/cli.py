from __future__ import annotations

import argparse
import json
import logging
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

import pandas as pd

from aihot_quant.backtest import audit_aihot_report_picks, run_t1_portfolio_backtest
from aihot_quant.config import QuantConfig, SHANGHAI_TZ, normalize_instrument
from aihot_quant.db import QuantDatabase
from aihot_quant.execution import (
    evaluate_rolling_model_health,
    execute_paper_window,
    settle_fifo_realized_trades,
)
from aihot_quant.features import build_feature_panel, strategy_contract_hash
from aihot_quant.market import ParquetMarketLake, fetch_cninfo_announcements
from aihot_quant.models import predict_latest_cross_section, train_and_evaluate_model_suite
from aihot_quant.sentiment import (
    build_point_in_time_sentiment_snapshot,
    ingest_and_score_events,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [aihot-quant] %(message)s",
    stream=sys.stderr,
)
LOGGER = logging.getLogger(__name__)


def _today_shanghai() -> date:
    return datetime.now(SHANGHAI_TZ).date()


def _next_weekday(d: date) -> date:
    nxt = d + timedelta(days=1)
    while nxt.weekday() >= 5:
        nxt += timedelta(days=1)
    return nxt


def _extra_codes_from_reports(db: QuantDatabase) -> list[tuple[str, str, str]]:
    out: list[tuple[str, str, str]] = []
    for rep in db.fetch_historical_reports(limit=60):
        for st in rep.get("stocks_json") or []:
            if isinstance(st, dict) and st.get("code"):
                out.append((str(st["code"]), str(st.get("name") or ""), str(st.get("sector") or "")))
    return out


def cmd_collect(cfg: QuantConfig, db: QuantDatabase, lookback: int = 320) -> dict[str, Any]:
    today = _today_shanghai()
    bkey = f"collect:{today.isoformat()}"
    db.start_task_run(bkey, "COLLECT_MARKET", today)
    try:
        lake = ParquetMarketLake(cfg)
        extra = _extra_codes_from_reports(db)
        res = lake.collect_universe(extra_codes=extra, lookback_bars=lookback)
        db.finish_task_run(bkey, res["status"], quality=res["dataQuality"], summary=res)
        return res
    except Exception as err:
        db.finish_task_run(bkey, "FAILED", error_message=str(err))
        raise


def cmd_sentiment(cfg: QuantConfig, db: QuantDatabase) -> dict[str, Any]:
    today = _today_shanghai()
    bkey = f"sentiment:{today.isoformat()}"
    db.start_task_run(bkey, "SENTIMENT_SNAPSHOT", today)
    try:
        lake = ParquetMarketLake(cfg)
        uni = lake.read_universe()
        codes = list(uni["instrument"].astype(str)) if not uni.empty else []
        cninfo = fetch_cninfo_announcements(codes, limit=30)
        res = ingest_and_score_events(db, uni, extra_events=cninfo)
        res["cninfoFetched"] = len(cninfo)
        db.finish_task_run(bkey, "SUCCESS", summary=res)
        return res
    except Exception as err:
        db.finish_task_run(bkey, "FAILED", error_message=str(err))
        raise


def needs_retrain_for_contract(cfg: QuantConfig) -> bool:
    """Return True if the saved ensemble manifest is missing or its contractHash differs from current features."""
    ens_path = cfg.models_dir / "ENSEMBLE_FUSION" / "ensemble.json"
    if not ens_path.is_file():
        return True
    try:
        manifest = json.loads(ens_path.read_text(encoding="utf-8"))
        saved_hash = str(manifest.get("contractHash") or "")
        return saved_hash != strategy_contract_hash()
    except Exception:
        return True


def cmd_train_and_rank(cfg: QuantConfig, db: QuantDatabase, force_train: bool = True) -> dict[str, Any]:
    today = _today_shanghai()
    bkey = f"train_rank:{today.isoformat()}"
    db.start_task_run(bkey, "TRAIN_AND_RANK", today)
    try:
        lake = ParquetMarketLake(cfg)
        daily_df = lake.read_derived_daily()
        uni_df = lake.read_universe()
        m5_df = lake.read_minute5_summary()
        sectors = {str(s["name"]): str(s["slug"]) for s in db.fetch_sectors_map()}
        cutoff = datetime.now(SHANGHAI_TZ)
        sent_snap = build_point_in_time_sentiment_snapshot(db, uni_df, cutoff, sectors)

        panel = build_feature_panel(daily_df, minute5_df=m5_df, sentiment_snapshot=sent_snap)

        version_ids: dict[str, int] = {}
        train_out: dict[str, Any] | None = None
        if force_train or needs_retrain_for_contract(cfg):
            train_out = train_and_evaluate_model_suite(cfg, panel)
            for mid, info in train_out["models"].items():
                role = "ACTIVE" if mid == "ENSEMBLE_FUSION" or float(info.get("ensembleWeight", 0.0)) > 0 else "SHADOW"
                vid = db.register_model_version(
                    model_id=mid,
                    artifact_hash=info["artifactHash"],
                    algorithm=info["algorithm"],
                    feature_set=info["featureSet"],
                    role_mode=role,
                    ensemble_weight=float(info.get("ensembleWeight", 0.0)),
                    contract_hash=info["contractHash"],
                    artifact_path=info["artifactPath"],
                    metrics=info["metrics"],
                )
                version_ids[mid] = vid

        ens_vid = version_ids.get("ENSEMBLE_FUSION")
        if ens_vid is None:
            with db.connect() as conn:
                row = conn.execute(
                    "SELECT id FROM stock_model_versions WHERE model_id = 'ENSEMBLE_FUSION' ORDER BY created_at DESC LIMIT 1"
                ).fetchone()
                ens_vid = int(row["id"]) if row else 1

        pred = predict_latest_cross_section(cfg, panel, uni_df, sentiment_snapshot=sent_snap)
        pred_date = date.fromisoformat(pred["predictionDate"])
        exec_date = _next_weekday(pred_date)
        saved_ranks = db.save_prediction_ranks(
            model_version_id=ens_vid,
            model_id="ENSEMBLE_FUSION",
            prediction_date=pred_date,
            execution_date=exec_date,
            rows=pred["rows"],
        )

        # Run backtest matrix on out-of-sample test predictions
        bt_results: list[dict[str, Any]] = []
        test_pred_path = cfg.models_dir / "ENSEMBLE_FUSION" / "test_predictions.parquet"
        if test_pred_path.is_file():
            test_preds = pd.read_parquet(test_pred_path)
            configs = [
                ("10万·3仓均衡·Rank5退出", cfg.initial_cash, cfg.max_positions, 5, 20, 1, 5),
                ("2万·单票集中·Rank5退出(7日)", 20_000.0, 1, 5, 20, 1, 7),
            ]
            for name, cash, slots, ex, fb, gr, mh in configs:
                bt = run_t1_portfolio_backtest(
                    cfg,
                    daily_df,
                    test_preds,
                    model_id="ENSEMBLE_FUSION",
                    strategy_name=name,
                    initial_cash=cash,
                    max_positions=slots,
                    exit_position=ex,
                    exit_fallback_position=fb,
                    rank_grace_days=gr,
                    max_holding_days=mh,
                )
                bt["model_version_id"] = ens_vid
                db.save_backtest_run(bt)
                bt_results.append(
                    {
                        "backtestId": bt["backtest_id"],
                        "strategy": name,
                        "grossReturn": bt["gross_return"],
                        "netReturn": bt["net_return"],
                        "maxDrawdown": bt["max_drawdown"],
                        "winRate": bt["win_rate"],
                        "rankIc": bt["rank_ic"],
                    }
                )

        # Audit historical AIHOT LLM report picks
        reports = db.fetch_historical_reports(limit=60)
        audit_bt = audit_aihot_report_picks(cfg, reports, daily_df)
        db.save_backtest_run(audit_bt)

        # Rolling model health review
        ens_ric = float(train_out["models"]["ENSEMBLE_FUSION"]["metrics"].get("rankIcMean", 0.0)) if train_out else None
        review = evaluate_rolling_model_health(cfg, db, "ENSEMBLE_FUSION", today, latest_rank_ic=ens_ric)

        summary = {
            "predictionDate": pred["predictionDate"],
            "executionDate": exec_date.isoformat(),
            "rankedCount": saved_ranks,
            "top5": [
                {
                    "rank": r["rank"],
                    "instrument": r["instrument"],
                    "name": r["stock_name"],
                    "score": r["score"],
                    "expectedReturn": r["expected_return"],
                    "downsideQ10": r["downside_quantile"],
                    "sentiment": r["sentiment_score"],
                }
                for r in pred["rows"][:5]
            ],
            "weights": pred["weights"],
            "backtests": bt_results,
            "aihotReportAudit": {
                "tracked": audit_bt["summary"]["totalPicksTracked"],
                "matured": audit_bt["closed_trades"],
                "winRate": audit_bt["win_rate"],
                "avgT1Return": audit_bt["summary"]["avgT1Return"],
            },
            "reviewDecision": review["decision"],
        }
        db.finish_task_run(bkey, "SUCCESS", summary=summary)
        return summary
    except Exception as err:
        db.finish_task_run(bkey, "FAILED", error_message=str(err))
        raise


def cmd_execute(cfg: QuantConfig, db: QuantDatabase, side: str, plan_id: str | None = None, plan_items_json: str | None = None) -> dict[str, Any]:
    today = _today_shanghai()
    bkey = f"exec:{side.lower()}:{today.isoformat()}"
    db.start_task_run(bkey, f"EXEC_{side.upper()}", today)
    try:
        items = json.loads(plan_items_json) if plan_items_json else None
        res = execute_paper_window(cfg, db, side.upper(), today, plan_id=plan_id, plan_items=items)
        settlement = settle_fifo_realized_trades(db, cfg.account_key)
        res["settlement"] = settlement
        db.finish_task_run(bkey, "SUCCESS", summary=res)
        return res
    except Exception as err:
        db.finish_task_run(bkey, "FAILED", error_message=str(err))
        raise


def cmd_settle_and_review(cfg: QuantConfig, db: QuantDatabase) -> dict[str, Any]:
    today = _today_shanghai()
    db.ensure_trading_account(cfg)
    settlement = settle_fifo_realized_trades(db, cfg.account_key)
    review = evaluate_rolling_model_health(cfg, db, "ENSEMBLE_FUSION", today)
    return {"date": today.isoformat(), "settlement": settlement, "review": review}


def cmd_daily_pipeline(cfg: QuantConfig, db: QuantDatabase, force_train: bool = True) -> dict[str, Any]:
    db.ensure_trading_account(cfg)
    col = cmd_collect(cfg, db)
    sent = cmd_sentiment(cfg, db)
    tr = cmd_train_and_rank(cfg, db, force_train=force_train)
    stl = cmd_settle_and_review(cfg, db)
    return {"collect": col, "sentiment": sent, "trainAndRank": tr, "postTrade": stl}


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="aihot-quant", description="AIHOT Stock Quant & Execution CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_col = sub.add_parser("collect")
    p_col.add_argument("--lookback", type=int, default=320)

    sub.add_parser("sentiment")

    p_tr = sub.add_parser("train-rank")
    p_tr.add_argument("--force-train", action="store_true", default=False)

    p_dp = sub.add_parser("daily-pipeline")
    p_dp.add_argument("--force-train", action="store_true", default=False)

    p_ex = sub.add_parser("execute")
    p_ex.add_argument("--side", choices=["BUY", "SELL"], required=True)
    p_ex.add_argument("--plan-id", default=None)
    p_ex.add_argument("--plan-items", default=None)

    sub.add_parser("settle-review")

    args = parser.parse_args(argv)
    cfg = QuantConfig.from_env()
    db = QuantDatabase(cfg.database_url)

    if args.command == "collect":
        out = cmd_collect(cfg, db, lookback=args.lookback)
    elif args.command == "sentiment":
        out = cmd_sentiment(cfg, db)
    elif args.command == "train-rank":
        out = cmd_train_and_rank(cfg, db, force_train=args.force_train)
    elif args.command == "daily-pipeline":
        out = cmd_daily_pipeline(cfg, db, force_train=args.force_train)
    elif args.command == "execute":
        out = cmd_execute(cfg, db, side=args.side, plan_id=args.plan_id, plan_items_json=args.plan_items)
    elif args.command == "settle-review":
        out = cmd_settle_and_review(cfg, db)
    else:
        raise SystemExit(2)

    print(json.dumps(out, ensure_ascii=False, default=str))


if __name__ == "__main__":
    main()
