from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import date

import numpy as np
import pandas as pd

from aihot_quant.config import TRADING_TIME_CONTRACT


@dataclass(frozen=True)
class ChronologicalSplit:
    train_start: date
    train_end: date
    valid_start: date
    valid_end: date
    test_start: date
    test_end: date
    purge_days: int


FEATURE_COLUMNS: tuple[str, ...] = (
    # K-bar geometry (Alpha158 kbar family)
    "kmid", "klen", "kmid2", "kup", "klow", "ksft",
    # Returns & momentum
    "ret_1d", "ret_3d", "ret_5d", "ret_10d", "ret_20d",
    # Moving average ratios
    "ma5_ratio", "ma10_ratio", "ma20_ratio", "ma60_ratio",
    # Volatility & drawdown position
    "std_5d", "std_10d", "std_20d", "pos_20d", "pos_60d", "amp_1d", "amp_5d",
    # Volume & VWAP microstructure
    "vol_ratio_5d", "vol_ratio_20d", "vwap_close_gap", "amt_log", "pv_corr_10d",
    # Valuation & market structure (point-in-time baostock PE/PB/PS/turn)
    "turnover_rate", "signed_log_pe", "signed_log_pb", "signed_log_ps", "log_mcap",
    # Chip distribution CYQ (a-stock-data §4.6)
    "cyq_profit_ratio", "cyq_cost_gap", "cyq_concentration_90",
    # Intraday 5-minute path features
    "intraday_pm_strength", "late_vol_ratio", "intraday_range",
    # Point-in-time sentiment (temporal-news-v2)
    "sent_score", "sent_conf", "sent_has_news", "sent_sector_raw",
)


