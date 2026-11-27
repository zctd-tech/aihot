from __future__ import annotations

from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from aihot_quant.backtest import calc_trade_fee, run_t1_portfolio_backtest
from aihot_quant.config import QuantConfig, normalize_instrument
from aihot_quant.execution import select_execution_price
from aihot_quant.features import build_feature_panel, compute_purged_split
from aihot_quant.market import FiveLevelQuote
from aihot_quant.models import predict_latest_cross_section, train_and_evaluate_model_suite
from aihot_quant.sentiment import classify_event_role, score_text_calibrated, score_text_shadow_fin_v2


def _make_synthetic_daily(n_stocks: int = 14, n_days: int = 90) -> tuple[pd.DataFrame, pd.DataFrame]:
    rng = np.random.default_rng(42)
    start = date(2026, 6, 1)
    dates = []
    cur = start
    while len(dates) < n_days:
        if cur.weekday() < 5:
            dates.append(cur)
        cur += timedelta(days=1)

    rows = []
    uni_rows = []
    for i in range(n_stocks):
        inst = f"SH600{100 + i:03d}"
        price = 10.0 + i * 2.5
        uni_rows.append(
            {
                "instrument": inst,
                "code": inst[2:],
                "name": f"测试股{i}",
                "sector": "半导体" if i % 2 == 0 else "电力",
                "last_price": price,
                "mcap_yi": 200.0 + i * 20,
                "is_st": False,
                "is_stale": False,
            }
        )
        prev = price
        for d in dates:
            ret = float(rng.normal(0.0008, 0.02))
            close = max(2.5, round(prev * (1.0 + ret), 2))
            open_p = round(prev * (1.0 + float(rng.normal(0.0, 0.006))), 2)
            high = round(max(open_p, close) * 1.015, 2)
            low = round(min(open_p, close) * 0.985, 2)
            vol = float(rng.integers(500_000, 5_000_000))
            vwap = round((open_p + high + low + close) / 4.0, 2)
            rows.append(
                {
                    "trade_date": pd.Timestamp(d),
                    "instrument": inst,
                    "open": open_p,
                    "close": close,
                    "high": high,
                    "low": low,
                    "volume": vol,
                    "amount": vol * vwap,
                    "preclose": prev,
                    "pct_chg": close / prev - 1.0,
                    "vwap": vwap,
                    "is_limit_up_locked": False,
                    "is_limit_down_locked": False,
                    "hit_limit_down": False,
                    "recent_limit_downs_10d": 0,
                    "turnover_rate": 2.5,
                    "signed_log_pe": 3.0,
                    "signed_log_pb": 1.2,
                    "log_mcap": 5.5,
                    "is_st": False,
                }
            )
            prev = close
    return pd.DataFrame.from_records(rows), pd.DataFrame.from_records(uni_rows)


def test_normalize_and_sentiment_risk_only_separation():
    assert normalize_instrument("600519") == "SH600519"
    assert normalize_instrument("000001") == "SZ000001"
    assert normalize_instrument("920001") == "BJ920001"

    assert classify_event_role("公司收到证监会立案调查通知书", "涉嫌信息披露违法") == "RISK_ONLY"
    assert classify_event_role("中标重大算力合同", "业绩超预期增长") == "TRADE_SIGNAL"

    pos = score_text_calibrated("业绩超预期预增", "公司中标重大合同并启动回购")
    neg = score_text_calibrated("证监会立案调查", "公司面临退市风险警示与大额商誉减值")
    assert pos.sentiment_score > 0.25
    assert neg.sentiment_score < -0.35
    assert neg.event_role == "RISK_ONLY"
    assert 0.0 <= pos.entropy <= 1.0
    shadow = score_text_shadow_fin_v2("证监会立案调查", "业绩暴雷")
    assert shadow.p_neg > 0.5


