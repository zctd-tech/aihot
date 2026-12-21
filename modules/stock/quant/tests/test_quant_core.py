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


def test_execution_guardrails_and_plan_hold_retention():
    from aihot_quant.execution import evaluate_buy_account_guardrails, should_retain_position

    # Low cash cushion (< 15%) blocks new BUY
    code, _, _ = evaluate_buy_account_guardrails(
        available_cash=11907.42,
        total_market_value=90565.0,
        recent_trades=[],
    )
    assert code == "CASH_CUSHION_BELOW_FLOOR"

    # Fee > gross profit (>= 3 closed trades) blocks new BUY
    code_fee, _, _ = evaluate_buy_account_guardrails(
        available_cash=50000.0,
        total_market_value=50000.0,
        recent_trades=[
            {"gross_profit": 10.0, "buy_fee": 20.0, "sell_fee": 25.0},
            {"gross_profit": 5.0, "buy_fee": 20.0, "sell_fee": 25.0},
            {"gross_profit": 0.0, "buy_fee": 20.0, "sell_fee": 25.0},
        ],
    )
    assert code_fee == "FEE_TO_GROSS_THROTTLE"

    # Explicit HOLD retains even when rank slipped past exit_position or hold_days >= max_holding_days
    retain, reason = should_retain_position(
        plan_action="HOLD",
        has_plan_items=True,
        hold_days=8,
        max_holding_days=5,
        cur_rank=18,
        exit_position=5,
        pnl_pct=0.01,
        risk_only_veto=False,
    )
    assert retain is True
    assert reason == "PLAN_HOLD_RETAINED"

    # Hard stop-loss (-7%) overrides explicit HOLD
    retain_sl, reason_sl = should_retain_position(
        plan_action="HOLD",
        has_plan_items=True,
        hold_days=2,
        max_holding_days=5,
        cur_rank=3,
        exit_position=5,
        pnl_pct=-0.08,
        risk_only_veto=False,
    )
    assert retain_sl is False
    assert reason_sl == "HARD_STOP_LOSS"


