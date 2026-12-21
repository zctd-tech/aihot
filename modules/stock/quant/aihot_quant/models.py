from __future__ import annotations

import hashlib
import json
import logging
import pickle
from dataclasses import asdict
from datetime import date
from pathlib import Path
from typing import Any

import lightgbm as lgb
import numpy as np
import pandas as pd
import torch
import torch.nn as nn
import xgboost as xgb

from aihot_quant.config import QuantConfig
from aihot_quant.features import (
    ChronologicalSplit,
    FEATURE_COLUMNS,
    compute_purged_split,
    strategy_contract_hash,
)

LOGGER = logging.getLogger(__name__)


def _select_torch_device() -> torch.device:
    if torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


class RankingLSTMNet(nn.Module):
    """
    Cross-sectional multi-task Ranking-LSTM (PyTorch MPS-accelerated):
    Encodes T-day multi-feature sequences per stock and outputs 3 heads:
      - rank_logit: cross-sectional ranking score (ListNet / pairwise ranking loss)
      - exp_return: expected T+1 excess return (Huber loss)
      - downside_q10: 10% left-tail downside quantile risk (Pinball loss)
    """

    def __init__(self, input_dim: int, hidden_dim: int = 64, num_layers: int = 2, dropout: float = 0.15) -> None:
        super().__init__()
        self.input_proj = nn.Sequential(
            nn.Linear(input_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.GELU(),
        )
        self.lstm = nn.LSTM(
            input_size=hidden_dim,
            hidden_size=hidden_dim,
            num_layers=num_layers,
            batch_first=True,
            dropout=dropout if num_layers > 1 else 0.0,
        )
        self.attn = nn.Linear(hidden_dim, 1)
        self.head = nn.Sequential(
            nn.LayerNorm(hidden_dim * 2),
            nn.Linear(hidden_dim * 2, hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, 3),  # [rank_logit, exp_return, downside_q10]
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = self.input_proj(x)
        seq_out, _ = self.lstm(h)
        weights = torch.softmax(self.attn(seq_out), dim=1)
        attn_pool = (seq_out * weights).sum(dim=1)
        last_step = seq_out[:, -1, :]
        fused = torch.cat([last_step, attn_pool], dim=-1)
        return self.head(fused)


def _cross_sectional_metrics(df: pd.DataFrame, score_col: str = "score", label_col: str = "label") -> dict[str, float]:
    rows = []
    for _, grp in df.dropna(subset=[score_col, label_col]).groupby("trade_date", sort=True):
        if len(grp) < 5 or grp[score_col].nunique() < 2 or grp[label_col].nunique() < 2:
            continue
        ic = float(grp[score_col].corr(grp[label_col], method="pearson"))
        ric = float(grp[score_col].corr(grp[label_col], method="spearman"))
        top_ret = float(grp.sort_values(score_col, ascending=False).head(5)[label_col].mean())
        rows.append((ic, ric, top_ret))
    if not rows:
        return {"days": 0, "icMean": 0.0, "rankIcMean": 0.0, "rankIcIr": 0.0, "top5ExcessMean": 0.0}
    arr = np.array(rows, dtype=float)
    ric_mean = float(np.nanmean(arr[:, 1]))
    ric_std = float(np.nanstd(arr[:, 1]))
    return {
        "days": len(rows),
        "icMean": round(float(np.nanmean(arr[:, 0])), 5),
        "rankIcMean": round(ric_mean, 5),
        "rankIcIr": round(ric_mean / max(ric_std, 1e-6), 4),
        "top5ExcessMean": round(float(np.nanmean(arr[:, 2])), 5),
    }


def _finite(value: Any, default: float = 0.0) -> float:
    if value is None:
        return default
    try:
        fv = float(value)
    except (TypeError, ValueError):
        return default
    return fv if np.isfinite(fv) else default


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    h.update(path.read_bytes())
    return h.hexdigest()


def _build_lstm_sequences_by_date(
    panel: pd.DataFrame,
    feature_cols: list[str],
    seq_len: int,
) -> dict[pd.Timestamp, tuple[list[str], np.ndarray, np.ndarray]]:
    """Build (N_stocks, seq_len, F) sequences grouped by prediction date without cross-stock leakage."""
    by_inst: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
    for inst, grp in panel.groupby("instrument", sort=False):
        grp = grp.sort_values("trade_date")
        dates = grp["trade_date"].to_numpy()
        feats = grp[feature_cols].to_numpy(dtype=np.float32)
        labels = grp["label_excess_ret"].to_numpy(dtype=np.float32)
        by_inst[str(inst)] = (dates, feats, labels)

    buckets: dict[pd.Timestamp, tuple[list[str], list[np.ndarray], list[float]]] = {}
    for inst, (dates, feats, labels) in by_inst.items():
        if len(dates) < seq_len:
            continue
        for idx in range(seq_len - 1, len(dates)):
            day = pd.Timestamp(dates[idx])
            seq = feats[idx - seq_len + 1 : idx + 1]
            lbl = float(labels[idx])
            b = buckets.setdefault(day, ([], [], []))
            b[0].append(inst)
            b[1].append(seq)
            b[2].append(lbl)

    out: dict[pd.Timestamp, tuple[list[str], np.ndarray, np.ndarray]] = {}
    for day, (insts, seqs, lbls) in buckets.items():
        out[day] = (insts, np.stack(seqs, axis=0), np.array(lbls, dtype=np.float32))
    return out


def _ranking_lstm_loss(preds: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    """Joint multi-task loss: ListNet cross-sectional ranking + Huber return + 10% Pinball downside quantile."""
    rank_logit = preds[:, 0]
    exp_ret = preds[:, 1]
    q10 = preds[:, 2]

    # 1. ListNet cross-sectional softmax distribution alignment
    tgt_dist = torch.softmax(target * 25.0, dim=0)
    log_pred_dist = torch.log_softmax(rank_logit, dim=0)
    listnet_loss = -(tgt_dist * log_pred_dist).sum()

    # 2. Expected excess return regression (Huber)
    huber_loss = nn.functional.huber_loss(exp_ret, target, delta=0.05)

    # 3. 10% left-tail downside quantile pinball loss (CVaR proxy)
    tau = 0.10
    diff = target - q10
    pinball_loss = torch.maximum(tau * diff, (tau - 1.0) * diff).mean()

    return 0.55 * listnet_loss + 2.5 * huber_loss + 2.0 * pinball_loss


def _blend_model_scores(frame: pd.DataFrame, weights: tuple[float, float, float]) -> pd.DataFrame:
    """Use the same score in ensemble validation, test backtests, and serving."""
    result = frame.copy()
    for column in ("score_lgb", "score_xgb", "score_lstm", "lstm_exp_ret", "lstm_downside_q10"):
        result[column] = pd.to_numeric(result[column], errors="coerce").replace([np.inf, -np.inf], np.nan)
    days = result["trade_date"]
    score_cols = ["score_lgb", "score_xgb", "score_lstm"]
    ranks = result[score_cols].groupby(days).rank(pct=True)
    varies = result[score_cols].groupby(days).transform("nunique").ge(2)
    active = result[score_cols].notna() & varies
    rank_weights = active.mul(np.asarray(weights))
    ranked = (ranks.fillna(0.0) * rank_weights).sum(axis=1) / rank_weights.sum(axis=1).replace(0, np.nan)

    returns = result[["score_lgb", "score_xgb", "lstm_exp_ret"]]
    return_weights = returns.notna().mul(np.array([0.5, 0.2, 0.3]))
    result["expected_return"] = ((returns.fillna(0.0) * return_weights).sum(axis=1)
                                 / return_weights.sum(axis=1).replace(0, np.nan)).fillna(0.0)
    result["up_prob"] = 1.0 / (1.0 + np.exp(-25.0 * result["expected_return"].clip(-0.15, 0.15)))
    downside = result["lstm_downside_q10"]
    downside = downside.fillna(downside.groupby(days).transform("median"))
    safe_rank = downside.groupby(days).rank(pct=True).fillna(0.5)
    result["lstm_downside_q10"] = downside.fillna(0.0)
    result["score"] = 0.72 * ranked.fillna(0.5) + 0.15 * result["up_prob"] + 0.13 * safe_rank
    result["pct_lgb"] = ranks["score_lgb"].fillna(0.5)
    result["pct_xgb"] = ranks["score_xgb"].fillna(0.5)
    result["pct_lstm"] = ranks["score_lstm"].fillna(0.5)
    return result


def train_and_evaluate_model_suite(
    cfg: QuantConfig,
    panel: pd.DataFrame,
) -> dict[str, Any]:
    """
    Train all 3 models on identical T+1 purged splits:
      1. L1_daily_LightGBM
      2. L2_multimodal_XGBoost
      3. L2_seq_RankingLSTM (PyTorch MPS)
    Then compute out-of-sample dynamic continuous ensemble weights over the test window.
    """
    cfg.models_dir.mkdir(parents=True, exist_ok=True)
    feature_cols = list(FEATURE_COLUMNS)
    all_dates = sorted(pd.to_datetime(panel["trade_date"]).dt.date.unique())
    split = compute_purged_split(all_dates, ratios=(70, 15, 15), label_horizon=1)
    contract_hash = strategy_contract_hash(label_horizon=1)

    d_series = pd.to_datetime(panel["trade_date"]).dt.date
    labeled = panel.dropna(subset=["label_excess_ret"]).copy()
    ld = pd.to_datetime(labeled["trade_date"]).dt.date

    train_df = labeled[(ld >= split.train_start) & (ld <= split.train_end)]
    valid_df = labeled[(ld >= split.valid_start) & (ld <= split.valid_end)]
    test_df = labeled[(ld >= split.test_start) & (ld <= split.test_end)]

    if train_df.empty or valid_df.empty or test_df.empty:
        raise ValueError("Purged train/valid/test partitions are empty")

    X_tr, y_tr = train_df[feature_cols], train_df["label_excess_ret"].astype(float)
    X_va, y_va = valid_df[feature_cols], valid_df["label_excess_ret"].astype(float)
    X_te = test_df[feature_cols]

    results: dict[str, Any] = {}
    test_scores = test_df[["trade_date", "instrument", "label_excess_ret"]].rename(
        columns={"label_excess_ret": "label"}
    ).copy()
    valid_scores = valid_df[["trade_date", "instrument", "label_excess_ret"]].rename(
        columns={"label_excess_ret": "label"}
    ).copy()

    # ── 1. L1_daily_LightGBM ─────────────────────────────────────────────────
    lgb_dir = cfg.models_dir / "L1_daily_LightGBM"
    lgb_dir.mkdir(parents=True, exist_ok=True)
    lgb_model = lgb.LGBMRegressor(
        objective="regression",
        metric="l2",
        learning_rate=0.04,
        num_leaves=31,
        max_depth=6,
        n_estimators=260,
        subsample=0.8,
        colsample_bytree=0.8,
        random_state=20261125,
        n_jobs=2,
        verbosity=-1,
    )
    lgb_model.fit(
        X_tr,
        y_tr,
        eval_set=[(X_va, y_va)],
        callbacks=[lgb.early_stopping(30, verbose=False)],
    )
    lgb_pred = lgb_model.predict(X_te)
    valid_scores["score_lgb"] = lgb_model.predict(X_va)
    test_scores["score_lgb"] = lgb_pred
    lgb_metrics = _cross_sectional_metrics(test_scores.rename(columns={"score_lgb": "score"}))
    lgb_pkl = lgb_dir / "model.pkl"
    with lgb_pkl.open("wb") as fh:
        pickle.dump({"model": lgb_model, "features": feature_cols}, fh)
    results["L1_daily_LightGBM"] = {
        "modelId": "L1_daily_LightGBM",
        "algorithm": "LightGBM",
        "featureSet": "Alpha158+Valuation+CYQ",
        "artifactPath": str(lgb_pkl),
        "artifactHash": _file_sha256(lgb_pkl),
        "contractHash": contract_hash,
        "metrics": lgb_metrics,
        "split": {k: str(v) for k, v in asdict(split).items()},
    }

    # ── 2. L2_multimodal_XGBoost ─────────────────────────────────────────────
    xgb_dir = cfg.models_dir / "L2_multimodal_XGBoost"
    xgb_dir.mkdir(parents=True, exist_ok=True)
    xgb_model = xgb.XGBRegressor(
        objective="reg:squarederror",
        eval_metric="rmse",
        learning_rate=0.04,
        max_depth=5,
        n_estimators=240,
        subsample=0.8,
        colsample_bytree=0.8,
        early_stopping_rounds=25,
        random_state=20261125,
        n_jobs=2,
    )
    xgb_model.fit(X_tr, y_tr, eval_set=[(X_va, y_va)], verbose=False)
    xgb_pred = xgb_model.predict(X_te)
    valid_scores["score_xgb"] = xgb_model.predict(X_va)
    test_scores["score_xgb"] = xgb_pred
    xgb_metrics = _cross_sectional_metrics(test_scores.rename(columns={"score_xgb": "score"}))
    xgb_pkl = xgb_dir / "model.pkl"
    with xgb_pkl.open("wb") as fh:
        pickle.dump({"model": xgb_model, "features": feature_cols}, fh)
    results["L2_multimodal_XGBoost"] = {
        "modelId": "L2_multimodal_XGBoost",
        "algorithm": "XGBoost",
        "featureSet": "Alpha158+Valuation+CYQ",
        "artifactPath": str(xgb_pkl),
        "artifactHash": _file_sha256(xgb_pkl),
        "contractHash": contract_hash,
        "metrics": xgb_metrics,
        "split": {k: str(v) for k, v in asdict(split).items()},
    }

    # ── 3. L2_seq_RankingLSTM (PyTorch MPS) ──────────────────────────────────
    lstm_dir = cfg.models_dir / "L2_seq_RankingLSTM"
    lstm_dir.mkdir(parents=True, exist_ok=True)
    device = _select_torch_device()
    torch.manual_seed(20261125)
    seq_len = min(cfg.lstm_seq_len, max(10, len(all_dates) // 8))
    seq_by_day = _build_lstm_sequences_by_date(panel, feature_cols, seq_len=seq_len)

    train_days = [d for d in sorted(seq_by_day) if split.train_start <= d.date() <= split.train_end]
    valid_days = [d for d in sorted(seq_by_day) if split.valid_start <= d.date() <= split.valid_end]
    test_days = [d for d in sorted(seq_by_day) if split.test_start <= d.date() <= split.test_end]

    net = RankingLSTMNet(input_dim=len(feature_cols), hidden_dim=64, num_layers=2, dropout=0.15).to(device)
    optimizer = torch.optim.AdamW(net.parameters(), lr=1.5e-3, weight_decay=1e-4)

    best_val_loss = float("inf")
    best_state = {k: v.detach().cpu().clone() for k, v in net.state_dict().items()}

    for _epoch in range(cfg.lstm_epochs):
        net.train()
        for day in train_days:
            _, x_np, y_np = seq_by_day[day]
            valid_mask = np.isfinite(y_np)
            if valid_mask.sum() < 6:
                continue
            xb = torch.tensor(x_np[valid_mask], dtype=torch.float32, device=device)
            yb = torch.tensor(y_np[valid_mask], dtype=torch.float32, device=device)
            optimizer.zero_grad()
            out = net(xb)
            loss = _ranking_lstm_loss(out, yb)
            loss.backward()
            nn.utils.clip_grad_norm_(net.parameters(), 2.0)
            optimizer.step()

        net.eval()
        val_losses = []
        with torch.no_grad():
            for day in valid_days:
                _, x_np, y_np = seq_by_day[day]
                valid_mask = np.isfinite(y_np)
                if valid_mask.sum() < 6:
                    continue
                xb = torch.tensor(x_np[valid_mask], dtype=torch.float32, device=device)
                yb = torch.tensor(y_np[valid_mask], dtype=torch.float32, device=device)
                val_losses.append(float(_ranking_lstm_loss(net(xb), yb).item()))
        if val_losses:
            mean_val = float(np.mean(val_losses))
            if mean_val < best_val_loss:
                best_val_loss = mean_val
                best_state = {k: v.detach().cpu().clone() for k, v in net.state_dict().items()}

    net.load_state_dict(best_state)
    net.eval()
    lstm_rows = []
    with torch.no_grad():
        for day in valid_days + test_days:
            insts, x_np, _ = seq_by_day[day]
            xb = torch.tensor(x_np, dtype=torch.float32, device=device)
            out = net(xb).detach().cpu().numpy()
            for inst, row_out in zip(insts, out, strict=True):
                lstm_rows.append(
                    {
                        "trade_date": day,
                        "instrument": inst,
                        "score_lstm": float(row_out[0]),
                        "lstm_exp_ret": float(row_out[1]),
                        "lstm_downside_q10": float(row_out[2]),
                    }
                )
    lstm_pred_df = pd.DataFrame.from_records(lstm_rows, columns=[
        "trade_date", "instrument", "score_lstm", "lstm_exp_ret", "lstm_downside_q10",
    ])
    test_scores = test_scores.merge(lstm_pred_df, on=["trade_date", "instrument"], how="left")
    valid_scores = valid_scores.merge(lstm_pred_df, on=["trade_date", "instrument"], how="left")

    lstm_metrics = _cross_sectional_metrics(test_scores.rename(columns={"score_lstm": "score"}))
    lstm_metrics["device"] = str(device)
    lstm_metrics["seqLen"] = seq_len
    lstm_pt = lstm_dir / "model.pt"
    torch.save(
        {
            "state_dict": best_state,
            "input_dim": len(feature_cols),
            "hidden_dim": 64,
            "num_layers": 2,
            "seq_len": seq_len,
            "features": feature_cols,
        },
        lstm_pt,
    )
    results["L2_seq_RankingLSTM"] = {
        "modelId": "L2_seq_RankingLSTM",
        "algorithm": "PyTorch-RankingLSTM",
        "featureSet": f"Seq{seq_len}x{len(feature_cols)}D",
        "artifactPath": str(lstm_pt),
        "artifactHash": _file_sha256(lstm_pt),
        "contractHash": contract_hash,
        "metrics": lstm_metrics,
        "split": {k: str(v) for k, v in asdict(split).items()},
    }

    # Tune ensemble weights exclusively on the validation split.
    best_weights = (0.45, 0.25, 0.30)
    best_obj = -1e9
    grid = (0.0, 0.15, 0.25, 0.35, 0.45, 0.55, 0.70, 0.85)
    for wl in grid:
        for wx in grid:
            wm = round(1.0 - wl - wx, 4)
            if not 0.0 <= wm <= 0.85:
                continue
            weights = (wl, wx, wm)
            metrics = _cross_sectional_metrics(_blend_model_scores(valid_scores, weights))
            objective = metrics["rankIcMean"] + 3.0 * metrics["top5ExcessMean"]
            if objective > best_obj:
                best_obj = objective
                best_weights = weights

    wl, wx, wm = best_weights
    test_scores = _blend_model_scores(test_scores, best_weights)
    ens_metrics = _cross_sectional_metrics(test_scores)
    ens_metrics["weights"] = {
        "L1_daily_LightGBM": wl,
        "L2_multimodal_XGBoost": wx,
        "L2_seq_RankingLSTM": wm,
    }
    ens_dir = cfg.models_dir / "ENSEMBLE_FUSION"
    ens_dir.mkdir(parents=True, exist_ok=True)
    ens_manifest = ens_dir / "ensemble.json"
    ens_manifest.write_text(
        json.dumps(
            {
                "modelId": "ENSEMBLE_FUSION",
                "contractHash": contract_hash,
                "weights": ens_metrics["weights"],
                "metrics": ens_metrics,
                "split": {k: str(v) for k, v in asdict(split).items()},
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    test_scores.to_parquet(ens_dir / "test_predictions.parquet", index=False)

    results["L1_daily_LightGBM"]["ensembleWeight"] = wl
    results["L2_multimodal_XGBoost"]["ensembleWeight"] = wx
    results["L2_seq_RankingLSTM"]["ensembleWeight"] = wm
    results["ENSEMBLE_FUSION"] = {
        "modelId": "ENSEMBLE_FUSION",
        "algorithm": "ContinuousRankEnsemble",
        "featureSet": "LGB+XGB+RankingLSTM",
        "artifactPath": str(ens_manifest),
        "artifactHash": _file_sha256(ens_manifest),
        "contractHash": contract_hash,
        "ensembleWeight": 1.0,
        "metrics": ens_metrics,
        "split": {k: str(v) for k, v in asdict(split).items()},
    }
    return {
        "models": results,
        "testPredictionsPath": str(ens_dir / "test_predictions.parquet"),
        "split": {k: str(v) for k, v in asdict(split).items()},
    }


def predict_latest_cross_section(
    cfg: QuantConfig,
    panel: pd.DataFrame,
    universe_df: pd.DataFrame,
    sentiment_snapshot: dict[str, dict[str, float]] | None = None,
) -> dict[str, Any]:
    """Run live cross-sectional inference across LightGBM + XGBoost + RankingLSTM and fuse percentiles."""
    ens_manifest_path = cfg.models_dir / "ENSEMBLE_FUSION" / "ensemble.json"
    if not ens_manifest_path.is_file():
        raise FileNotFoundError("Models not trained yet; run train first")
    manifest = json.loads(ens_manifest_path.read_text(encoding="utf-8"))
    weights = manifest["weights"]

    latest_day = pd.Timestamp(panel["trade_date"].max())
    day_df = panel[panel["trade_date"] == latest_day].copy()
    if day_df.empty:
        raise ValueError("Empty feature frame for latest trading day")

    # 1. LightGBM inference
    with (cfg.models_dir / "L1_daily_LightGBM" / "model.pkl").open("rb") as fh:
        lgb_bundle = pickle.load(fh)
    lgb_features = lgb_bundle["features"]
    day_df["score_lgb"] = lgb_bundle["model"].predict(day_df[lgb_features])

    # 2. XGBoost inference
    with (cfg.models_dir / "L2_multimodal_XGBoost" / "model.pkl").open("rb") as fh:
        xgb_bundle = pickle.load(fh)
    day_df["score_xgb"] = xgb_bundle["model"].predict(day_df[xgb_bundle["features"]])

    # 3. PyTorch Ranking-LSTM inference
    ckpt = torch.load(cfg.models_dir / "L2_seq_RankingLSTM" / "model.pt", map_location="cpu", weights_only=False)
    seq_len = int(ckpt["seq_len"])
    lstm_features = list(ckpt["features"])
    device = _select_torch_device()
    net = RankingLSTMNet(
        input_dim=int(ckpt["input_dim"]),
        hidden_dim=int(ckpt["hidden_dim"]),
        num_layers=int(ckpt["num_layers"]),
    ).to(device)
    net.load_state_dict(ckpt["state_dict"])
    net.eval()

    seq_by_day = _build_lstm_sequences_by_date(panel, lstm_features, seq_len=seq_len)
    lstm_map: dict[str, tuple[float, float, float]] = {}
    if latest_day in seq_by_day:
        insts, x_np, _ = seq_by_day[latest_day]
        with torch.no_grad():
            out = net(torch.tensor(x_np, dtype=torch.float32, device=device)).detach().cpu().numpy()
        for inst, row_out in zip(insts, out, strict=True):
            lstm_map[inst] = (float(row_out[0]), float(row_out[1]), float(row_out[2]))

    day_df["score_lstm"] = day_df["instrument"].map(lambda i: lstm_map.get(i, (np.nan,) * 3)[0])
    day_df["lstm_exp_ret"] = day_df["instrument"].map(lambda i: lstm_map.get(i, (np.nan,) * 3)[1])
    day_df["lstm_downside_q10"] = day_df["instrument"].map(lambda i: lstm_map.get(i, (np.nan,) * 3)[2])
    day_df = day_df[np.isfinite(day_df[["score_lgb", "score_xgb", "score_lstm"]]).any(axis=1)]
    if day_df.empty:
        raise ValueError("No finite model scores for the latest cross-section")
    day_df = _blend_model_scores(day_df, (
        float(weights.get("L1_daily_LightGBM", 0.45)),
        float(weights.get("L2_multimodal_XGBoost", 0.25)),
        float(weights.get("L2_seq_RankingLSTM", 0.30)),
    ))
    day_df["final_score"] = day_df["score"]

    uni_meta = {
        str(r.instrument): {
            "name": str(r.name),
            "sector": str(r.sector),
            "is_st": bool(r.is_st),
            "is_stale": bool(r.is_stale),
            "is_delisted": bool(getattr(r, "is_delisted", False)),
            "ipo_date": str(getattr(r, "ipo_date", "") or ""),
            "out_date": str(getattr(r, "out_date", "") or ""),
            "cyq_profit_ratio": _finite(getattr(r, "cyq_profit_ratio", None), 0.5),
            "cyq_avg_cost": _finite(getattr(r, "cyq_avg_cost", None), 0.0),
            "cyq_concentration_90": _finite(getattr(r, "cyq_concentration_90", None), 0.0),
            "cyq_peak_price": _finite(getattr(r, "cyq_peak_price", None), 0.0),
        }
        for r in universe_df.itertuples(index=False)
    }

    day_df = day_df.sort_values("final_score", ascending=False).reset_index(drop=True)
    rows: list[dict[str, Any]] = []
    for idx, r in enumerate(day_df.itertuples(index=False), start=1):
        inst = str(r.instrument)
        meta = uni_meta.get(
            inst,
            {
                "name": inst,
                "sector": "",
                "is_st": False,
                "is_stale": False,
                "is_delisted": False,
                "ipo_date": "",
                "out_date": "",
                "cyq_profit_ratio": 0.5,
                "cyq_avg_cost": 0.0,
                "cyq_concentration_90": 0.0,
                "cyq_peak_price": 0.0,
            },
        )
        sent_info = (sentiment_snapshot or {}).get(inst, {})
        def _pick_cyq(col: str, fallback_key: str, default: float) -> float:
            val = getattr(r, col, None)
            if val is not None:
                try:
                    fv = float(val)
                    if np.isfinite(fv):
                        return fv
                except (TypeError, ValueError):
                    pass
            return float(meta.get(fallback_key, default))

        cyq_profit = _pick_cyq("cyq_profit_ratio", "cyq_profit_ratio", 0.5)
        cyq_cost = _pick_cyq("cyq_avg_cost", "cyq_avg_cost", 0.0)
        cyq_conc = _pick_cyq("cyq_concentration_90", "cyq_concentration_90", 0.0)
        cyq_peak = _pick_cyq("cyq_peak_price", "cyq_peak_price", 0.0)
        rows.append(
            {
                "instrument": inst,
                "stock_name": meta["name"],
                "sector_name": meta["sector"],
                "rank": idx,
                "score": round(_finite(r.final_score, 0.0), 5),
                "expected_return": round(_finite(r.expected_return, 0.0), 5),
                "up_prob": round(_finite(r.up_prob, 0.5), 4),
                "downside_quantile": round(_finite(r.lstm_downside_q10, 0.0), 5),
                "sentiment_score": round(_finite(sent_info.get("sent_score", 0.0), 0.0), 4),
                "meta": {
                    "lgbPct": round(_finite(r.pct_lgb, 0.5), 4),
                    "xgbPct": round(_finite(r.pct_xgb, 0.5), 4),
                    "lstmPct": round(_finite(r.pct_lstm, 0.5), 4),
                    "recentLimitDowns10d": int(_finite(getattr(r, "recent_limit_downs_10d", 0), 0)),
                    "riskOnlyVeto": bool(sent_info.get("risk_only_veto", 0.0) > 0.5),
                    "isSt": bool(meta["is_st"]),
                    "isStale": bool(meta["is_stale"] or meta["is_delisted"]),
                    "isDelisted": bool(meta["is_delisted"]),
                    "ipoDate": meta["ipo_date"] or None,
                    "outDate": meta["out_date"] or None,
                    "peTtm": round(_finite(getattr(r, "pe_ttm", None), 0.0), 2),
                    "pbMrq": round(_finite(getattr(r, "pb_mrq", None), 0.0), 2),
                    "psTtm": round(_finite(getattr(r, "ps_ttm", None), 0.0), 2),
                    "cyqProfitRatio": round(cyq_profit, 4),
                    "cyqAvgCost": round(cyq_cost, 2),
                    "cyqConcentration90": round(cyq_conc, 4),
                    "cyqPeakPrice": round(cyq_peak, 2),
                    "close": round(_finite(r.close, 0.0), 2),
                },
            }
        )

    return {
        "predictionDate": latest_day.date().isoformat(),
        "weights": weights,
        "rows": rows,
    }