def test_purged_split_eliminates_t1_leakage():
    dates = [date(2026, 1, 1) + timedelta(days=i) for i in range(100)]
    split = compute_purged_split(dates, ratios=(70, 15, 15), label_horizon=1)
    assert (split.valid_start - split.train_end).days >= 3
    assert (split.test_start - split.valid_end).days >= 3
    assert split.purge_days == 2


def test_end_to_end_lightgbm_xgboost_lstm_and_t1_backtest(tmp_path: Path):
    daily_df, uni_df = _make_synthetic_daily(n_stocks=14, n_days=90)
    cfg = QuantConfig(
        database_url="postgres://unused",
        data_root=tmp_path,
        execution_mode="paper",
        account_key="paper:test",
        initial_cash=100_000.0,
        max_positions=3,
        single_stock_max_weight=0.35,
        sector_max_weight=0.50,
        allowed_prefixes=("SH60", "SZ00"),
        min_price=2.0,
        max_price=500.0,
        commission_rate=0.00025,
        min_commission=5.0,
        stamp_tax_rate=0.0005,
        transfer_fee_rate=0.00001,
        slippage_bps=10.0,
        exit_position=5,
        exit_fallback_position=20,
        rank_grace_days=1,
        max_holding_days=5,
        limit_down_lookback_days=10,
        max_recent_limit_downs=2,
        data_quality_min_ratio=0.85,
        lstm_seq_len=12,
        lstm_epochs=2,
        model_eval_window=6,
        model_min_positive_ratio=0.55,
        model_max_drawdown=0.12,
        kill_switch_drawdown=0.08,
    )
    panel = build_feature_panel(daily_df)
    trained = train_and_evaluate_model_suite(cfg, panel)
    assert set(trained["models"].keys()) == {
        "L1_daily_LightGBM",
        "L2_multimodal_XGBoost",
        "L2_seq_RankingLSTM",
        "ENSEMBLE_FUSION",
    }
    # Inject real CYQ values on panel (simulating derived_daily) while uni_df lacks cyq_* columns
    panel["cyq_profit_ratio"] = 0.8123
    panel["cyq_avg_cost"] = 18.45
    panel["cyq_concentration_90"] = 0.095
    panel["cyq_peak_price"] = 18.20
    pred = predict_latest_cross_section(cfg, panel, uni_df)
    assert len(pred["rows"]) == 14
    assert pred["rows"][0]["rank"] == 1
    assert pred["rows"][0]["meta"]["cyqProfitRatio"] == 0.8123
    assert pred["rows"][0]["meta"]["cyqAvgCost"] == 18.45

    test_preds = pd.read_parquet(trained["testPredictionsPath"])
    bt = run_t1_portfolio_backtest(cfg, daily_df, test_preds)
    assert bt["initial_cash"] == 100_000.0
    assert bt["backtest_id"].startswith("bt_")
    assert bt["gross_profit"] >= bt["net_profit"]


def test_fixed_time_urgency_and_fee_accounting():
    q = FiveLevelQuote(
        instrument="SH600519", name="贵州茅台", price=1500.0, last_close=1490.0,
        open_price=1495.0, high=1510.0, low=1488.0, volume_hands=10000, amount_wan=150000,
        turnover_pct=0.2, pe_ttm=25.0, pb=8.0, mcap_yi=18000.0, limit_up=1639.0, limit_down=1341.0,
        bids=(1499.0, 1498.0, 1497.0, 1496.0, 1495.0),
        bid_vols=(10, 20, 30, 40, 50),
        asks=(1501.0, 1502.0, 1503.0, 1504.0, 1505.0),
        ask_vols=(10, 20, 30, 40, 50),
        is_stale=False, is_st=False,
    )
    assert select_execution_price(q, "BUY", 0.2).price_level == "BID3"
    assert select_execution_price(q, "BUY", 0.6).price_level == "BID1"
    assert select_execution_price(q, "BUY", 0.95).price_level == "ASK1"
    assert select_execution_price(q, "SELL", 0.2).price_level == "ASK3"
    assert select_execution_price(q, "SELL", 0.95).price_level == "BID1"
    cfg = QuantConfig.from_env()
    assert calc_trade_fee(10_000.0, "BUY", cfg) >= 5.0
    assert calc_trade_fee(10_000.0, "SELL", cfg) > calc_trade_fee(10_000.0, "BUY", cfg)