def test_paper_order_replays_without_changing_cash_or_positions_twice(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from dataclasses import replace
    import os
    from urllib.parse import urlparse
    from uuid import uuid4

    import pytest

    from aihot_quant.db import QuantDatabase
    from aihot_quant.execution import PaperBrokerClient

    dsn = os.environ.get("AIHOT_PAPER_TEST_DATABASE_URL")
    if not dsn:
        pytest.skip("requires a migrated throwaway database")
    assert urlparse(dsn).path.endswith(("_test", "_ci"))
    monkeypatch.setenv("DATABASE_URL", dsn)
    account = f"paper:test:{uuid4().hex}"
    db = QuantDatabase(dsn)
    cfg = replace(QuantConfig.from_env(), account_key=account, initial_cash=100_000)
    db.ensure_trading_account(cfg)
    broker = PaperBrokerClient(cfg, db)
    quote = FiveLevelQuote(
        instrument="SH600519", name="测试股", price=10.0, last_close=10.0,
        open_price=10.0, high=10.1, low=9.9, volume_hands=10_000, amount_wan=100,
        turnover_pct=0.2, pe_ttm=25.0, pb=8.0, mcap_yi=10.0, limit_up=11.0, limit_down=9.0,
        bids=(10.0,) * 5, bid_vols=(100,) * 5, asks=(10.0,) * 5, ask_vols=(100,) * 5,
        is_stale=False, is_st=False,
    )
    monkeypatch.setattr(broker, "get_five_level_quote", lambda _instrument: quote)

    def submit_twice(side, day):
        def submit():
            return broker.submit_limit_order(
                client_order_id=f"{account}:{side}", plan_id="fixture", business_date=day,
                instrument=quote.instrument, side=side, quantity=100, price=10.0,
                urgency_stage="NORMAL", price_level="BID1", model_version_id=None, prediction_date=None,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(submit)
            second = pool.submit(submit)
            orders = [first.result(), second.result()]
        assert {order["status"] for order in orders} == {"FILLED"}
        assert orders[0]["broker_order_id"] == orders[1]["broker_order_id"]

    try:
        buy_date = date(2026, 11, 19)
        sell_date = date(2026, 11, 20)
        submit_twice("BUY", buy_date)
        [position] = db.fetch_positions(account)
        assert position["quantity"] == 100
        assert position["available_quantity"] == 0
        buy_cash = 100_000 - 1000 - calc_trade_fee(1000, "BUY", cfg)
        assert db.ensure_trading_account(cfg)["available_cash"] == pytest.approx(buy_cash)

        db.unlock_t1_positions(account, sell_date)
        submit_twice("SELL", sell_date)
        assert db.fetch_positions(account) == []
        expected_cash = buy_cash + 1000 - calc_trade_fee(1000, "SELL", cfg)
        assert db.ensure_trading_account(cfg)["available_cash"] == pytest.approx(expected_cash)
        assert len(db.fetch_filled_orders(account)) == 2
    finally:
        with db.connect() as conn:
            conn.execute("DELETE FROM stock_order_attempts WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_trading_accounts WHERE account_key = %s", (account,))


def test_paper_order_rejected_can_retry_same_day_and_cash_precision_holds(monkeypatch):
    from dataclasses import replace
    import os
    from urllib.parse import urlparse
    from uuid import uuid4

    import pytest

    from aihot_quant.db import QuantDatabase
    from aihot_quant.execution import PaperBrokerClient

    dsn = os.environ.get("AIHOT_PAPER_TEST_DATABASE_URL")
    if not dsn:
        pytest.skip("requires a migrated throwaway database")
    assert urlparse(dsn).path.endswith(("_test", "_ci"))
    monkeypatch.setenv("DATABASE_URL", dsn)
    account = f"paper:retry:{uuid4().hex}"
    db = QuantDatabase(dsn)
    fee_for_1000 = calc_trade_fee(1000.0, "BUY", QuantConfig.from_env())
    # Give slightly below exact cost within 1e-7 float tolerance to test precision clamp to 0
    cfg = replace(QuantConfig.from_env(), account_key=account, initial_cash=1000.0 + fee_for_1000 - 1e-7)
    db.ensure_trading_account(cfg)
    broker = PaperBrokerClient(cfg, db)
    quote = FiveLevelQuote(
        instrument="SH600519", name="贵州茅台", price=10.0, last_close=10.0,
        open_price=10.0, high=10.1, low=9.9, volume_hands=10_000, amount_wan=100,
        turnover_pct=0.2, pe_ttm=25.0, pb=8.0, mcap_yi=10.0, limit_up=11.0, limit_down=9.0,
        bids=(10.0,) * 5, bid_vols=(100,) * 5, asks=(10.0,) * 5, ask_vols=(100,) * 5,
        is_stale=False, is_st=False,
    )

    coid = f"{account}:BUY:retry"
    try:
        # 1. Transient missing quote -> REJECTED
        monkeypatch.setattr(broker, "get_five_level_quote", lambda _instrument: None)
        rejected = broker.submit_limit_order(
            client_order_id=coid, plan_id="plan-retry-1", business_date=date(2026, 12, 4),
            instrument="SH600519", side="BUY", quantity=100, price=10.0,
            urgency_stage="NORMAL", price_level="BID1", model_version_id=None, prediction_date=None,
        )
        assert rejected["status"] == "REJECTED"
        assert rejected["error_message"] == "NO_LIVE_QUOTE"
        assert db.fetch_positions(account) == []

        # A limit below the best ask must never cross at the ask price.
        monkeypatch.setattr(broker, "get_five_level_quote", lambda _instrument: quote)
        passive = broker.submit_limit_order(
            client_order_id=coid, plan_id="plan-retry-1", business_date=date(2026, 12, 4),
            instrument="SH600519", side="BUY", quantity=100, price=9.99,
            urgency_stage="NORMAL", price_level="BID1", model_version_id=None, prediction_date=None,
        )
        assert passive["error_message"] == "LIMIT_NOT_MARKETABLE"
        assert db.fetch_positions(account) == []

        # 2. Same-day retry with live quote -> transitions to FILLED and clamps cash >= 0 without CHECK error
        monkeypatch.setattr(broker, "get_five_level_quote", lambda _instrument: quote)
        filled = broker.submit_limit_order(
            client_order_id=coid, plan_id=None, business_date=date(2026, 12, 4),
            instrument="SH600519", side="BUY", quantity=100, price=10.0,
            urgency_stage="NORMAL", price_level="BID1", model_version_id=None, prediction_date=None,
        )
        assert filled["status"] == "FILLED"
        acct_after = db.ensure_trading_account(cfg)
        assert acct_after["available_cash"] == 0.0
        [saved_attempt] = db.fetch_filled_orders(account)
        assert saved_attempt["plan_id"] == "plan-retry-1"

        # 3. Replay after FILLED -> idempotent return, no second deduction or position increase
        replayed = broker.submit_limit_order(
            client_order_id=coid, plan_id="plan-retry-1", business_date=date(2026, 12, 4),
            instrument="SH600519", side="BUY", quantity=100, price=10.0,
            urgency_stage="NORMAL", price_level="BID1", model_version_id=None, prediction_date=None,
        )
        assert replayed["status"] == "FILLED"
        assert replayed["broker_order_id"] == filled["broker_order_id"]
        [pos] = db.fetch_positions(account)
        assert pos["quantity"] == 100
    finally:
        with db.connect() as conn:
            conn.execute("DELETE FROM stock_trading_positions WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_order_attempts WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_trading_accounts WHERE account_key = %s", (account,))


def test_fetch_latest_predictions_and_execution_pin_latest_model_version(monkeypatch):
    from dataclasses import replace
    import os
    from urllib.parse import urlparse
    from uuid import uuid4

    import pytest

    from aihot_quant.db import QuantDatabase
    from aihot_quant.execution import execute_paper_window

    dsn = os.environ.get("AIHOT_PAPER_TEST_DATABASE_URL")
    if not dsn:
        pytest.skip("requires a migrated throwaway database")
    assert urlparse(dsn).path.endswith(("_test", "_ci"))
    monkeypatch.setenv("DATABASE_URL", dsn)
    db = QuantDatabase(dsn)
    tag = uuid4().hex[:8]
    test_date = date(2099, 1, 2)
    exec_date = date(2099, 1, 3)

    v_old = db.register_model_version(
        model_id="ENSEMBLE_FUSION",
        artifact_hash=f"old_{tag}",
        algorithm="ContinuousRankEnsemble",
        feature_set="test",
        role_mode="ACTIVE",
        ensemble_weight=1.0,
        contract_hash=f"c_{tag}",
        artifact_path="/tmp/old",
        metrics={},
    )
    v_new = db.register_model_version(
        model_id="ENSEMBLE_FUSION",
        artifact_hash=f"new_{tag}",
        algorithm="ContinuousRankEnsemble",
        feature_set="test",
        role_mode="ACTIVE",
        ensemble_weight=1.0,
        contract_hash=f"c_{tag}",
        artifact_path="/tmp/new",
        metrics={},
    )
    account = f"paper:mv:{tag}"
    try:
        db.save_prediction_ranks(
            model_version_id=v_old,
            model_id="ENSEMBLE_FUSION",
            prediction_date=test_date,
            execution_date=exec_date,
            rows=[
                {"instrument": "SH600519", "stock_name": "贵州茅台", "rank": 1, "score": 0.99},
                {"instrument": "SZ000333", "stock_name": "美的集团", "rank": 50, "score": 0.10},
            ],
        )
        db.save_prediction_ranks(
            model_version_id=v_new,
            model_id="ENSEMBLE_FUSION",
            prediction_date=test_date,
            execution_date=exec_date,
            rows=[
                {"instrument": "SH600519", "stock_name": "贵州茅台", "rank": 50, "score": 0.10},
                {"instrument": "SZ000333", "stock_name": "美的集团", "rank": 1, "score": 0.99},
            ],
        )
        latest = db.fetch_latest_predictions("ENSEMBLE_FUSION", limit=30)
        assert len(latest) == 2
        assert {int(r["model_version_id"]) for r in latest} == {v_new}
        assert latest[0]["instrument"] == "SZ000333"
        assert latest[0]["rank"] == 1
        assert latest[1]["instrument"] == "SH600519"
        assert latest[1]["rank"] == 50

        # Ensure execute_paper_window SELL side respects v_new (SH600519 rank=50 -> sold, SZ000333 rank=1 -> retained)
        cfg = replace(QuantConfig.from_env(), account_key=account, initial_cash=100_000, exit_position=5, max_holding_days=5)
        db.ensure_trading_account(cfg)
        with db.connect() as conn:
            conn.execute(
                """
                INSERT INTO stock_trading_positions (
                  account_key, instrument, stock_name, quantity, available_quantity, avg_cost, last_price, buy_date
                )
                VALUES
                  (%s, 'SH600519', '贵州茅台', 100, 100, 10.0, 10.0, %s),
                  (%s, 'SZ000333', '美的集团', 100, 100, 10.0, 10.0, %s)
                """,
                (account, date(2099, 1, 1), account, date(2099, 1, 1)),
            )
            conn.commit()
        monkeypatch.setattr(
            "aihot_quant.execution.PaperBrokerClient.get_five_level_quote",
            lambda _self, inst: FiveLevelQuote(
                instrument=inst, name="测试股", price=10.0, last_close=10.0,
                open_price=10.0, high=10.1, low=9.9, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.2, pe_ttm=25.0, pb=8.0, mcap_yi=10.0, limit_up=11.0, limit_down=9.0,
                bids=(10.0,) * 5, bid_vols=(100,) * 5, asks=(10.0,) * 5, ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            ),
        )
        res = execute_paper_window(cfg, db, "SELL", exec_date)
        sold = {o["instrument"] for o in res["orders"]}
        retained = {s["instrument"]: s["reason"] for s in res["skipped"]}
        assert sold == {"SH600519"}
        assert retained == {"SZ000333": "RANK_RETAINED_#1"}
    finally:
        with db.connect() as conn:
            conn.execute("DELETE FROM stock_trading_positions WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_order_attempts WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_trading_accounts WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_prediction_ranks WHERE model_version_id IN (%s, %s)", (v_old, v_new))
            conn.execute("DELETE FROM stock_model_versions WHERE id IN (%s, %s)", (v_old, v_new))


def test_fee_throttle_expires_and_star_board_uses_its_own_lot_size():
    from aihot_quant.execution import affordable_quantity, evaluate_buy_account_guardrails
    from aihot_quant.config import buy_lot_rule

    assert buy_lot_rule("SH688001") == (200, 1)
    assert buy_lot_rule("SZ300001") == (100, 100)
    poor_fills = [{"sell_date": "2026-12-04", "gross_profit": 1.0, "buy_fee": 5.0}] * 3
    context = dict(available_cash=100000, total_market_value=0, recent_trades=poor_fills)
    assert evaluate_buy_account_guardrails(**context, business_date=date(2026, 12, 7))[0] == "FEE_TO_GROSS_THROTTLE"
    assert evaluate_buy_account_guardrails(**context, business_date=date(2026, 12, 11))[0] is None
    cfg = QuantConfig.from_env()
    assert affordable_quantity(1500, 10, cfg, "SH688001") == 0
    budget = 2050 + calc_trade_fee(2050, "BUY", cfg) + 0.001
    qty = affordable_quantity(budget, 10, cfg, "SH688001")
    assert qty == 205


def test_locked_exit_keeps_loss_label_and_fusion_handles_missing_models():
    from aihot_quant.models import _blend_model_scores
    from aihot_quant.features import FEATURE_COLUMNS

    daily, _ = _make_synthetic_daily(n_stocks=3, n_days=12)
    rows = daily.index[daily.instrument == daily.instrument.iloc[0]]
    daily.loc[rows[2], "is_limit_down_locked"] = True
    daily.loc[rows[2], "close"] = daily.loc[rows[1], "close"] * 0.9
    panel = build_feature_panel(daily)
    day0 = panel[panel.instrument == daily.instrument.iloc[0]].iloc[0]
    assert abs(day0.label_raw_ret + 0.1) < 1e-5
    assert not {"sent_score", "intraday_range", "late_vol_ratio"} & set(FEATURE_COLUMNS)
    frame = pd.DataFrame({
        "trade_date": ["2026-12-04"] * 3, "score_lgb": [.1, .4, .2],
        "score_xgb": [0.0, 0.0, 0.0], "score_lstm": [np.nan, np.inf, .3],
        "lstm_exp_ret": [np.nan, np.inf, .01], "lstm_downside_q10": [np.nan, np.inf, -.05],
    })
    pred = _blend_model_scores(frame, (.4, .2, .4))
    assert np.isfinite(pred[["score", "up_prob", "expected_return", "lstm_downside_q10"]]).all().all()
    assert pred["lstm_downside_q10"].tolist() == [-.05] * 3
    assert pred.score.idxmax() == 1


def test_historical_main_board_st_limit_changes_by_session_date():
    from aihot_quant.market import enrich_derived_daily

    dates = pd.to_datetime(["2026-07-02", "2026-07-03", "2026-07-06"])
    prices = [10.0, 9.50, 9.03]
    bars = pd.DataFrame({
        "trade_date": dates, "instrument": ["SH600519"] * 3,
        "open": prices, "close": prices, "high": prices, "low": prices,
        "volume": [1000] * 3, "amount": [p * 1000 for p in prices],
    })
    history = pd.DataFrame({"trade_date": dates, "isST": [1, 1, 1],
                            "raw_preclose": [10.0, 10.0, 9.5], "tradestatus": [1, 1, 1]})
    derived = enrich_derived_daily(bars, None, history)
    assert derived.is_limit_down_locked.tolist() == [False, True, False]


def test_paper_dividend_and_bonus_credits_are_idempotent():
    import os
    from dataclasses import replace
    from urllib.parse import urlparse
    from uuid import uuid4

    import pytest

    from aihot_quant.corporate_actions import apply_paper_distributions
    from aihot_quant.db import QuantDatabase

    dsn = os.environ.get("AIHOT_PAPER_TEST_DATABASE_URL")
    if not dsn:
        pytest.skip("requires a migrated throwaway database")
    assert urlparse(dsn).path.endswith(("_test", "_ci"))
    db = QuantDatabase(dsn)
    account = f"paper:distribution:{uuid4().hex}"
    instrument = "SH600001"
    cfg = replace(QuantConfig.from_env(), account_key=account, initial_cash=100_000)
    db.ensure_trading_account(cfg)
    try:
        with db.connect() as conn:
            conn.execute(
                """INSERT INTO stock_order_attempts
                   (client_order_id, account_key, instrument, side, status, business_date, quantity,
                    filled_quantity, price, average_fill_price)
                   VALUES (%s, %s, %s, 'BUY', 'FILLED', '2026-11-11', 100, 100, 10, 10)""",
                (account + ":buy", account, instrument),
            )
            conn.execute(
                """INSERT INTO stock_trading_positions
                   (account_key, instrument, quantity, available_quantity, avg_cost, buy_date)
                   VALUES (%s, %s, 100, 100, 10, '2026-11-11')""",
                (account, instrument),
            )
        rows = {instrument: [{
            "dividOperateDate": "2026-11-17", "dividRegistDate": "2026-11-16",
            "dividPayDate": "2026-11-18", "dividStockMarketDate": "2026-11-19",
            "dividCashPsBeforeTax": ".25", "dividReserveToStockPs": ".2",
        }]}
        assert apply_paper_distributions(db, account, date(2026, 11, 17), rows) == {instrument}
        assert apply_paper_distributions(db, account, date(2026, 11, 19), rows) == set()
        assert apply_paper_distributions(db, account, date(2026, 11, 20), rows) == set()
        assert db.ensure_trading_account(cfg)["available_cash"] == 100_025
        [position] = db.fetch_positions(account)
        assert position["quantity"] == position["available_quantity"] == 120
        assert position["avg_cost"] == pytest.approx(975 / 120)
        [bonus_lot] = db.fetch_corporate_share_lots(account)
        assert bonus_lot["filled_quantity"] == 20
    finally:
        with db.connect() as conn:
            conn.execute("DELETE FROM stock_paper_corporate_actions WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_order_attempts WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_trading_accounts WHERE account_key = %s", (account,))


def test_report_audit_keeps_blocked_positions_and_marks_daily_equity(monkeypatch):
    from dataclasses import replace

    from aihot_quant.backtest import audit_aihot_report_picks

    monkeypatch.setenv("DATABASE_URL", "postgresql://localhost/test")
    cfg = replace(QuantConfig.from_env(), initial_cash=1000, slippage_bps=0,
                  commission_rate=0, min_commission=0, stamp_tax_rate=0, transfer_fee_rate=0)
    dates = pd.bdate_range("2026-11-23", periods=7)
    bars = pd.DataFrame([
        {"trade_date": day, "instrument": instrument, "open": close, "close": close,
         "is_limit_down_locked": locked, "tradestatus": status}
        for instrument, sequence in [
            ("SH600100", [(10, False, 1), (10, False, 1), (9, True, 1),
                          (9, False, 0), (8, True, 1), (8.5, False, 1), (9, False, 1)]),
            ("SH600101", [(10, False, 1)] * 7),
        ]
        for day, (close, locked, status) in zip(dates, sequence)
    ])
    reports = [
        {"report_date": "2026-11-23", "slot": slot, "stocks_json": [{"code": "600100"}]}
        for slot in ["pre", "evening"]
    ]
    reports.append({"report_date": "2026-11-24", "slot": "evening", "stocks_json": [{"code": "600101"}]})
    result = audit_aihot_report_picks(cfg, reports, bars)
    first_pick = result["summary"]["picks"][0]
    assert first_pick["exitDate"] == first_pick["t3ExitDate"] == "2026-11-30"
    assert first_pick["t1Return"] == first_pick["t3Return"] == -0.15
    assert result["max_drawdown"] == 0.2
    assert result["net_return"] == -0.15
    assert result["equity_curve"][-3]["equity"] == 800

    pending = audit_aihot_report_picks(cfg, reports[:1], bars[bars.trade_date <= dates[4]])
    assert pending["closed_trades"] == 0
    assert pending["summary"]["pendingCount"] == 1
    assert pending["summary"]["picks"][0]["t3Return"] is None
    assert pending["equity_curve"][-1]["equity"] == 800

    missing_entry = audit_aihot_report_picks(
        cfg, reports[:1], bars[~((bars.instrument == "SH600100") & (bars.trade_date == dates[1]))],
    )
    assert missing_entry["summary"]["totalPicksTracked"] == 0
    assert missing_entry["equity_curve"] == []

    # The T+1 exit can fill even when the later T+3 target is sealed.
    bars.loc[(bars.instrument == "SH600100") & (bars.trade_date == dates[2]), "is_limit_down_locked"] = False
    early_exit = audit_aihot_report_picks(cfg, reports[:1], bars)["summary"]["picks"][0]
    assert early_exit["exitDate"] == "2026-11-25"
    assert early_exit["t1Return"] == -0.1
    assert early_exit["t3ExitDate"] == "2026-11-30"
    assert early_exit["t3Return"] == -0.15


def test_tencent_bars_retry_501_and_baostock_incremental_cache(tmp_path: Path, monkeypatch):
    from dataclasses import replace
    from aihot_quant.market import ParquetMarketLake, fetch_tencent_daily_bars

    monkeypatch.setenv("DATABASE_URL", "postgresql://localhost/test")
    monkeypatch.setattr("aihot_quant.market.time.sleep", lambda _s: None)

    class _FakeResp:
        def __init__(self, status_code: int, data: dict):
            self.status_code = status_code
            self._data = data

        def raise_for_status(self):
            if self.status_code >= 400:
                import requests
                raise requests.HTTPError(f"{self.status_code} Error")

        def json(self):
            return self._data

    calls = 0

    class _FakeSession:
        def get(self, _url, **_kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                return _FakeResp(501, {})
            return _FakeResp(
                200,
                {
                    "code": 0,
                    "data": {
                        "sh600519": {
                            "qfqday": [
                                ["2026-12-07", "1500.0", "1510.0", "1515.0", "1495.0", "10000"],
                                ["2026-12-08", "1510.0", "1520.0", "1525.0", "1505.0", "12000"],
                            ]
                        }
                    },
                },
            )

    bars = fetch_tencent_daily_bars("SH600519", count=10, session=_FakeSession())  # type: ignore[arg-type]
    assert calls == 2
    assert len(bars) == 2
    assert bars["trade_date"].dt.strftime("%Y-%m-%d").tolist() == ["2026-12-07", "2026-12-08"]

    cfg = replace(QuantConfig.from_env(), data_root=tmp_path)
    lake = ParquetMarketLake(cfg)
    old_val = pd.DataFrame(
        {
            "trade_date": pd.to_datetime(["2026-12-03", "2026-12-04"]),
            "peTTM": [20.0, 20.5],
            "pbMRQ": [5.0, 5.1],
            "psTTM": [8.0, 8.1],
            "turn": [1.2, 1.3],
            "tradestatus": [1, 1],
            "isST": [False, False],
            "raw_preclose": [1480.0, 1490.0],
            "raw_open": [1485.0, 1495.0],
            "raw_high": [1495.0, 1505.0],
            "raw_low": [1478.0, 1488.0],
            "raw_close": [1490.0, 1500.0],
            "instrument": ["SH600519", "SH600519"],
        }
    )
    old_val.to_parquet(lake.baostock_val_path, index=False)
    pd.DataFrame([{"instrument": "SH600519", "ipo_date": "2001-08-27", "out_date": "", "is_delisted": False}]).to_parquet(
        lake.stock_basic_path, index=False
    )

    seen: dict[str, object] = {}

    def _fake_bs(instruments, start_date, end_date, per_instrument_start=None, known_basic=None, **_kwargs):
        seen["instruments"] = instruments
        seen["per_instrument_start"] = per_instrument_start
        seen["known_basic"] = known_basic
        return (
            {
                "SH600519": pd.DataFrame(
                    {
                        "trade_date": pd.to_datetime(["2026-12-04", "2026-12-07"]),
                        "peTTM": [20.6, 21.0],
                        "pbMRQ": [5.1, 5.2],
                        "psTTM": [8.1, 8.2],
                        "turn": [1.3, 1.4],
                        "tradestatus": [1, 1],
                        "isST": [False, False],
                        "raw_preclose": [1490.0, 1500.0],
                        "raw_open": [1495.0, 1502.0],
                        "raw_high": [1505.0, 1515.0],
                        "raw_low": [1488.0, 1495.0],
                        "raw_close": [1500.0, 1510.0],
                    }
                )
            },
            {},
        )

    monkeypatch.setattr("aihot_quant.market.fetch_baostock_universe_history", _fake_bs)
    val_map, basic_map = lake._load_or_fetch_baostock(["SH600519"], "2026-01-01", "2026-12-07")
    assert seen["instruments"] == ["SH600519"]
    assert seen["per_instrument_start"] == {"SH600519": "2026-11-29"}
    assert "SH600519" in seen["known_basic"]
    assert val_map["SH600519"]["trade_date"].dt.strftime("%Y-%m-%d").tolist() == ["2026-12-03", "2026-12-04", "2026-12-07"]
    assert float(val_map["SH600519"].loc[val_map["SH600519"]["trade_date"] == "2026-12-04", "peTTM"].iloc[0]) == 20.6
    assert basic_map["SH600519"]["ipo_date"] == "2001-08-27"


def test_intraday_windows_vary_across_session_and_trading_hours():
    from datetime import datetime
    from aihot_quant.config import SHANGHAI_TZ
    from aihot_quant.execution import compute_intraday_progress, intraday_order_window, trading_minute_of_day

    assert trading_minute_of_day(datetime(2026, 12, 15, 9, 29, tzinfo=SHANGHAI_TZ)) is None
    assert trading_minute_of_day(datetime(2026, 12, 15, 9, 30, tzinfo=SHANGHAI_TZ)) == 0
    assert trading_minute_of_day(datetime(2026, 12, 15, 11, 29, tzinfo=SHANGHAI_TZ)) == 119
    assert trading_minute_of_day(datetime(2026, 12, 15, 11, 30, tzinfo=SHANGHAI_TZ)) is None
    assert trading_minute_of_day(datetime(2026, 12, 15, 13, 0, tzinfo=SHANGHAI_TZ)) == 120
    assert trading_minute_of_day(datetime(2026, 12, 15, 14, 56, tzinfo=SHANGHAI_TZ)) == 236
    assert trading_minute_of_day(datetime(2026, 12, 15, 14, 57, tzinfo=SHANGHAI_TZ)) is None

    windows = {
        intraday_order_window(date(2026, 12, 15), f"SH600{100 + i:03d}", "BUY", f"plan-{i}")
        for i in range(10)
    }
    assert len(windows) > 1
    for start_min, end_min in windows:
        assert 5 <= start_min < end_min <= 235
        assert compute_intraday_progress(start_min - 1, start_min, end_min) is None
        assert compute_intraday_progress(start_min, start_min, end_min) == 0.0
        assert compute_intraday_progress(end_min + 5, start_min, end_min) == 1.0


def test_intraday_buy_progresses_from_deferred_to_pending_then_fills_on_dip(monkeypatch):
    from dataclasses import replace
    from datetime import datetime
    import os
    from urllib.parse import urlparse
    from uuid import uuid4
    import pytest
    from aihot_quant.config import SHANGHAI_TZ
    from aihot_quant.db import QuantDatabase
    from aihot_quant.execution import execute_paper_window, intraday_order_window

    dsn = os.environ.get("AIHOT_PAPER_TEST_DATABASE_URL")
    if not dsn:
        pytest.skip("requires a migrated throwaway database")
    assert urlparse(dsn).path.endswith(("_test", "_ci"))
    monkeypatch.setenv("DATABASE_URL", dsn)

    account = f"paper:intraday:{uuid4().hex}"
    db = QuantDatabase(dsn)
    cfg = replace(QuantConfig.from_env(), account_key=account, initial_cash=100_000.0)
    db.ensure_trading_account(cfg)

    exec_date = date(2026, 12, 15)
    inst = "SH600519"
    plan_id = f"plan-intraday-{uuid4().hex[:8]}"
    start_min, end_min = intraday_order_window(exec_date, inst, "BUY", plan_id)

    def dt_at_trading_min(t_min: int) -> datetime:
        if t_min < 120:
            return datetime(2026, 12, 15, 9 + (30 + t_min) // 60, (30 + t_min) % 60, tzinfo=SHANGHAI_TZ)
        rem = t_min - 120
        return datetime(2026, 12, 15, 13 + rem // 60, rem % 60, tzinfo=SHANGHAI_TZ)

    spread_quote = FiveLevelQuote(
        instrument=inst, name="贵州茅台", price=10.00, last_close=10.00,
        open_price=10.00, high=10.10, low=9.95, volume_hands=10_000, amount_wan=100,
        turnover_pct=0.2, pe_ttm=25.0, pb=8.0, mcap_yi=10.0, limit_up=11.0, limit_down=9.0,
        bids=(9.99, 9.98, 9.97, 9.96, 9.95), bid_vols=(100,) * 5,
        asks=(10.01, 10.02, 10.03, 10.04, 10.05), ask_vols=(100,) * 5,
        is_stale=False, is_st=False,
    )
    dip_quote = FiveLevelQuote(
        instrument=inst, name="贵州茅台", price=9.97, last_close=10.00,
        open_price=10.00, high=10.10, low=9.95, volume_hands=10_000, amount_wan=100,
        turnover_pct=0.2, pe_ttm=25.0, pb=8.0, mcap_yi=10.0, limit_up=11.0, limit_down=9.0,
        bids=(9.96, 9.95, 9.94, 9.93, 9.92), bid_vols=(100,) * 5,
        asks=(9.97, 9.98, 9.99, 10.00, 10.01), ask_vols=(100,) * 5,
        is_stale=False, is_st=False,
    )
    current_quote = {"q": spread_quote}
    monkeypatch.setattr(
        "aihot_quant.execution.fetch_tencent_five_level_quotes",
        lambda instruments: {inst: current_quote["q"]},
    )

    plan_items = [{"instrument": inst, "action": "BUY", "targetWeightPct": 25}]
    try:
        outside = execute_paper_window(
            cfg, db, "BUY", exec_date,
            plan_id=plan_id, plan_items=plan_items,
            intraday=True, now_dt=datetime(2026, 12, 15, 12, 0, tzinfo=SHANGHAI_TZ),
        )
        assert outside["reason"] == "OUTSIDE_TRADING_HOURS"

        before = execute_paper_window(
            cfg, db, "BUY", exec_date,
            plan_id=plan_id, plan_items=plan_items,
            intraday=True, now_dt=dt_at_trading_min(start_min - 1),
        )
        assert before["orders"] == []
        assert before["deferred"][0]["reason"] == "BEFORE_WINDOW"

        patient = execute_paper_window(
            cfg, db, "BUY", exec_date,
            plan_id=plan_id, plan_items=plan_items,
            intraday=True, now_dt=dt_at_trading_min(start_min),
        )
        assert patient["pendingCount"] == 1
        assert patient["orders"][0]["status"] == "PENDING"
        assert patient["orders"][0]["urgency_stage"] == "PATIENT"
        assert patient["orders"][0]["price"] == 9.97
        assert db.fetch_positions(account) == []

        current_quote["q"] = dip_quote
        filled = execute_paper_window(
            cfg, db, "BUY", exec_date,
            plan_id=plan_id, plan_items=plan_items,
            intraday=True, now_dt=dt_at_trading_min(start_min + 3),
        )
        assert filled["pendingCount"] == 0
        assert filled["orders"][0]["status"] == "FILLED"
        assert filled["orders"][0]["average_fill_price"] == 9.97
        assert len(db.fetch_positions(account)) == 1
    finally:
        with db.connect() as conn:
            conn.execute("DELETE FROM stock_trading_positions WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_order_attempts WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_trading_accounts WHERE account_key = %s", (account,))


def test_execute_paper_window_hold_skipped_includes_receipt_metadata(monkeypatch):
    from dataclasses import replace
    from datetime import datetime
    import os
    from urllib.parse import urlparse
    from uuid import uuid4
    import pytest
    from aihot_quant.config import SHANGHAI_TZ
    from aihot_quant.db import QuantDatabase
    from aihot_quant.execution import execute_paper_window

    dsn = os.environ.get("AIHOT_PAPER_TEST_DATABASE_URL")
    if not dsn:
        pytest.skip("requires a migrated throwaway database")
    assert urlparse(dsn).path.endswith(("_test", "_ci"))
    monkeypatch.setenv("DATABASE_URL", dsn)

    account = f"paper:hold_receipt:{uuid4().hex}"
    inst = "SH601800"
    exec_date = date(2099, 6, 3)
    db = QuantDatabase(dsn)
    cfg = replace(QuantConfig.from_env(), account_key=account, initial_cash=100_000)
    db.ensure_trading_account(cfg)
    with db.connect() as conn:
        conn.execute(
            """
            INSERT INTO stock_trading_positions (
              account_key, instrument, stock_name, quantity, available_quantity, avg_cost, last_price, buy_date
            )
            VALUES (%s, %s, '中国交建', 5200, 5200, 5.92, 6.47, %s)
            ON CONFLICT (account_key, instrument) DO UPDATE SET
              quantity = EXCLUDED.quantity, available_quantity = EXCLUDED.available_quantity,
              avg_cost = EXCLUDED.avg_cost, last_price = EXCLUDED.last_price, buy_date = EXCLUDED.buy_date
            """,
            (account, inst, date(2099, 6, 1)),
        )
        conn.commit()
    monkeypatch.setattr(
        "aihot_quant.execution.fetch_tencent_five_level_quotes",
        lambda instruments: {
            inst: FiveLevelQuote(
                instrument=inst, name="中国交建", price=6.47, last_close=6.55,
                open_price=6.50, high=6.58, low=6.42, volume_hands=100_000, amount_wan=6470,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.6, mcap_yi=1000.0, limit_up=7.21, limit_down=5.90,
                bids=(6.46,) * 5, bid_vols=(100,) * 5, asks=(6.47,) * 5, ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )
        },
    )
    try:
        res = execute_paper_window(
            cfg, db, "SELL", exec_date,
            plan_id="plan_hold_receipt",
            plan_items=[{"instrument": inst, "action": "HOLD"}],
            intraday=True,
            now_dt=datetime(2099, 6, 3, 10, 0, tzinfo=SHANGHAI_TZ),
        )
        assert res["status"] == "SUCCESS"
        assert res["orders"] == []
        assert len(res["skipped"]) == 1
        entry = res["skipped"][0]
        assert entry["instrument"] == inst
        assert entry["reason"] == "PLAN_HOLD_RETAINED"
        assert entry["stock_name"] == "中国交建"
        assert entry["quantity"] == 5200
        assert entry["available_quantity"] == 5200
        assert entry["avg_cost"] == 5.92
        assert entry["last_price"] == 6.47
        assert entry["hold_days"] == 2
        assert abs(entry["pnl_pct"] - ((6.47 / 5.92) - 1.0)) < 1e-5
    finally:
        with db.connect() as conn:
            conn.execute("DELETE FROM stock_trading_positions WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_order_attempts WHERE account_key = %s", (account,))
            conn.execute("DELETE FROM stock_trading_accounts WHERE account_key = %s", (account,))


def test_sync_paper_distributions_skips_bse_positions(monkeypatch):
    from aihot_quant.corporate_actions import sync_paper_distributions

    class FakeDb:
        def fetch_positions(self, _account_key: str):
            return [{"instrument": "BJ830001"}]

        def connect(self):
            class _Ctx:
                def __enter__(self):
                    class _Conn:
                        def execute(self, *_args, **_kwargs):
                            class _Res:
                                def fetchone(self):
                                    return None
                            return _Res()
                    return _Conn()

                def __exit__(self, *_args):
                    return False

            return _Ctx()

    called = False

    def fail_subprocess(*_args, **_kwargs):
        nonlocal called
        called = True
        raise AssertionError("subprocess should not run when only BJ* positions exist")

    monkeypatch.setattr("aihot_quant.corporate_actions.subprocess.run", fail_subprocess)
    assert sync_paper_distributions(FakeDb(), "paper:default", date(2026, 12, 21)) == set()
    assert not called


def test_sync_paper_distributions_includes_recently_sold_and_unsettled(monkeypatch):
    import json
    from aihot_quant.corporate_actions import sync_paper_distributions

    queried_args: list[str] = []

    class FakeResult:
        def __init__(self, rows):
            self._rows = rows

        def fetchall(self):
            return self._rows

    class FakeDb:
        def fetch_positions(self, _account_key: str):
            return [{"instrument": "SH600001"}]

        def connect(self):
            class _Ctx:
                def __enter__(self):
                    class _Conn:
                        def execute(self, query, _params=None):
                            if "stock_order_attempts" in query:
                                return FakeResult([{"instrument": "SZ000002"}])
                            if "stock_paper_corporate_actions" in query:
                                return FakeResult([{"instrument": "SH600003"}])
                            return FakeResult([])

                    return _Conn()

                def __exit__(self, *_args):
                    return False

            return _Ctx()

    def fake_run(cmd, **_kwargs):
        queried_args.extend(cmd[4:])

        class _Proc:
            stdout = json.dumps({"SH600001": [], "SZ000002": [], "SH600003": []})

        return _Proc()

    monkeypatch.setattr("aihot_quant.corporate_actions.subprocess.run", fake_run)
    monkeypatch.setattr("aihot_quant.corporate_actions.apply_paper_distributions", lambda *_a, **_k: set())
    assert sync_paper_distributions(FakeDb(), "paper:default", date(2026, 12, 21)) == set()
    assert sorted(queried_args) == ["SH600001", "SH600003", "SZ000002"]


def test_finite_helper_prevents_nan_in_strict_json():
    import json
    from aihot_quant.models import _finite

    payload = {
        "peTtm": round(_finite(float("nan"), 0.0), 2),
        "pbMrq": round(_finite(float("inf"), 0.0), 2),
        "psTtm": round(_finite(None, 0.0), 2),
        "valid": round(_finite("12.34", 0.0), 2),
    }
    assert payload == {"peTtm": 0.0, "pbMrq": 0.0, "psTtm": 0.0, "valid": 12.34}
    assert json.dumps(payload, allow_nan=False)


def test_execute_buy_counts_pending_sector_exposure_and_scopes_order_id(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    class FakeDb:
        def __init__(self):
            self.attempts = []

        def ensure_trading_account(self, _cfg):
            return {"available_cash": 100_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [
                {"instrument": "SH600001", "rank": 1, "sector_name": "银行", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
                {"instrument": "SH600002", "rank": 2, "sector_name": "银行", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
            ]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return []

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, client_order_id, reason):
            canceled.append((account_key, client_order_id, reason))
            return 1

        def cancel_pending_orders_for_date(self, _account_key, _business_date, _side, _reason):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    submitted = []

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            return FiveLevelQuote(
                instrument=inst, name=inst, price=10.0, last_close=10.0,
                open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(9.9, 9.8, 9.7, 9.6, 9.5), bid_vols=(100,) * 5,
                asks=(10.0, 10.1, 10.2, 10.3, 10.4), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )

        def submit_limit_order(self, **kwargs):
            submitted.append(kwargs)
            return {"status": "PENDING", "price": kwargs["price"], "quantity": kwargs["quantity"], "client_order_id": kwargs["client_order_id"]}

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=3, single_stock_max_weight=0.35, sector_max_weight=0.40)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_abc",
        plan_items=[
            {"instrument": "SH600001", "action": "BUY", "targetWeightPct": 35},
            {"instrument": "SH600002", "action": "BUY", "targetWeightPct": 35},
        ],
        progress=0.0,
    )
    assert res["status"] == "SUCCESS"
    assert len(submitted) == 2
    assert "plan_abc" in submitted[0]["client_order_id"]
    assert "plan_abc" in submitted[1]["client_order_id"]
    total_pending_notional = sum(o["price"] * o["quantity"] for o in submitted)
    assert total_pending_notional <= 100_000 * 0.40


def test_execute_buy_counts_other_plan_pending_same_instrument_and_sector(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    canceled = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 100_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [
                {"instrument": "SH600001", "rank": 1, "sector_name": "银行", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
                {"instrument": "SH600002", "rank": 2, "sector_name": "银行", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
            ]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            # Another plan already has two PENDING orders on SH600001 totaling 30,000 (same sector).
            return [
                {"client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_old_1:A1", "instrument": "SH600001", "status": "PENDING", "price": 10.0, "quantity": 1500},
                {"client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_old_2:A1", "instrument": "SH600001", "status": "PENDING", "price": 10.0, "quantity": 1500},
            ]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, client_order_id, reason):
            canceled.append((account_key, client_order_id, reason))
            return 1

        def cancel_pending_orders_for_date(self, _account_key, _business_date, _side, _reason):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    submitted = []

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            return FiveLevelQuote(
                instrument=inst, name=inst, price=10.0, last_close=10.0,
                open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(9.9, 9.8, 9.7, 9.6, 9.5), bid_vols=(100,) * 5,
                asks=(10.0, 10.1, 10.2, 10.3, 10.4), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )

        def submit_limit_order(self, **kwargs):
            submitted.append(kwargs)
            return {"status": "PENDING", "price": kwargs["price"], "quantity": kwargs["quantity"], "client_order_id": kwargs["client_order_id"]}

    from datetime import datetime, timedelta, timezone
    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=3, single_stock_max_weight=0.35, sector_max_weight=0.40)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_new",
        plan_items=[{"instrument": "SH600001", "action": "BUY", "targetWeightPct": 35}],
        intraday=True,
        now_dt=datetime(2026, 12, 21, 14, 50, tzinfo=timezone(timedelta(hours=8))),
    )
    assert res["status"] == "SUCCESS"
    assert len(submitted) == 1
    # plan_new supersedes plan_old_1 and plan_old_2 on SH600001 instead of double-counting them.
    assert submitted[0]["client_order_id"] == "PAPER:BUY:2026-12-21:SH600001:plan_new:A1"
    assert submitted[0]["price"] * submitted[0]["quantity"] <= 35_000
    assert ("paper:default", "PAPER:BUY:2026-12-21:SH600001:plan_old_1:A1", "SUPERSEDED_BY_PLAN") in canceled
    assert ("paper:default", "PAPER:BUY:2026-12-21:SH600001:plan_old_2:A1", "SUPERSEDED_BY_PLAN") in canceled


def test_execute_buy_continues_to_existing_pending_order_and_reserves_min_commission(monkeypatch):
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from aihot_quant.execution import execute_paper_window

    canceled = []
    expired = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 4_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [
                {"instrument": "SH600002", "rank": 1, "sector_name": "工业", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
                {"instrument": "SH600001", "rank": 2, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
            ]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [
                {
                    "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_x:A1",
                    "instrument": "SH600001",
                    "status": "PENDING",
                    "price": 10.0,
                    "quantity": 200,
                }
            ]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, account_key, through_date, reason="EXPIRED_AT_CLOSE"):
            expired.append((account_key, through_date, reason))
            return 0

        def cancel_pending_order(self, account_key, coid, reason):
            canceled.append((account_key, coid, reason))
            return 1

        def cancel_pending_orders_for_date(self, _account_key, _business_date, _side, _reason):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    submitted = []

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            return FiveLevelQuote(
                instrument=inst, name=inst, price=10.0, last_close=10.0,
                open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(9.9, 9.8, 9.7, 9.6, 9.5), bid_vols=(100,) * 5,
                asks=(10.0, 10.1, 10.2, 10.3, 10.4), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )

        def submit_limit_order(self, **kwargs):
            submitted.append(kwargs)
            return {"status": "FILLED", "price": kwargs["price"], "average_fill_price": kwargs["price"], "quantity": kwargs["quantity"], "filled_quantity": kwargs["quantity"], "fee_total": 5.02, "client_order_id": kwargs["client_order_id"]}

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    # 1 slot max: SH600001 holds the slot via PENDING, so SH600002 (first in candidate list) must be skipped
    # via continue (not break) so SH600001 still advances and fills.
    cfg = replace(QuantConfig.from_env(), initial_cash=4_000, max_positions=1, single_stock_max_weight=0.80, sector_max_weight=0.80)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_x",
        plan_items=[
            {"instrument": "SH600002", "action": "BUY", "targetWeightPct": 80},
            {"instrument": "SH600001", "action": "BUY", "targetWeightPct": 80},
        ],
        intraday=True,
        now_dt=datetime(2026, 12, 21, 14, 50, tzinfo=timezone(timedelta(hours=8))),
    )
    assert res["status"] == "SUCCESS"
    assert len(expired) == 1 and expired[0][1] == date(2026, 12, 20)
    assert [s["instrument"] for s in submitted] == ["SH600001"]
    assert not canceled


def test_execute_buy_cancels_pending_order_on_risk_veto(monkeypatch):
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from aihot_quant.execution import execute_paper_window

    canceled = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 100_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return {"SH600001"}

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [
                {"instrument": "SH600001", "rank": 1, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
            ]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [
                {
                    "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_x:A1",
                    "instrument": "SH600001",
                    "status": "PENDING",
                    "price": 10.0,
                    "quantity": 1000,
                }
            ]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, coid, reason):
            canceled.append((account_key, coid, reason))
            return 1

        def cancel_pending_orders_for_date(self, _account_key, _business_date, _side, _reason):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=3, single_stock_max_weight=0.35, sector_max_weight=0.40)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_x",
        plan_items=[{"instrument": "SH600001", "action": "BUY", "targetWeightPct": 35}],
        intraday=True,
        now_dt=datetime(2026, 12, 21, 14, 50, tzinfo=timezone(timedelta(hours=8))),
    )
    assert res["status"] == "SUCCESS"
    assert canceled == [("paper:default", "PAPER:BUY:2026-12-21:SH600001:plan_x:A1", "RISK_ONLY_VETO")]


def test_execute_buy_reserves_min_commission_for_small_pending_order(monkeypatch):
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from aihot_quant.execution import execute_paper_window

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            # Equity 4,000 -> 15% cash cushion is 600 -> remaining_cash = 3,400.
            # Pending order SH600001: 200 @ 10 = 2,000.
            # With val * 1.001 = 2,002 -> effective remaining = 1,398.
            # With exact fee (5 + 0.02 = 5.02) = 2,005.02 -> effective remaining = 1,394.98.
            # Let cash be 3,604: cushion 540.6 -> remaining = 3,063.4.
            # With 1.001: 3063.4 - 2002 = 1061.4 -> fits 100 @ 10.0 + 5.01 = 1005.01.
            # With exact fee: 3063.4 - 2005.02 = 1058.38 -> wait, test with 3,544 -> 3012.4 - 2005.02 = 1007.38 vs 1005.01!
            # Better: available_cash = 3,537 -> cushion 530.55 -> remaining = 3,006.45.
            # 1.001 reserve -> 3006.45 - 2002.00 = 1004.45 (<1005.01). Let's use price=9.99: 100*9.99+5.01=1004.01!
            # 1.001 reserve leaves 1004.45 (fits 100 shares wrongly), exact fee leaves 1001.43 (0 shares properly!).
            return {"available_cash": 3_537.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [
                {"instrument": "SH600001", "rank": 1, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
                {"instrument": "SH600002", "rank": 2, "sector_name": "工业", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
            ]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [
                {
                    "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_x:A1",
                    "instrument": "SH600001",
                    "status": "PENDING",
                    "price": 10.0,
                    "quantity": 200,
                }
            ]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, client_order_id, reason):
            canceled.append((account_key, client_order_id, reason))
            return 1

        def cancel_pending_orders_for_date(self, _account_key, _business_date, _side, _reason):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    submitted = []

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            px = 10.0 if inst == "SH600001" else 9.99
            return FiveLevelQuote(
                instrument=inst, name=inst, price=px, last_close=px,
                open_price=px, high=px + 0.5, low=px - 0.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=px + 1.0, limit_down=px - 1.0,
                bids=(px - 0.1, px - 0.2, px - 0.3, px - 0.4, px - 0.5), bid_vols=(100,) * 5,
                asks=(px, px + 0.1, px + 0.2, px + 0.3, px + 0.4), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )

        def submit_limit_order(self, **kwargs):
            submitted.append(kwargs)
            return {"status": "PENDING", "price": kwargs["price"], "quantity": kwargs["quantity"], "client_order_id": kwargs["client_order_id"]}

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    cfg = replace(QuantConfig.from_env(), initial_cash=3_537, max_positions=2, single_stock_max_weight=0.80, sector_max_weight=0.80)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_x",
        plan_items=[{"instrument": "SH600002", "action": "BUY", "targetWeightPct": 80}],
        intraday=True,
        now_dt=datetime(2026, 12, 21, 14, 50, tzinfo=timezone(timedelta(hours=8))),
    )
    assert res["status"] == "SUCCESS"
    assert submitted == []
    assert any(s.get("instrument") == "SH600002" and s.get("reason") == "INSUFFICIENT_SLOT_CASH" for s in res["skipped"])


def test_manual_execution_respects_existing_pending_passes_quote_and_syncs_frozen(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    frozen_updates = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 100_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [
                {"instrument": "SH600001", "rank": 1, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
                {"instrument": "SH600002", "rank": 2, "sector_name": "工业", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
            ]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [
                {
                    "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_m:A1",
                    "instrument": "SH600001",
                    "status": "PENDING",
                    "price": 10.5,
                    "quantity": 1000,
                }
            ]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, _account_key, _coid, _reason):
            return 0

        def cancel_pending_orders_for_date(self, _account_key, _business_date, _side, _reason):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return [{"client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_m:A1", "price": 10.5, "quantity": 1000}]

        def set_frozen_cash(self, _account_key, frozen_cash):
            frozen_updates.append(frozen_cash)

    submitted = []

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            return FiveLevelQuote(
                instrument=inst, name=inst, price=10.0, last_close=10.0,
                open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(9.9, 9.8, 9.7, 9.6, 9.5), bid_vols=(100,) * 5,
                asks=(10.0, 10.1, 10.2, 10.3, 10.4), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )

        def submit_limit_order(self, **kwargs):
            submitted.append(kwargs)
            return {"status": "PENDING", "price": kwargs["price"], "quantity": kwargs["quantity"], "client_order_id": kwargs["client_order_id"]}

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    # 1 slot max: manual execution (intraday=False) must respect SH600001 PENDING (blocking SH600002)
    # and enforce monotonic buy limit >= 10.5 while passing quote directly.
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=1, single_stock_max_weight=0.35, sector_max_weight=0.40)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_m",
        plan_items=[
            {"instrument": "SH600002", "action": "BUY", "targetWeightPct": 35},
            {"instrument": "SH600001", "action": "BUY", "targetWeightPct": 35},
        ],
        intraday=False,
        progress=1.0,
    )
    assert res["status"] == "SUCCESS"
    assert [s["instrument"] for s in submitted] == ["SH600001"]
    assert submitted[0]["price"] == 10.5
    assert submitted[0]["quote"] is not None
    assert submitted[0]["quote"].instrument == "SH600001"
    assert frozen_updates and frozen_updates[-1] > 10_500.0


def test_execute_buy_cancels_pending_order_on_st_or_stale_quote(monkeypatch):
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from aihot_quant.execution import execute_paper_window

    canceled = []
    frozen_updates = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 100_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [
                {"instrument": "SH600001", "rank": 1, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}},
            ]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [
                {
                    "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_st:A1",
                    "instrument": "SH600001",
                    "status": "PENDING",
                    "price": 10.0,
                    "quantity": 1000,
                }
            ]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, coid, reason):
            canceled.append((account_key, coid, reason))
            return 1

        def cancel_pending_orders_for_date(self, _account_key, _business_date, _side, _reason):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return [] if canceled else [{"client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_st:A1", "price": 10.0, "quantity": 1000}]

        def set_frozen_cash(self, _account_key, frozen_cash):
            frozen_updates.append(frozen_cash)

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            return FiveLevelQuote(
                instrument=inst, name="*ST示例", price=10.0, last_close=10.0,
                open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=10.5, limit_down=9.5,
                bids=(9.9, 9.8, 9.7, 9.6, 9.5), bid_vols=(100,) * 5,
                asks=(10.0, 10.1, 10.2, 10.3, 10.4), ask_vols=(100,) * 5,
                is_stale=False, is_st=True,
            )

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=3, single_stock_max_weight=0.35, sector_max_weight=0.40)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_st",
        plan_items=[{"instrument": "SH600001", "action": "BUY", "targetWeightPct": 35}],
        intraday=True,
        now_dt=datetime(2026, 12, 21, 14, 50, tzinfo=timezone(timedelta(hours=8))),
    )
    assert res["status"] == "SUCCESS"
    assert canceled == [("paper:default", "PAPER:BUY:2026-12-21:SH600001:plan_st:A1", "STOCK_ST")]
    assert frozen_updates[-1] == 0.0


def test_paper_broker_deterministic_oid_and_reuses_passed_quote(monkeypatch):
    import hashlib
    from contextlib import contextmanager
    from aihot_quant.execution import PaperBrokerClient

    class FakeConn:
        def execute(self, sql_text, _params=()):
            class Result:
                def fetchone(self_inner):
                    if "FROM stock_trading_accounts" in sql_text:
                        return {"available_cash": 100_000.0, "kill_switch_active": False}
                    if "FROM stock_order_attempts" in sql_text:
                        return None
                    if "FROM stock_trading_positions" in sql_text:
                        return None
                    return None
            return Result()

    class FakeDb:
        @contextmanager
        def connect(self):
            yield FakeConn()

        def upsert_order_attempt(self, _conn, _order):
            pass

    broker = PaperBrokerClient(QuantConfig.from_env(), FakeDb())
    monkeypatch.setattr(broker, "get_five_level_quote", lambda _inst: (_ for _ in ()).throw(AssertionError("should not refetch quote")))
    quote = FiveLevelQuote(
        instrument="SH600519", name="贵州茅台", price=10.0, last_close=10.0,
        open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
        turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
        bids=(9.9, 9.8, 9.7, 9.6, 9.5), bid_vols=(100,) * 5,
        asks=(10.0, 10.1, 10.2, 10.3, 10.4), ask_vols=(100,) * 5,
        is_stale=False, is_st=False,
    )
    coid = "PAPER:BUY:2026-12-21:SH600519:plan_det:A1"
    order = broker.submit_limit_order(
        client_order_id=coid, plan_id="plan_det", business_date=date(2026, 12, 21),
        instrument="SH600519", side="BUY", quantity=100, price=10.0,
        urgency_stage="URGENT", price_level="ASK1", model_version_id=None, prediction_date=None,
        quote=quote,
    )
    expected_num = int.from_bytes(hashlib.sha256(coid.encode("utf-8")).digest()[:4], "big") % 1000000
    assert order["status"] == "FILLED"
    assert order["broker_order_id"] == f"PAPER-20261221-{expected_num:06d}"


def test_detect_stale_quote_opening_grace_and_prior_day():
    from datetime import datetime, timedelta, timezone
    from aihot_quant.market import detect_stale_quote

    tz = timezone(timedelta(hours=8))
    # Opening grace (09:30:30): live stock briefly showing zero turnover with today's timestamp is NOT stale.
    assert detect_stale_quote(10.0, 10.0, 0.0, "20261221093030", now_dt=datetime(2026, 12, 21, 9, 30, 30, tzinfo=tz)) is False
    # Pre-open 09:00 timestamp (e.g. legacy BSE code) IS stale even during opening grace.
    assert detect_stale_quote(8.17, 8.17, 0.0, "20261221090000", now_dt=datetime(2026, 12, 21, 9, 30, 30, tzinfo=tz)) is True
    # After 09:32, zero turnover flat price IS stale.
    assert detect_stale_quote(10.0, 10.0, 0.0, "20261221093300", now_dt=datetime(2026, 12, 21, 9, 33, 0, tzinfo=tz)) is True
    # During continuous trading, a prior-day timestamp IS stale even if amount_wan > 0.
    assert detect_stale_quote(10.5, 10.0, 5000.0, "20261218150000", now_dt=datetime(2026, 12, 21, 10, 0, 0, tzinfo=tz)) is True
    # During continuous trading, today's timestamp with positive turnover is NOT stale.
    assert detect_stale_quote(10.5, 10.0, 5000.0, "20261221100000", now_dt=datetime(2026, 12, 21, 10, 0, 0, tzinfo=tz)) is False


def test_should_cancel_on_stale_quote_protects_live_book_and_opening():
    from datetime import datetime, timedelta, timezone
    from aihot_quant.execution import should_cancel_on_stale_quote, trading_minute_of_day

    tz = timezone(timedelta(hours=8))
    live_book_quote = FiveLevelQuote(
        instrument="SH600001", name="冷门股", price=10.0, last_close=10.0,
        open_price=0.0, high=0.0, low=0.0, volume_hands=0, amount_wan=0.0,
        turnover_pct=0.0, pe_ttm=8.0, pb=0.8, mcap_yi=50.0, limit_up=11.0, limit_down=9.0,
        bids=(9.99, 0.0, 0.0, 0.0, 0.0), bid_vols=(50, 0, 0, 0, 0),
        asks=(10.01, 0.0, 0.0, 0.0, 0.0), ask_vols=(30, 0, 0, 0, 0),
        is_stale=True, is_st=False, quote_time="20261221093500",
    )
    suspended_quote = FiveLevelQuote(
        instrument="BJ430047", name="诺思兰德", price=8.17, last_close=8.17,
        open_price=0.0, high=0.0, low=0.0, volume_hands=0, amount_wan=0.0,
        turnover_pct=0.0, pe_ttm=0.0, pb=0.0, mcap_yi=10.0, limit_up=0.0, limit_down=0.0,
        bids=(0.0,) * 5, bid_vols=(0,) * 5,
        asks=(0.0,) * 5, ask_vols=(0,) * 5,
        is_stale=True, is_st=False, quote_time="20261221090000",
    )
    min_0931 = trading_minute_of_day(datetime(2026, 12, 21, 9, 31, tzinfo=tz))
    min_0935 = trading_minute_of_day(datetime(2026, 12, 21, 9, 35, tzinfo=tz))
    assert min_0931 == 1 and min_0935 == 5
    assert should_cancel_on_stale_quote(live_book_quote, trading_min=min_0935) is False
    assert should_cancel_on_stale_quote(suspended_quote, trading_min=min_0931) is False
    assert should_cancel_on_stale_quote(suspended_quote, trading_min=min_0935) is True


def test_manual_buy_risk_blocks_cancel_pending_orders(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    for scenario in ("kill_switch", "max_positions", "cash_cushion", "macro_cap"):
        canceled_batches = []

        class FakeDb:
            def ensure_trading_account(self, _cfg):
                cash = 10_000.0 if scenario == "cash_cushion" else 100_000.0
                return {"available_cash": cash, "kill_switch_active": scenario == "kill_switch"}

            def unlock_t1_positions(self, _account_key, _date):
                return 0

            def fetch_positions(self, _account_key):
                if scenario == "max_positions":
                    return [{"instrument": "SH600001", "quantity": 100, "available_quantity": 100, "last_price": 10.0, "avg_cost": 10.0, "buy_date": "2026-12-18"}]
                if scenario == "cash_cushion":
                    return [{"instrument": "SH600001", "quantity": 9000, "available_quantity": 9000, "last_price": 10.0, "avg_cost": 10.0, "buy_date": "2026-12-18"}]
                if scenario == "macro_cap":
                    return [{"instrument": "SH600001", "quantity": 2500, "available_quantity": 2500, "last_price": 10.0, "avg_cost": 10.0, "buy_date": "2026-12-18"}]
                return []

            def mark_position_prices(self, _account_key, _prices):
                pass

            def fetch_risk_veto_instruments(self):
                return set()

            def fetch_latest_predictions(self, _model_id, limit=None):
                return [{"instrument": "SH600002", "rank": 1, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}}]

            def fetch_latest_daily_edition(self, _date):
                return {"risk_appetite_score": 20 if scenario == "macro_cap" else 70, "market_snapshot_json": {}}

            def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
                return []

            def fetch_realized_trades(self, **_kwargs):
                return []

            def record_risk_event(self, _ev):
                pass

            def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
                return 0

            def cancel_pending_orders_for_date(self, account_key, business_date, side, reason):
                canceled_batches.append((account_key, business_date, side, reason))
                return 1

            def fetch_pending_buy_orders(self, _account_key):
                return []

            def set_frozen_cash(self, _account_key, _frozen_cash):
                pass

        monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
        monkeypatch.setattr(
            "aihot_quant.execution.mark_paper_positions",
            lambda _db, _ak, pos: {
                p["instrument"]: FiveLevelQuote(
                    instrument=p["instrument"], name=p["instrument"], price=10.0, last_close=10.0,
                    open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                    turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                    bids=(9.9,) * 5, bid_vols=(100,) * 5, asks=(10.0,) * 5, ask_vols=(100,) * 5,
                    is_stale=False, is_st=False,
                )
                for p in pos
            },
        )
        cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=1 if scenario == "max_positions" else 3)
        res = execute_paper_window(
            cfg, FakeDb(), "BUY", date(2026, 12, 21),
            plan_id="plan_blk",
            plan_items=[{"instrument": "SH600002", "action": "BUY", "targetWeightPct": 30}],
            intraday=False,
        )
        expected_reason = {
            "kill_switch": "KILL_SWITCH_ACTIVE",
            "max_positions": "MAX_POSITIONS_REACHED",
            "cash_cushion": "CASH_CUSHION_BELOW_FLOOR",
            "macro_cap": "MACRO_EXPOSURE_CAP",
        }[scenario]
        assert res["reason"] == expected_reason
        assert canceled_batches == [("paper:default", date(2026, 12, 21), "BUY", expected_reason)]


