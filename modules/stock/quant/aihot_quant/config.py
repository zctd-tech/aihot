from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from zoneinfo import ZoneInfo

SHANGHAI_TZ = ZoneInfo("Asia/Shanghai")

TRADING_TIME_CONTRACT = "aihot-t1-fusion-v1"
SENTIMENT_SNAPSHOT_VERSION = "temporal-news-v2"


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


@dataclass(frozen=True)
class QuantConfig:
    database_url: str
    data_root: Path
    execution_mode: str  # disabled | paper | live
    account_key: str
    initial_cash: float
    max_positions: int
    single_stock_max_weight: float
    sector_max_weight: float
    allowed_prefixes: tuple[str, ...]
    min_price: float
    max_price: float
    commission_rate: float
    min_commission: float
    stamp_tax_rate: float
    transfer_fee_rate: float
    slippage_bps: float
    exit_position: int
    exit_fallback_position: int
    rank_grace_days: int
    max_holding_days: int
    limit_down_lookback_days: int
    max_recent_limit_downs: int
    data_quality_min_ratio: float
    lstm_seq_len: int
    lstm_epochs: int
    model_eval_window: int
    model_min_positive_ratio: float
    model_max_drawdown: float
    kill_switch_drawdown: float

    @property
    def raw_dir(self) -> Path:
        return self.data_root / "market" / "raw"

    @property
    def derived_dir(self) -> Path:
        return self.data_root / "market" / "derived"

    @property
    def models_dir(self) -> Path:
        return self.data_root / "models"

    @property
    def backtests_dir(self) -> Path:
        return self.data_root / "backtests"

    @classmethod
    def from_env(cls) -> "QuantConfig":
        repo_root = Path(__file__).resolve().parents[4]
        default_data_root = Path(os.getenv("AIHOT_DATA_DIR", str(repo_root / ".data"))) / "stock-quant"
        data_root = Path(os.getenv("STOCK_QUANT_DATA_DIR", str(default_data_root)))
        mode = os.getenv("STOCK_EXECUTION_MODE", "paper").strip().lower()
        if mode not in {"disabled", "paper", "live"}:
            mode = "paper"
        prefixes = tuple(
            p.strip().upper()
            for p in os.getenv("STOCK_QUANT_ALLOWED_PREFIXES", "SH60,SZ00").split(",")
            if p.strip()
        )
        return cls(
            database_url=os.getenv("DATABASE_URL", "postgres://aihot:aihot@127.0.0.1:5432/aihot"),
            data_root=data_root,
            execution_mode=mode,
            account_key=os.getenv("STOCK_TRADING_ACCOUNT_KEY", f"{mode}:default"),
            initial_cash=_env_float("STOCK_QUANT_INITIAL_CASH", 100_000.0),
            max_positions=max(1, _env_int("STOCK_QUANT_MAX_POSITIONS", 3)),
            single_stock_max_weight=min(1.0, max(0.1, _env_float("STOCK_QUANT_SINGLE_MAX_WEIGHT", 0.35))),
            sector_max_weight=min(1.0, max(0.2, _env_float("STOCK_QUANT_SECTOR_MAX_WEIGHT", 0.50))),
            allowed_prefixes=prefixes,
            min_price=_env_float("STOCK_QUANT_MIN_PRICE", 2.0),
            max_price=_env_float("STOCK_QUANT_MAX_PRICE", 500.0),
            commission_rate=_env_float("STOCK_QUANT_COMMISSION_RATE", 0.00025),
            min_commission=_env_float("STOCK_QUANT_MIN_COMMISSION", 5.0),
            stamp_tax_rate=_env_float("STOCK_QUANT_STAMP_TAX_RATE", 0.0005),
            transfer_fee_rate=_env_float("STOCK_QUANT_TRANSFER_FEE_RATE", 0.00001),
            slippage_bps=_env_float("STOCK_QUANT_SLIPPAGE_BPS", 10.0),
            exit_position=max(1, _env_int("STOCK_QUANT_EXIT_POSITION", 5)),
            exit_fallback_position=max(5, _env_int("STOCK_QUANT_EXIT_FALLBACK", 20)),
            rank_grace_days=max(0, _env_int("STOCK_QUANT_RANK_GRACE_DAYS", 1)),
            max_holding_days=max(1, _env_int("STOCK_QUANT_MAX_HOLDING_DAYS", 5)),
            limit_down_lookback_days=max(1, _env_int("STOCK_QUANT_LIMIT_DOWN_LOOKBACK", 10)),
            max_recent_limit_downs=max(0, _env_int("STOCK_QUANT_MAX_LIMIT_DOWNS", 2)),
            data_quality_min_ratio=min(1.0, max(0.5, _env_float("STOCK_QUANT_QUALITY_MIN_RATIO", 0.85))),
            lstm_seq_len=max(10, _env_int("STOCK_QUANT_LSTM_SEQ_LEN", 20)),
            lstm_epochs=max(2, _env_int("STOCK_QUANT_LSTM_EPOCHS", 12)),
            model_eval_window=max(3, _env_int("STOCK_QUANT_EVAL_WINDOW", 6)),
            model_min_positive_ratio=_env_float("STOCK_QUANT_MIN_POS_RATIO", 0.55),
            model_max_drawdown=_env_float("STOCK_QUANT_MAX_DRAWDOWN", 0.12),
            kill_switch_drawdown=_env_float("STOCK_QUANT_KILL_SWITCH_DD", 0.08),
        )


def normalize_instrument(code: str) -> str:
    """Normalize A-share codes to SH600519 / SZ000001 / BJ920001 format."""
    raw = str(code or "").strip().upper().replace(".", "")
    if raw.startswith(("SH", "SZ", "BJ")) and len(raw) == 8 and raw[2:].isdigit():
        return raw
    digits = "".join(ch for ch in raw if ch.isdigit())
    if len(digits) != 6:
        raise ValueError(f"Invalid A-share code: {code}")
    if digits.startswith(("92", "4", "8")):
        return f"BJ{digits}"
    if digits.startswith(("6", "5", "9")):
        return f"SH{digits}"
    return f"SZ{digits}"


def to_tencent_code(instrument: str) -> str:
    norm = normalize_instrument(instrument)
    return norm.lower()


def to_baostock_code(instrument: str) -> str:
    norm = normalize_instrument(instrument)
    return f"{norm[:2].lower()}.{norm[2:]}"


def to_six_digit(instrument: str) -> str:
    return normalize_instrument(instrument)[2:]


def limit_rate_for(instrument: str) -> float:
    norm = normalize_instrument(instrument)
    if norm.startswith(("SZ30", "SH68")):
        return 0.20
    if norm.startswith("BJ"):
        return 0.30
    return 0.10


def buy_lot_rule(instrument: str) -> tuple[int, int]:
    if instrument.startswith(("SH688", "SH689")):
        return 200, 1
    if instrument.startswith("BJ"):
        return 100, 1
    return 100, 100
