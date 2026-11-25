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
    pred = predict_latest_cross_section(cfg, panel, uni_df)
    assert len(pred["rows"]) == 14
    assert pred["rows"][0]["rank"] == 1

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