def test_pending_buy_keeps_order_when_price_escalation_exceeds_budget(monkeypatch):
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from aihot_quant.execution import execute_paper_window

    canceled = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            # Equity 1,200 -> 15% cushion 180 -> remaining_cash 1,020.
            # Existing PENDING BUY 100 @ 10.0 (needs 1005.01 <= 1020).
            # Escalated ASK1 = 10.20 (needs 1025.01 > 1020) -> MUST keep resting order instead of canceling!
            return {"available_cash": 1_200.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return []

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [{"instrument": "SH600001", "rank": 1, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}}]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [{
                "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_esc:A1",
                "instrument": "SH600001",
                "status": "PENDING",
                "price": 10.0,
                "quantity": 100,
            }]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, coid, reason):
            canceled.append((account_key, coid, reason))
            return 1

        def fetch_pending_buy_orders(self, _account_key):
            return [{"client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_esc:A1", "price": 10.0, "quantity": 100}]

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            return FiveLevelQuote(
                instrument=inst, name=inst, price=10.2, last_close=10.0,
                open_price=10.0, high=10.3, low=9.9, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(10.1, 10.0, 9.9, 9.8, 9.7), bid_vols=(100,) * 5,
                asks=(10.2, 10.3, 10.4, 10.5, 10.6), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    cfg = replace(QuantConfig.from_env(), initial_cash=1_200, max_positions=1, single_stock_max_weight=1.0, sector_max_weight=1.0)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_esc",
        plan_items=[{"instrument": "SH600001", "action": "BUY", "targetWeightPct": 100}],
        intraday=True,
        now_dt=datetime(2026, 12, 21, 14, 50, tzinfo=timezone(timedelta(hours=8))),
    )
    assert canceled == []
    assert res["pendingCount"] == 1
    assert any(d.get("reason") == "PRICE_ESCALATION_CAP" for d in res["deferred"])