def strategy_contract_hash(label_horizon: int = 1) -> str:
    payload = json.dumps(
        {
            "contract": TRADING_TIME_CONTRACT,
            "label": "daily_vwap(D+2)/daily_vwap(D+1)-1_excess",
            "labelHorizon": label_horizon,
            "features": list(FEATURE_COLUMNS),
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def build_feature_panel(
    daily_df: pd.DataFrame,
    minute5_df: pd.DataFrame | None = None,
    sentiment_snapshot: dict[str, dict[str, float]] | None = None,
) -> pd.DataFrame:
    """
    Build vectorized Alpha158-style + Minute5Path + temporal-news-v2 cross-sectional feature panel
    with strict T+1 excess VWAP return labels (D -> buy D+1 -> sell D+2) and lock filtering.
    """
    df = daily_df.sort_values(["instrument", "trade_date"]).copy()
    g = df.groupby("instrument", sort=False)

    eps = 1e-8
    close = df["close"].astype(float)
    open_p = df["open"].astype(float)
    high = df["high"].astype(float)
    low = df["low"].astype(float)
    vol = df["volume"].astype(float)
    amt = df["amount"].astype(float)
    vwap = df["vwap"].astype(float)

    # K-bar features
    hl = (high - low).clip(lower=eps)
    df["kmid"] = (close - open_p) / (open_p + eps)
    df["klen"] = (high - low) / (open_p + eps)
    df["kmid2"] = (close - open_p) / hl
    df["kup"] = (high - np.maximum(open_p, close)) / hl
    df["klow"] = (np.minimum(open_p, close) - low) / hl
    df["ksft"] = (2.0 * close - high - low) / hl

    # Multi-horizon returns
    for w in (1, 3, 5, 10, 20):
        df[f"ret_{w}d"] = g["close"].pct_change(w)

    # Moving average ratios & volatility
    for w in (5, 10, 20, 60):
        ma = g["close"].transform(lambda s: s.rolling(w, min_periods=max(2, w // 2)).mean())
        df[f"ma{w}_ratio"] = close / (ma + eps) - 1.0
    for w in (5, 10, 20):
        df[f"std_{w}d"] = g["pct_chg"].transform(lambda s: s.rolling(w, min_periods=3).std())

    for w in (20, 60):
        rmax = g["high"].transform(lambda s: s.rolling(w, min_periods=5).max())
        rmin = g["low"].transform(lambda s: s.rolling(w, min_periods=5).min())
        df[f"pos_{w}d"] = (close - rmin) / ((rmax - rmin).clip(lower=eps))

    df["amp_1d"] = (high - low) / (df["preclose"].fillna(open_p) + eps)
    df["amp_5d"] = g["amp_1d"].transform(lambda s: s.rolling(5, min_periods=2).mean())

    # Volume & microstructure
    v5 = g["volume"].transform(lambda s: s.rolling(5, min_periods=2).mean())
    v20 = g["volume"].transform(lambda s: s.rolling(20, min_periods=5).mean())
    df["vol_ratio_5d"] = np.log1p(vol / (v5 + eps))
    df["vol_ratio_20d"] = np.log1p(vol / (v20 + eps))
    df["vwap_close_gap"] = close / (vwap + eps) - 1.0
    df["amt_log"] = np.log1p(amt.clip(lower=0.0))

    # Price-volume correlation (rolling 10d)
    def _pv_corr(sub: pd.DataFrame) -> pd.Series:
        return sub["close"].rolling(10, min_periods=5).corr(np.log1p(sub["volume"].clip(lower=0.0)))

    df["pv_corr_10d"] = (
        df.groupby("instrument", group_keys=False)[["close", "volume"]]
        .apply(_pv_corr)
        .fillna(0.0)
    )

    # Intraday 5m path defaults (merged on latest date where available)
    df["intraday_pm_strength"] = 0.0
    df["late_vol_ratio"] = 0.25
    df["intraday_range"] = df["amp_1d"]
    if minute5_df is not None and not minute5_df.empty:
        m5 = minute5_df.copy()
        m5["trade_date"] = pd.to_datetime(m5["trade_date"])
        m5_cols = ["instrument", "trade_date", "intraday_pm_strength", "late_vol_ratio", "intraday_range"]
        m5 = m5[[c for c in m5_cols if c in m5.columns]].drop_duplicates(subset=["instrument", "trade_date"])
        df = df.merge(m5, on=["instrument", "trade_date"], how="left", suffixes=("", "_m5"))
        for col in ("intraday_pm_strength", "late_vol_ratio", "intraday_range"):
            if f"{col}_m5" in df.columns:
                df[col] = df[f"{col}_m5"].fillna(df[col])
                df.drop(columns=[f"{col}_m5"], inplace=True)

    # Point-in-time sentiment features (applied safely to latest observation date; neutral 0 on older unlabelled days)
    df["sent_score"] = 0.0
    df["sent_conf"] = 0.0
    df["sent_has_news"] = 0.0
    df["sent_sector_raw"] = 0.0
    if sentiment_snapshot:
        latest_day = df["trade_date"].max()
        mask = df["trade_date"] == latest_day
        for col in ("sent_score", "sent_conf", "sent_has_news", "sent_sector_raw"):
            df.loc[mask, col] = df.loc[mask, "instrument"].map(
                lambda inst, c=col: float(sentiment_snapshot.get(inst, {}).get(c, 0.0))
            )

    # Ensure historical valuation & CYQ columns exist even on synthetic / legacy DataFrames
    if "signed_log_ps" not in df.columns:
        df["signed_log_ps"] = 0.0
    if not {"cyq_profit_ratio", "cyq_cost_gap", "cyq_concentration_90"}.issubset(df.columns):
        from aihot_quant.market import attach_cyq_features

        df = pd.concat(
            [attach_cyq_features(sub) for _, sub in df.groupby("instrument", sort=False)],
            ignore_index=True,
        )
        g = df.groupby("instrument", sort=False)

    # Strict T+1 VWAP label: predict on D -> buy VWAP on D+1 -> sell VWAP on D+2
    buy_vwap = g["vwap"].shift(-1)
    sell_vwap = g["vwap"].shift(-2)
    buy_locked = g["is_limit_up_locked"].shift(-1).astype("boolean").fillna(False).to_numpy(dtype=bool)
    sell_locked = g["is_limit_down_locked"].shift(-2).astype("boolean").fillna(False).to_numpy(dtype=bool)
    if "tradestatus" in df.columns:
        buy_susp = (g["tradestatus"].shift(-1).fillna(1).to_numpy(dtype=float) == 0)
        sell_susp = (g["tradestatus"].shift(-2).fillna(1).to_numpy(dtype=float) == 0)
    else:
        buy_susp = np.zeros(len(df), dtype=bool)
        sell_susp = np.zeros(len(df), dtype=bool)
    raw_ret = sell_vwap / (buy_vwap + eps) - 1.0
    raw_ret = raw_ret.where((buy_vwap > 0) & (sell_vwap > 0) & (~buy_locked) & (~sell_locked) & (~buy_susp) & (~sell_susp))
    df["label_raw_ret"] = raw_ret
    # Cross-sectional market excess return
    mkt_mean = df.groupby("trade_date")["label_raw_ret"].transform("mean")
    df["label_excess_ret"] = (df["label_raw_ret"] - mkt_mean).clip(-0.35, 0.35)

    # Cross-sectional winsorize (1%-99%) & rank-gauss style z-score per trade_date
    for col in FEATURE_COLUMNS:
        df[col] = pd.to_numeric(df[col], errors="coerce").replace([np.inf, -np.inf], np.nan)
        df[col] = df.groupby("trade_date")[col].transform(_cs_robust_normalize)
        df[col] = df[col].fillna(0.0).astype(np.float32)

    return df.sort_values(["trade_date", "instrument"]).reset_index(drop=True)


def _cs_robust_normalize(series: pd.Series) -> pd.Series:
    valid = series.dropna()
    if len(valid) < 3 or valid.nunique() < 2:
        return pd.Series(0.0, index=series.index)
    lo = valid.quantile(0.01)
    hi = valid.quantile(0.99)
    clipped = series.clip(lo, hi)
    mean = clipped.mean()
    std = clipped.std()
    if not np.isfinite(std) or std < 1e-8:
        return pd.Series(0.0, index=series.index)
    return ((clipped - mean) / std).clip(-4.0, 4.0)


def compute_purged_split(
    trade_dates: list[date],
    ratios: tuple[int, int, int] = (70, 15, 15),
    label_horizon: int = 1,
) -> ChronologicalSplit:
    """Deterministic chronological split with T+1 purge gap (purge = label_horizon + 1)."""
    dates = sorted(set(trade_dates))
    n = len(dates)
    purge = label_horizon + 1
    if n < 45:
        raise ValueError(f"Need at least 45 trading days for purged split, got {n}")
    total = sum(ratios)
    train_idx = int(n * ratios[0] / total) - 1
    valid_idx = int(n * (ratios[0] + ratios[1]) / total) - 1
    if min(train_idx + 1, valid_idx - train_idx, n - valid_idx - 1) <= purge + 2:
        raise ValueError("Insufficient trading days for T+1 purge boundary")
    return ChronologicalSplit(
        train_start=dates[0],
        train_end=dates[train_idx - purge],
        valid_start=dates[train_idx + 1],
        valid_end=dates[valid_idx - purge],
        test_start=dates[valid_idx + 1],
        test_end=dates[-1 - purge],
        purge_days=purge,
    )