def test_baostock_historical_valuation_merge_and_causal_cyq_invariants():
    from aihot_quant.market import attach_cyq_features, enrich_derived_daily

    dates = pd.date_range("2026-08-01", periods=40, freq="B")
    raw = pd.DataFrame(
        {
            "trade_date": dates,
            "instrument": "SH600519",
            "open": np.linspace(100.0, 120.0, len(dates)),
            "high": np.linspace(102.0, 123.0, len(dates)),
            "low": np.linspace(98.0, 118.0, len(dates)),
            "close": np.linspace(101.0, 121.0, len(dates)),
            "volume": np.full(len(dates), 1_000_000.0),
            "amount": np.linspace(101.0, 121.0, len(dates)) * 1_000_000.0,
        }
    )
    # Time-varying historical valuation (point-in-time, NOT a constant snapshot)
    val_hist = pd.DataFrame(
        {
            "trade_date": dates,
            "peTTM": np.linspace(18.0, 26.0, len(dates)),
            "pbMRQ": np.linspace(5.0, 7.5, len(dates)),
            "psTTM": np.linspace(8.0, 11.0, len(dates)),
            "turn": np.full(len(dates), 2.5),
            "tradestatus": np.ones(len(dates), dtype=int),
            "isST": [False] * 35 + [True] * 5,
        }
    )
    enriched = enrich_derived_daily(raw, quote=None, val_hist=val_hist)
    # Verify point-in-time valuation is NOT flat constant (no look-ahead bias)
    assert enriched["signed_log_pe"].nunique() > 10
    assert enriched["signed_log_ps"].nunique() > 10
    assert bool(enriched["is_st"].iloc[0]) is False
    assert bool(enriched["is_st"].iloc[-1]) is True

    # Verify CYQ invariants: profit_ratio in [0, 1], concentration >= 0, rising trend -> high profit_ratio
    assert (enriched["cyq_profit_ratio"] >= 0.0).all() and (enriched["cyq_profit_ratio"] <= 1.0).all()
    assert (enriched["cyq_concentration_90"] >= 0.0).all()
    assert float(enriched["cyq_profit_ratio"].iloc[-1]) > 0.75

    # Verify standalone attach_cyq_features skips suspended days cleanly
    raw_with_susp = enriched.copy()
    raw_with_susp.loc[raw_with_susp.index[-1], "tradestatus"] = 0
    re_cyq = attach_cyq_features(raw_with_susp)
    assert np.isfinite(re_cyq["cyq_profit_ratio"]).all()


def test_needs_retrain_for_contract_detects_hash_mismatch(tmp_path: Path):
    import json
    from aihot_quant.cli import needs_retrain_for_contract
    from aihot_quant.features import strategy_contract_hash

    cfg = QuantConfig.from_env()
    cfg = QuantConfig(**{**cfg.__dict__, "data_root": tmp_path})
    ens_dir = cfg.models_dir / "ENSEMBLE_FUSION"
    ens_dir.mkdir(parents=True, exist_ok=True)
    ens_path = ens_dir / "ensemble.json"

    # Missing file -> needs retrain
    assert needs_retrain_for_contract(cfg) is True

    # Outdated contractHash -> needs retrain
    ens_path.write_text(json.dumps({"contractHash": "old_hash_0000"}), encoding="utf-8")
    assert needs_retrain_for_contract(cfg) is True

    # Matching contractHash -> no retrain needed
    ens_path.write_text(json.dumps({"contractHash": strategy_contract_hash()}), encoding="utf-8")
    assert needs_retrain_for_contract(cfg) is False