def test_sell_multi_plan_inherits_min_price_and_cancels_superseded(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    canceled = []
    submitted = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 50_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return [{
                "instrument": "SH600001", "stock_name": "测试股", "quantity": 500, "available_quantity": 500,
                "last_price": 10.5, "avg_cost": 10.0, "buy_date": "2026-12-18", "model_version_id": 1,
            }]

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [{"instrument": "SH600001", "rank": 20, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}}]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [{
                "client_order_id": "PAPER:SELL:2026-12-21:SH600001:plan_old:A1",
                "instrument": "SH600001",
                "status": "PENDING",
                "price": 10.2,
                "quantity": 500,
            }]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, coid, reason):
            canceled.append((account_key, coid, reason))
            return 1

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def submit_limit_order(self, **kwargs):
            submitted.append(kwargs)
            return {"status": "FILLED", "price": kwargs["price"], "quantity": kwargs["quantity"], "client_order_id": kwargs["client_order_id"]}

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    monkeypatch.setattr(
        "aihot_quant.execution.mark_paper_positions",
        lambda _db, _ak, pos: {
            "SH600001": FiveLevelQuote(
                instrument="SH600001", name="测试股", price=10.5, last_close=10.0,
                open_price=10.0, high=10.6, low=10.0, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(10.5, 10.4, 10.3, 10.2, 10.1), bid_vols=(100,) * 5,
                asks=(10.6, 10.7, 10.8, 10.9, 11.0), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )
        },
    )
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000)
    res = execute_paper_window(
        cfg, FakeDb(), "SELL", date(2026, 12, 21),
        plan_id="plan_new",
        plan_items=[{"instrument": "SH600001", "action": "SELL"}],
        intraday=False,
        progress=1.0,
    )
    assert res["status"] == "SUCCESS"
    assert len(submitted) == 1
    assert submitted[0]["client_order_id"] == "PAPER:SELL:2026-12-21:SH600001:plan_new:A1"
    assert submitted[0]["price"] == 10.2
    assert canceled == [("paper:default", "PAPER:SELL:2026-12-21:SH600001:plan_old:A1", "SUPERSEDED_BY_PLAN")]


def test_sell_multi_plan_keeps_old_pending_when_new_order_rejected(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    canceled = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 50_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            return [{
                "instrument": "SH600001", "stock_name": "测试股", "quantity": 500, "available_quantity": 500,
                "last_price": 10.5, "avg_cost": 10.0, "buy_date": "2026-12-18", "model_version_id": 1,
            }]

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return [{"instrument": "SH600001", "rank": 20, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}}]

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return [{
                "client_order_id": "PAPER:SELL:2026-12-21:SH600001:plan_old:A1",
                "instrument": "SH600001",
                "status": "PENDING",
                "price": 10.2,
                "quantity": 500,
            }]

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def cancel_pending_order(self, account_key, coid, reason):
            canceled.append((account_key, coid, reason))
            return 1

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def submit_limit_order(self, **kwargs):
            return {"status": "REJECTED", "price": kwargs["price"], "quantity": kwargs["quantity"], "client_order_id": kwargs["client_order_id"], "error_message": "NO_QUOTE"}

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    monkeypatch.setattr(
        "aihot_quant.execution.mark_paper_positions",
        lambda _db, _ak, pos: {
            "SH600001": FiveLevelQuote(
                instrument="SH600001", name="测试股", price=10.5, last_close=10.0,
                open_price=10.0, high=10.6, low=10.0, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(10.5, 10.4, 10.3, 10.2, 10.1), bid_vols=(100,) * 5,
                asks=(10.6, 10.7, 10.8, 10.9, 11.0), ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )
        },
    )
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000)
    res = execute_paper_window(
        cfg, FakeDb(), "SELL", date(2026, 12, 21),
        plan_id="plan_new",
        plan_items=[{"instrument": "SH600001", "action": "SELL"}],
        intraday=False,
        progress=1.0,
    )
    assert res["status"] == "SUCCESS"
    assert canceled == []


def test_buy_transient_quote_failure_is_deferred(monkeypatch):
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from aihot_quant.execution import execute_paper_window

    canceled = []
    live_book_stale = FiveLevelQuote(
        instrument="SH600001", name="冷门股", price=10.0, last_close=10.0,
        open_price=0.0, high=0.0, low=0.0, volume_hands=0, amount_wan=0.0,
        turnover_pct=0.0, pe_ttm=8.0, pb=0.8, mcap_yi=50.0, limit_up=11.0, limit_down=9.0,
        bids=(9.99, 0.0, 0.0, 0.0, 0.0), bid_vols=(50, 0, 0, 0, 0),
        asks=(10.01, 0.0, 0.0, 0.0, 0.0), ask_vols=(30, 0, 0, 0, 0),
        is_stale=True, is_st=False, quote_time="20261221145000",
    )

    for quote_val, expected_deferred in ((None, "QUOTE_UNAVAILABLE"), (live_book_stale, "QUOTE_STALE_RETRY")):
        canceled.clear()

        class FakeDb:
            def ensure_trading_account(self, _cfg):
                return {"available_cash": 100_000.0, "kill_switch_active": False}

            def unlock_t1_positions(self, _account_key, _date):
                return 0

            def fetch_positions(self, _account_key):
                return []

            def mark_position_prices(self, _account_key, _prices):
                pass

            def fetch_risk_veto_instruments(self):
                return set()

            def fetch_latest_predictions(self, _model_id, limit=None):
                return [{"instrument": "SH600001", "rank": 1, "sector_name": "科技", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}}]

            def fetch_latest_daily_edition(self, _date):
                return {"risk_appetite_score": 70, "market_snapshot_json": {}}

            def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
                return [{
                    "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_q:A1",
                    "instrument": "SH600001",
                    "status": "PENDING",
                    "price": 10.0,
                    "quantity": 100,
                }]

            def fetch_realized_trades(self, **_kwargs):
                return []

            def record_risk_event(self, _ev):
                pass

            def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
                return 0

            def cancel_pending_order(self, account_key, coid, reason):
                canceled.append((account_key, coid, reason))
                return 1

            def fetch_pending_buy_orders(self, _account_key):
                return []

            def set_frozen_cash(self, _account_key, _frozen_cash):
                pass

        class FakeBroker:
            def __init__(self, _cfg, _db):
                pass

            def get_five_level_quote(self, _inst):
                return quote_val

        monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
        monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
        cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=2, single_stock_max_weight=0.5, sector_max_weight=0.5)
        res = execute_paper_window(
            cfg, FakeDb(), "BUY", date(2026, 12, 21),
            plan_id="plan_q",
            plan_items=[{"instrument": "SH600001", "action": "BUY", "targetWeightPct": 30}],
            intraday=True,
            now_dt=datetime(2026, 12, 21, 14, 50, tzinfo=timezone(timedelta(hours=8))),
        )
        assert canceled == []
        assert any(d.get("reason") == expected_deferred for d in res["deferred"])


def test_buy_multi_plan_supersedes_old_pending_and_respects_reject(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    for new_status, expect_cancel_sh1 in (("FILLED", True), ("REJECTED", False)):
        canceled = []
        submitted = []

        class FakeDb:
            def ensure_trading_account(self, _cfg):
                return {"available_cash": 100_000.0, "kill_switch_active": False}

            def unlock_t1_positions(self, _account_key, _date):
                return 0

            def fetch_positions(self, _account_key):
                return []

            def mark_position_prices(self, _account_key, _prices):
                pass

            def fetch_risk_veto_instruments(self):
                return set()

            def fetch_latest_predictions(self, _model_id, limit=None):
                return [{"instrument": "SH600001", "rank": 1, "sector_name": "", "model_version_id": 1, "prediction_date": "2026-12-18", "meta_json": {}}]

            def fetch_latest_daily_edition(self, _date):
                return {"risk_appetite_score": 70, "market_snapshot_json": {}}

            def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
                return [
                    {
                        "client_order_id": "PAPER:BUY:2026-12-21:SH600001:plan_old:A1",
                        "instrument": "SH600001",
                        "status": "PENDING",
                        "price": 10.2,
                        "quantity": 1000,
                    },
                    {
                        "client_order_id": "PAPER:BUY:2026-12-21:SH600009:plan_old:A1",
                        "instrument": "SH600009",
                        "status": "PENDING",
                        "price": 10.0,
                        "quantity": 1000,
                    },
                ]

            def fetch_realized_trades(self, **_kwargs):
                return []

            def record_risk_event(self, _ev):
                pass

            def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
                return 0

            def cancel_pending_order(self, account_key, coid, reason):
                canceled.append((account_key, coid, reason))
                return 1

            def fetch_pending_buy_orders(self, _account_key):
                return []

            def set_frozen_cash(self, _account_key, _frozen_cash):
                pass

        class FakeBroker:
            def __init__(self, _cfg, _db):
                pass

            def get_five_level_quote(self, inst):
                return FiveLevelQuote(
                    instrument=inst, name=inst, price=10.0, last_close=10.0,
                    open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                    turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                    bids=(9.9,) * 5, bid_vols=(100,) * 5, asks=(10.0,) * 5, ask_vols=(100,) * 5,
                    is_stale=False, is_st=False,
                )

            def submit_limit_order(self, **kwargs):
                submitted.append(kwargs)
                return {
                    "status": new_status,
                    "price": kwargs["price"],
                    "average_fill_price": kwargs["price"] if new_status == "FILLED" else 0.0,
                    "quantity": kwargs["quantity"],
                    "filled_quantity": kwargs["quantity"] if new_status == "FILLED" else 0,
                    "fee_total": 5.0 if new_status == "FILLED" else 0.0,
                    "client_order_id": kwargs["client_order_id"],
                }

        monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
        monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
        # max_positions=1 proves old PENDING BUY for SH600001 does NOT block plan_new from replacing SH600001!
        cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=1, single_stock_max_weight=0.5, sector_max_weight=0.5)
        res = execute_paper_window(
            cfg, FakeDb(), "BUY", date(2026, 12, 21),
            plan_id="plan_new",
            plan_items=[{"instrument": "SH600001", "action": "BUY", "targetWeightPct": 30}],
            intraday=False,
            progress=1.0,
        )
        assert res["status"] == "SUCCESS"
        assert len(submitted) == 1
        assert submitted[0]["client_order_id"] == "PAPER:BUY:2026-12-21:SH600001:plan_new:A1"
        assert submitted[0]["price"] == 10.2  # inherited max price from old pending buy
        assert ("paper:default", "PAPER:BUY:2026-12-21:SH600009:plan_old:A1", "SUPERSEDED_BY_PLAN") in canceled
        if expect_cancel_sh1:
            assert ("paper:default", "PAPER:BUY:2026-12-21:SH600001:plan_old:A1", "SUPERSEDED_BY_PLAN") in canceled
        else:
            assert not any("SH600001" in c[1] for c in canceled)


def test_empty_sector_names_do_not_share_sector_cap(monkeypatch):
    from dataclasses import replace
    from aihot_quant.execution import execute_paper_window

    submitted = []

    class FakeDb:
        def ensure_trading_account(self, _cfg):
            return {"available_cash": 60_000.0, "kill_switch_active": False}

        def unlock_t1_positions(self, _account_key, _date):
            return 0

        def fetch_positions(self, _account_key):
            # Already holds 40k (40% of 100k) with empty sector_name.
            return [{
                "instrument": "SH600001", "stock_name": "无分类甲", "quantity": 4000, "available_quantity": 4000,
                "last_price": 10.0, "avg_cost": 10.0, "buy_date": "2026-12-18", "model_version_id": 1,
            }]

        def mark_position_prices(self, _account_key, _prices):
            pass

        def fetch_risk_veto_instruments(self):
            return set()

        def fetch_latest_predictions(self, _model_id, limit=None):
            return []  # Both held and candidate lack sector_name.

        def fetch_latest_daily_edition(self, _date):
            return {"risk_appetite_score": 70, "market_snapshot_json": {}}

        def fetch_order_attempts_for_date(self, _account_key, _date, side=None):
            return []

        def fetch_realized_trades(self, **_kwargs):
            return []

        def record_risk_event(self, _ev):
            pass

        def expire_pending_orders(self, _account_key, _through_date, reason="EXPIRED_AT_CLOSE"):
            return 0

        def fetch_pending_buy_orders(self, _account_key):
            return []

        def set_frozen_cash(self, _account_key, _frozen_cash):
            pass

    class FakeBroker:
        def __init__(self, _cfg, _db):
            pass

        def get_five_level_quote(self, inst):
            return FiveLevelQuote(
                instrument=inst, name=inst, price=10.0, last_close=10.0,
                open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(9.9,) * 5, bid_vols=(100,) * 5, asks=(10.0,) * 5, ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )

        def submit_limit_order(self, **kwargs):
            submitted.append(kwargs)
            return {
                "status": "FILLED",
                "price": kwargs["price"],
                "average_fill_price": kwargs["price"],
                "quantity": kwargs["quantity"],
                "filled_quantity": kwargs["quantity"],
                "fee_total": 5.0,
                "client_order_id": kwargs["client_order_id"],
            }

    monkeypatch.setattr("aihot_quant.execution.sync_paper_distributions", lambda *_a, **_k: set())
    monkeypatch.setattr("aihot_quant.execution.PaperBrokerClient", FakeBroker)
    monkeypatch.setattr(
        "aihot_quant.execution.mark_paper_positions",
        lambda _db, _ak, pos: {
            p["instrument"]: FiveLevelQuote(
                instrument=p["instrument"], name=p["instrument"], price=10.0, last_close=10.0,
                open_price=10.0, high=10.5, low=9.5, volume_hands=10_000, amount_wan=100,
                turnover_pct=0.5, pe_ttm=8.0, pb=0.8, mcap_yi=100.0, limit_up=11.0, limit_down=9.0,
                bids=(9.9,) * 5, bid_vols=(100,) * 5, asks=(10.0,) * 5, ask_vols=(100,) * 5,
                is_stale=False, is_st=False,
            )
            for p in pos
        },
    )
    cfg = replace(QuantConfig.from_env(), initial_cash=100_000, max_positions=3, single_stock_max_weight=0.35, sector_max_weight=0.50)
    res = execute_paper_window(
        cfg, FakeDb(), "BUY", date(2026, 12, 21),
        plan_id="plan_sec",
        plan_items=[{"instrument": "SH600002", "action": "BUY", "targetWeightPct": 30}],
        intraday=False,
        progress=1.0,
    )
    assert res["status"] == "SUCCESS"
    assert len(submitted) == 1
    # If empty sectors collided, budget would be capped at 50k - 40k = 10k (1000 shares); uncollided allows ~2200 shares.
    assert submitted[0]["quantity"] >= 2000



