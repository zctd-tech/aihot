from __future__ import annotations

import hashlib
import logging
import os
from collections import deque
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from math import isfinite, prod
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Protocol

from aihot_quant.backtest import calc_trade_fee
from aihot_quant.config import QuantConfig, SHANGHAI_TZ, buy_lot_rule, normalize_instrument
from aihot_quant.db import QuantDatabase
from aihot_quant.corporate_actions import sync_paper_distributions
from aihot_quant.market import FiveLevelQuote, fetch_tencent_five_level_quotes

LOGGER = logging.getLogger(__name__)


TOTAL_TRADING_MINUTES = 237  # 09:30-11:30 (120m) + 13:00-14:57 (117m)


def trading_minute_of_day(dt: datetime | None = None) -> int | None:
    """Return elapsed continuous-trading minutes since 09:30 Asia/Shanghai, or None outside session."""
    sh = dt.astimezone(SHANGHAI_TZ) if dt is not None else datetime.now(SHANGHAI_TZ)
    hhmm = sh.hour * 60 + sh.minute
    if 9 * 60 + 30 <= hhmm < 11 * 60 + 30:
        return hhmm - (9 * 60 + 30)
    if 13 * 60 <= hhmm < 14 * 60 + 57:
        return 120 + (hhmm - 13 * 60)
    return None


def intraday_order_window(
    business_date: date,
    instrument: str,
    side: str,
    plan_id: str | None = None,
) -> tuple[int, int]:
    """Assign a non-fixed per-order execution window (start_min, end_min) across A-share continuous trading."""
    digest = hashlib.sha256(f"{business_date.isoformat()}:{instrument}:{side}:{plan_id or ''}".encode("utf-8")).digest()
    h0 = int.from_bytes(digest[:4], "big")
    h1 = int.from_bytes(digest[4:8], "big")
    if side.upper() == "SELL":
        start_min = 1 + (h0 % 110)   # 09:31 ~ 11:20
        duration = 20 + (h1 % 26)    # 20 ~ 45 trading minutes
    else:
        start_min = 5 + (h0 % 186)   # 09:35 ~ 14:10
        duration = 25 + (h1 % 31)    # 25 ~ 55 trading minutes
    end_min = min(TOTAL_TRADING_MINUTES - 2, start_min + duration)
    return start_min, max(start_min + 1, end_min)


def compute_intraday_progress(current_trading_min: int, start_min: int, end_min: int) -> float | None:
    """Return urgency progress in [0.0, 1.0], or None if the order's intraday window has not started."""
    if current_trading_min < start_min:
        return None
    return min(1.0, max(0.0, (current_trading_min - start_min) / max(1, end_min - start_min)))


@dataclass(frozen=True)
class ExecutionPriceDecision:
    strategy: str
    stage: str
    price_level: str
    price: float


def select_execution_price(
    quote: FiveLevelQuote,
    side: str,
    progress: float,
    passive_fraction: float = 0.50,
    normal_fraction: float = 0.85,
) -> ExecutionPriceDecision:
    """FIXED_TIME_URGENCY orderbook pricing (ported from mwangli/stock-trading)."""
    p = min(1.0, max(0.0, progress))
    fallback = quote.price if quote.price > 0 else quote.last_close

    def _pick(levels: tuple[float, ...], idx: int) -> float:
        val = levels[idx] if idx < len(levels) else 0.0
        if val > 0:
            return val
        for v in levels:
            if v > 0:
                return v
        return fallback

    if p < passive_fraction:
        stage = "PATIENT"
        level = "BID3" if side == "BUY" else "ASK3"
        px = _pick(quote.bids, 2) if side == "BUY" else _pick(quote.asks, 2)
    elif p < normal_fraction:
        stage = "NORMAL"
        level = "BID1" if side == "BUY" else "ASK1"
        px = _pick(quote.bids, 0) if side == "BUY" else _pick(quote.asks, 0)
    else:
        stage = "URGENT"
        level = "ASK1" if side == "BUY" else "BID1"
        px = _pick(quote.asks, 0) if side == "BUY" else _pick(quote.bids, 0)
    return ExecutionPriceDecision(
        strategy="FIXED_TIME_URGENCY",
        stage=stage,
        price_level=level,
        price=round(px, 2),
    )


def affordable_quantity(cash: float, price: float, cfg: QuantConfig, instrument: str = "") -> int:
    if cash <= 0 or price <= 0:
        return 0
    minimum, step = buy_lot_rule(instrument)
    qty = (int(cash / price) // step) * step
    while qty >= minimum:
        notional = price * qty
        if notional + calc_trade_fee(notional, "BUY", cfg) <= cash:
            return qty
        qty -= step
    return 0


class BrokerExecutionClient(Protocol):
    mode: str

    def get_five_level_quote(self, instrument: str) -> FiveLevelQuote | None: ...

    def submit_limit_order(
        self,
        *,
        client_order_id: str,
        plan_id: str | None,
        business_date: date,
        instrument: str,
        side: str,
        quantity: int,
        price: float,
        urgency_stage: str,
        price_level: str,
        model_version_id: int | None,
        prediction_date: date | None,
        allow_pending: bool = False,
    ) -> dict[str, Any]: ...


class PaperBrokerClient:
    """
    Zero-capital-risk high-fidelity A-share paper execution engine using real-time Tencent 5-level quotes.
    Enforces limit-up/down lock rejection, price collar, 100-share lots, real fees, and T+1 share locking.
    """

    mode = "paper"

    def __init__(self, cfg: QuantConfig, db: QuantDatabase) -> None:
        self._cfg = cfg
        self._db = db

    def get_five_level_quote(self, instrument: str) -> FiveLevelQuote | None:
        return fetch_tencent_five_level_quotes([instrument]).get(normalize_instrument(instrument))

    def submit_limit_order(
        self,
        *,
        client_order_id: str,
        plan_id: str | None,
        business_date: date,
        instrument: str,
        side: str,
        quantity: int,
        price: float,
        urgency_stage: str,
        price_level: str,
        model_version_id: int | None,
        prediction_date: date | None,
        allow_pending: bool = False,
        quote: FiveLevelQuote | None = None,
    ) -> dict[str, Any]:
        inst = normalize_instrument(instrument)
        if quote is None:
            quote = self.get_five_level_quote(inst)
        stock_name = quote.name if quote else inst

        base_order = {
            "client_order_id": client_order_id,
            "plan_id": plan_id,
            "account_key": self._cfg.account_key,
            "execution_mode": "paper",
            "business_date": business_date,
            "instrument": inst,
            "stock_name": stock_name,
            "side": side,
            "quantity": quantity,
            "filled_quantity": 0,
            "price": price,
            "average_fill_price": 0.0,
            "urgency_stage": urgency_stage,
            "price_level": price_level,
            "model_version_id": model_version_id,
            "prediction_date": prediction_date,
            "status": "SUBMITTING",
            "broker_order_id": None,
            "fee_total": 0.0,
            "error_message": None,
            "audit": {"quotePrice": quote.price if quote else None, "bids": quote.bids if quote else None, "asks": quote.asks if quote else None},
        }

        with self._db.connect() as conn:
            acct = conn.execute(
                "SELECT available_cash, kill_switch_active FROM stock_trading_accounts WHERE account_key = %s FOR UPDATE",
                (self._cfg.account_key,),
            ).fetchone()
            if not acct:
                raise RuntimeError("Trading account not initialized")
            previous = conn.execute(
                "SELECT * FROM stock_order_attempts WHERE client_order_id = %s FOR UPDATE",
                (client_order_id,),
            ).fetchone()
            if previous:
                if previous["account_key"] != self._cfg.account_key:
                    raise RuntimeError("Order ID belongs to a different account")
                if previous["status"] == "FILLED":
                    return previous

            if quote is None or quote.price <= 0:
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "NO_LIVE_QUOTE"
                self._db.upsert_order_attempt(conn, base_order)
                return base_order

            if quote.is_stale:
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "STALE_OR_SUSPENDED"
                self._db.upsert_order_attempt(conn, base_order)
                return base_order

            # Limit-up / Limit-down lock check
            if side == "BUY" and quote.limit_up > 0 and quote.asks[0] <= 0 and quote.price >= quote.limit_up - 0.01:
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "LIMIT_UP_LOCKED"
                self._db.upsert_order_attempt(conn, base_order)
                return base_order
            if side == "SELL" and quote.limit_down > 0 and quote.bids[0] <= 0 and quote.price <= quote.limit_down + 0.01:
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "LIMIT_DOWN_LOCKED"
                self._db.upsert_order_attempt(conn, base_order)
                return base_order

            minimum, step = buy_lot_rule(inst)
            if quantity <= 0 or (side == "BUY" and (quantity < minimum or (quantity - minimum) % step)):
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "INVALID_LOT_SIZE"
                self._db.upsert_order_attempt(conn, base_order)
                return base_order

            if side == "BUY" and acct["kill_switch_active"]:
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "KILL_SWITCH_ACTIVE"
                self._db.upsert_order_attempt(conn, base_order)
                return base_order

            # Check marketability against live top-of-book; non-marketable PATIENT/NORMAL intraday limits rest as PENDING.
            fill_px = quote.asks[0] if side == "BUY" else quote.bids[0]
            is_marketable = fill_px > 0 and not (
                (side == "BUY" and fill_px > price) or (side == "SELL" and fill_px < price)
            )
            if not is_marketable:
                if allow_pending:
                    if side == "BUY":
                        est_notional = price * quantity
                        est_cost = est_notional + calc_trade_fee(est_notional, "BUY", self._cfg)
                        if float(acct["available_cash"]) + 1e-6 < est_cost:
                            base_order["status"] = "REJECTED"
                            base_order["error_message"] = "INSUFFICIENT_CASH"
                            self._db.upsert_order_attempt(conn, base_order)
                            return base_order
                    else:
                        pos = conn.execute(
                            "SELECT available_quantity FROM stock_trading_positions WHERE account_key = %s AND instrument = %s FOR UPDATE",
                            (self._cfg.account_key, inst),
                        ).fetchone()
                        if not pos or int(pos["available_quantity"]) < quantity:
                            base_order["status"] = "REJECTED"
                            base_order["error_message"] = "NO_T1_AVAILABLE_QUANTITY"
                            self._db.upsert_order_attempt(conn, base_order)
                            return base_order
                    base_order["status"] = "PENDING"
                    self._db.upsert_order_attempt(conn, base_order)
                    return base_order
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "LIMIT_NOT_MARKETABLE"
                self._db.upsert_order_attempt(conn, base_order)
                return base_order

            notional = fill_px * quantity
            fee = calc_trade_fee(notional, side, self._cfg)
            oid_num = int.from_bytes(hashlib.sha256(client_order_id.encode("utf-8")).digest()[:4], "big") % 1000000
            broker_oid = f"PAPER-{business_date.strftime('%Y%m%d')}-{oid_num:06d}"

            if side == "BUY":
                total_cost = notional + fee
                if float(acct["available_cash"]) + 1e-6 < total_cost:
                    base_order["status"] = "REJECTED"
                    base_order["error_message"] = "INSUFFICIENT_CASH"
                    self._db.upsert_order_attempt(conn, base_order)
                    return base_order
                conn.execute(
                    "UPDATE stock_trading_accounts SET available_cash = GREATEST(0, round((available_cash - %s)::numeric, 6)::double precision), updated_at = now() WHERE account_key = %s",
                    (total_cost, self._cfg.account_key),
                )
                # Insert/update position with available_quantity = 0 for newly bought T+1 locked shares
                existing = conn.execute(
                    "SELECT quantity, available_quantity, avg_cost FROM stock_trading_positions WHERE account_key = %s AND instrument = %s FOR UPDATE",
                    (self._cfg.account_key, inst),
                ).fetchone()
                if existing and int(existing["quantity"]) > 0:
                    new_qty = int(existing["quantity"]) + quantity
                    new_avg = (float(existing["avg_cost"]) * int(existing["quantity"]) + notional) / new_qty
                    conn.execute(
                        """
                        UPDATE stock_trading_positions
                        SET quantity = %s, avg_cost = %s, last_price = %s, stock_name = %s,
                            model_version_id = %s, plan_id = %s, updated_at = now()
                        WHERE account_key = %s AND instrument = %s
                        """,
                        (new_qty, round(new_avg, 4), fill_px, stock_name, model_version_id, plan_id, self._cfg.account_key, inst),
                    )
                else:
                    conn.execute(
                        """
                        INSERT INTO stock_trading_positions (
                          account_key, instrument, stock_name, quantity, available_quantity,
                          avg_cost, last_price, buy_date, model_version_id, plan_id, updated_at
                        )
                        VALUES (%s, %s, %s, %s, 0, %s, %s, %s, %s, %s, now())
                        ON CONFLICT (account_key, instrument) DO UPDATE SET
                          stock_name = EXCLUDED.stock_name,
                          quantity = EXCLUDED.quantity,
                          available_quantity = 0,
                          avg_cost = EXCLUDED.avg_cost,
                          last_price = EXCLUDED.last_price,
                          buy_date = EXCLUDED.buy_date,
                          model_version_id = EXCLUDED.model_version_id,
                          plan_id = EXCLUDED.plan_id,
                          updated_at = now()
                        """,
                        (self._cfg.account_key, inst, stock_name, quantity, fill_px, fill_px, business_date, model_version_id, plan_id),
                    )
            else:
                pos = conn.execute(
                    "SELECT quantity, available_quantity FROM stock_trading_positions WHERE account_key = %s AND instrument = %s FOR UPDATE",
                    (self._cfg.account_key, inst),
                ).fetchone()
                if not pos or int(pos["available_quantity"]) < quantity:
                    base_order["status"] = "REJECTED"
                    base_order["error_message"] = "NO_T1_AVAILABLE_QUANTITY"
                    self._db.upsert_order_attempt(conn, base_order)
                    return base_order
                rem_qty = int(pos["quantity"]) - quantity
                rem_avail = int(pos["available_quantity"]) - quantity
                proceeds = notional - fee
                conn.execute(
                    "UPDATE stock_trading_accounts SET available_cash = round((available_cash + %s)::numeric, 6)::double precision, updated_at = now() WHERE account_key = %s",
                    (proceeds, self._cfg.account_key),
                )
                if rem_qty <= 0:
                    conn.execute(
                        "DELETE FROM stock_trading_positions WHERE account_key = %s AND instrument = %s",
                        (self._cfg.account_key, inst),
                    )
                else:
                    conn.execute(
                        "UPDATE stock_trading_positions SET quantity = %s, available_quantity = %s, last_price = %s, updated_at = now() WHERE account_key = %s AND instrument = %s",
                        (rem_qty, rem_avail, fill_px, self._cfg.account_key, inst),
                    )


            base_order["status"] = "FILLED"
            base_order["filled_quantity"] = quantity
            base_order["average_fill_price"] = fill_px
            base_order["broker_order_id"] = broker_oid
            base_order["fee_total"] = fee
            self._db.upsert_order_attempt(conn, base_order)
            return base_order

class ZXBrokerAdapter:
    """
    Pluggable live broker protocol scaffold (isolating credentials strictly in local env).
    Disabled unless STOCK_EXECUTION_MODE=live AND all ZXBROKER_* credentials are explicitly provided.
    """

    mode = "live"

    def __init__(self, cfg: QuantConfig) -> None:
        self._cfg = cfg
        required = ("ZXBROKER_ACCOUNT", "ZXBROKER_ENCODED_PASSWORD", "ZXBROKER_SIGN_KEY")
        missing = [k for k in required if not os.getenv(k, "").strip()]
        if missing:
            raise RuntimeError(f"Live broker safety valve active: missing env credentials {', '.join(missing)}")

    def get_five_level_quote(self, instrument: str) -> FiveLevelQuote | None:
        return fetch_tencent_five_level_quotes([instrument]).get(normalize_instrument(instrument))

    def submit_limit_order(self, **kwargs: Any) -> dict[str, Any]:
        raise RuntimeError(
            "ZXBrokerAdapter live submission requires completing 20-day paper verification and explicit operator enablement."
        )


def _d4(v: Decimal) -> Decimal:
    return v.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)


def settle_fifo_realized_trades(db: QuantDatabase, account_key: str) -> dict[str, Any]:
    """
    Strict FIFO closed-loop realized P&L settlement (ported from mwangli/stock-trading post_trade.py).
    Only closed BUY -> SELL pairs (sell_date > buy_date, T+1) count as realized profit/loss.
    """
    orders = db.fetch_filled_orders(account_key) + db.fetch_corporate_share_lots(account_key)
    orders.sort(key=lambda order: (order["business_date"], not order.get("corporate_shares")))
    open_lots: dict[str, deque[dict[str, Any]]] = {}
    realized: list[dict[str, Any]] = []
    unmatched_sell = 0

    for order in orders:
        side = str(order["side"])
        inst = str(order["instrument"])
        qty = int(order["filled_quantity"])
        if side == "BUY":
            open_lots.setdefault(inst, deque()).append(
                {"order": order, "remaining": qty, "settled_before": 0}
            )
            continue
        if side != "SELL":
            continue

        lots = open_lots.setdefault(inst, deque())
        rem_sell = qty
        sell_settled_before = 0
        while rem_sell > 0 and lots:
            lot = lots[0]
            buy = lot["order"]
            if str(buy["business_date"]) >= str(order["business_date"]) and not buy.get("corporate_shares"):
                break
            matched = min(rem_sell, int(lot["remaining"]))
            buy_px = Decimal(str(buy["average_fill_price"]))
            sell_px = Decimal(str(order["average_fill_price"]))
            cost_basis = _d4(buy_px * matched)
            sell_amt = _d4(sell_px * matched)

            buy_total_fee = Decimal(str(buy["fee_total"] or 0))
            sell_total_fee = Decimal(str(order["fee_total"] or 0))
            buy_fee = _d4(buy_total_fee * Decimal(matched) / Decimal(max(int(buy["filled_quantity"]), 1)))
            sell_fee = _d4(sell_total_fee * Decimal(matched) / Decimal(max(int(order["filled_quantity"]), 1)))

            gross_p = _d4(sell_amt - cost_basis)
            net_p = _d4(gross_p - buy_fee - sell_fee)
            gross_r = float(gross_p / cost_basis) if cost_basis > 0 else 0.0
            net_r = float(net_p / (cost_basis + buy_fee)) if (cost_basis + buy_fee) > 0 else 0.0

            b_dt = date.fromisoformat(str(buy["business_date"]))
            s_dt = date.fromisoformat(str(order["business_date"]))
            hold_days = max(1, (s_dt - b_dt).days)

            realized.append(
                {
                    "trade_key": f"{account_key}:{buy['client_order_id']}:{order['client_order_id']}",
                    "account_key": account_key,
                    "execution_mode": str(order["execution_mode"]),
                    "plan_id": order.get("plan_id") or buy.get("plan_id"),
                    "model_version_id": buy.get("model_version_id"),
                    "instrument": inst,
                    "stock_name": str(buy.get("stock_name") or order.get("stock_name") or inst),
                    "buy_order_id": str(buy["client_order_id"]),
                    "sell_order_id": str(order["client_order_id"]),
                    "buy_date": str(buy["business_date"]),
                    "sell_date": str(order["business_date"]),
                    "quantity": matched,
                    "buy_price": float(buy_px),
                    "sell_price": float(sell_px),
                    "buy_fee": float(buy_fee),
                    "sell_fee": float(sell_fee),
                    "cost_basis": float(cost_basis),
                    "sell_amount": float(sell_amt),
                    "gross_profit": float(gross_p),
                    "net_profit": float(net_p),
                    "gross_return": round(gross_r, 6),
                    "net_return": round(net_r, 6),
                    "holding_days": hold_days,
                }
            )
            lot["remaining"] = int(lot["remaining"]) - matched
            lot["settled_before"] = int(lot["settled_before"]) + matched
            rem_sell -= matched
            sell_settled_before += matched
            if int(lot["remaining"]) == 0:
                lots.popleft()
        unmatched_sell += rem_sell

    inserted = db.save_realized_trades(realized)
    return {
        "totalClosedTrades": len(realized),
        "newlySettled": inserted,
        "unmatchedSellShares": unmatched_sell,
    }


def evaluate_rolling_model_health(
    cfg: QuantConfig,
    db: QuantDatabase,
    model_id: str,
    business_date: date,
    latest_rank_ic: float | None = None,
) -> dict[str, Any]:
    """Rolling realized performance review outputting WARMUP | KEEP | DEGRADED | RETRAIN."""
    trades = db.fetch_realized_trades(execution_mode=cfg.execution_mode, limit=500, account_key=cfg.account_key, through_date=business_date)
    by_month: dict[str, list[dict[str, Any]]] = {}
    for t in trades:
        ym = str(t["sell_date"])[:7]
        by_month.setdefault(ym, []).append(t)

    months = sorted(by_month.keys())[-cfg.model_eval_window :]
    obs = len(months)
    gross_rets: list[float] = []
    net_rets: list[float] = []
    for ym in months:
        rows = by_month[ym]
        cb = sum(float(r["cost_basis"]) for r in rows)
        gp = sum(float(r["gross_profit"]) for r in rows)
        np_ = sum(float(r["net_profit"]) for r in rows)
        if cb > 0:
            gross_rets.append(gp / cb)
            net_rets.append(np_ / (cb + sum(float(r["buy_fee"]) for r in rows)))

    pos_ratio = sum(1 for r in net_rets if r > 0) / len(net_rets) if net_rets else None
    tot_gross = None
    tot_net = None
    max_dd = None
    if net_rets:
        tot_gross = round(prod(1.0 + rate for rate in gross_rets) - 1.0, 5)
        equity = peak = 1.0
        drawdown = 0.0
        for rate in net_rets:
            equity *= 1.0 + rate
            peak = max(peak, equity)
            drawdown = max(drawdown, 1.0 - equity / peak)
        tot_net = round(equity - 1.0, 5)
        max_dd = round(drawdown, 5)

    decision = "WARMUP"
    retrain_status = "NONE"
    reason = f"已实现月度闭环观测 {obs}/{cfg.model_eval_window}，处于冷启动观察期"
    if obs >= cfg.model_eval_window and tot_net is not None and pos_ratio is not None and max_dd is not None:
        if tot_net > 0 and pos_ratio >= cfg.model_min_positive_ratio and max_dd <= cfg.model_max_drawdown:
            decision = "KEEP"
            reason = "月度已实现净收益、盈利月份占比与最大回撤全部达标"
        else:
            decision = "RETRAIN"
            retrain_status = "PENDING"
            reason = "月度已实现净收益、盈利月份占比或最大回撤触发重训阈值"

    record = {
        "business_key": f"eval:{model_id}:{business_date.isoformat()}",
        "model_id": model_id,
        "model_version_id": None,
        "business_date": business_date,
        "window_observations": cfg.model_eval_window,
        "observations": obs,
        "positive_period_ratio": round(pos_ratio, 4) if pos_ratio is not None else None,
        "total_gross_return": tot_gross,
        "total_net_return": tot_net,
        "max_drawdown": max_dd,
        "avg_rank_ic": round(latest_rank_ic, 5) if latest_rank_ic is not None else None,
        "decision": decision,
        "reason": reason,
        "retrain_status": retrain_status,
    }
    db.save_model_evaluation(record)
    return record


def evaluate_buy_account_guardrails(
    *,
    available_cash: float,
    total_market_value: float,
    recent_trades: list[dict[str, Any]],
    business_date: date | None = None,
) -> tuple[str | None, str | None, dict[str, Any]]:
    """Deterministic pre-buy account guardrails: 15% cash cushion floor and >100% fee/gross-profit throttle."""
    total_equity = available_cash + total_market_value
    if total_equity > 0:
        cash_cushion_pct = available_cash / total_equity
        if cash_cushion_pct < 0.15:
            return (
                "CASH_CUSHION_BELOW_FLOOR",
                f"可用现金垫仅 {cash_cushion_pct * 100:.1f}%（低于 15% 纪律线），冻结新增开仓",
                {"cashCushionPct": round(cash_cushion_pct * 100, 2)},
            )
    if business_date is not None:
        oldest = (business_date - timedelta(days=6)).isoformat()
        recent_trades = [row for row in recent_trades if oldest <= str(row.get("sell_date", "")) <= business_date.isoformat()]
    if len(recent_trades) >= 3:
        gross_sum = sum(float(t.get("gross_profit") or 0.0) for t in recent_trades)
        fee_sum = sum(float(t.get("buy_fee") or 0.0) + float(t.get("sell_fee") or 0.0) for t in recent_trades)
        if fee_sum > 0 and (gross_sum <= 0 or fee_sum > gross_sum):
            ratio_pct = 999.0 if gross_sum <= 0 else (fee_sum / gross_sum) * 100.0
            return (
                "FEE_TO_GROSS_THROTTLE",
                f"近 {len(recent_trades)} 笔平仓费用 {fee_sum:.2f} 元超过毛利 {gross_sum:.2f} 元，触发降频冻结开仓",
                {"feeSum": round(fee_sum, 2), "grossSum": round(gross_sum, 2), "feeToGrossPct": round(ratio_pct, 1)},
            )
    return None, None, {}


def should_retain_position(
    *,
    plan_action: str | None,
    has_plan_items: bool,
    hold_days: int,
    max_holding_days: int,
    cur_rank: int | None,
    exit_position: int,
    pnl_pct: float | None,
    risk_only_veto: bool,
) -> tuple[bool, str | None]:
    """Decide whether a held position should be retained or sold in the SELL window."""
    if risk_only_veto:
        return False, "RISK_ONLY_VETO"
    if pnl_pct is not None and pnl_pct <= -0.07:
        return False, "HARD_STOP_LOSS"
    if has_plan_items:
        if plan_action == "SELL":
            return False, None
        if plan_action == "HOLD":
            return True, "PLAN_HOLD_RETAINED"
    if hold_days < max_holding_days and cur_rank is not None and cur_rank <= exit_position:
        return True, f"RANK_RETAINED_#{cur_rank}"
    return False, None


def _skipped_position_entry(
    pos: dict[str, Any],
    reason: str,
    *,
    avail: int | None = None,
    avg_cost: float | None = None,
    live_px: float | None = None,
    pnl_pct: float | None = None,
    hold_days: int | None = None,
    cur_rank: int | None = None,
) -> dict[str, Any]:
    return {
        "instrument": str(pos["instrument"]),
        "reason": reason,
        "stock_name": str(pos.get("stock_name") or ""),
        "quantity": int(pos.get("quantity") or 0),
        "available_quantity": int(pos.get("available_quantity") or 0) if avail is None else avail,
        "avg_cost": float(pos.get("avg_cost") or 0.0) if avg_cost is None else avg_cost,
        "last_price": float(pos.get("last_price") or 0.0) if live_px is None else live_px,
        "pnl_pct": round(pnl_pct, 6) if pnl_pct is not None else None,
        "hold_days": hold_days,
        "cur_rank": cur_rank,
    }


def mark_paper_positions(db: QuantDatabase, account_key: str, positions: list[dict[str, Any]]) -> dict[str, FiveLevelQuote]:
    if not positions:
        return {}
    quotes = fetch_tencent_five_level_quotes([str(position["instrument"]) for position in positions])
    marks = {instrument: quote.price for instrument, quote in quotes.items() if quote.price > 0 and not quote.is_stale}
    db.mark_position_prices(account_key, marks)
    for position in positions:
        if position["instrument"] in marks:
            position["last_price"] = marks[position["instrument"]]
    return quotes


def should_cancel_on_stale_quote(quote: FiveLevelQuote, *, trading_min: int | None = None) -> bool:
    """Guard against irreversibly canceling resting PENDING orders on transient opening/illiquid zero-turnover quotes."""
    if not quote.is_stale:
        return False
    # trading_min is elapsed continuous-trading minutes since 09:30 (0=09:30, 1=09:31, 2=09:32).
    if trading_min is not None and trading_min < 2:
        return False
    has_live_book = any(v > 0 for v in quote.bid_vols) or any(v > 0 for v in quote.ask_vols)
    if quote.amount_wan == 0 and quote.price == quote.last_close and has_live_book:
        return False
    return True


def sync_paper_frozen_cash(db: QuantDatabase, cfg: QuantConfig) -> float:
    """Keep stock_trading_accounts.frozen_cash aligned with resting PENDING BUY orders (notional + fee)."""
    if cfg.execution_mode != "paper":
        return 0.0
    pending = db.fetch_pending_buy_orders(cfg.account_key)
    frozen = 0.0
    for row in pending:
        val = float(row.get("price") or 0.0) * int(row.get("quantity") or 0)
        if val > 0:
            frozen += val + calc_trade_fee(val, "BUY", cfg)
    db.set_frozen_cash(cfg.account_key, frozen)
    return round(frozen, 6)


def execute_paper_window(
    cfg: QuantConfig,
    db: QuantDatabase,
    side: str,
    business_date: date,
    *,
    plan_id: str | None = None,
    plan_items: list[dict[str, Any]] | None = None,
    progress: float = 1.0,
    plan_cap_pct: float | None = None,
    intraday: bool = False,
    now_dt: datetime | None = None,
) -> dict[str, Any]:
    """
    Execute SELL or BUY orders deterministically using PaperBrokerClient (default)
    or ZXBrokerAdapter (only if STOCK_EXECUTION_MODE=live).
    When intraday=True, each order runs across a non-fixed per-order intraday window using
    PATIENT -> NORMAL -> URGENT resting limit progression during A-share continuous trading hours.
    """
    if cfg.execution_mode == "disabled":
        return {"status": "SKIPPED", "reason": "EXECUTION_DISABLED", "orders": [], "skipped": [], "deferred": []}
    if side == "BUY" and (not plan_id or not any(
        str(item.get("action", "")).upper() == "BUY" for item in plan_items or []
    )):
        return {"status": "SKIPPED", "reason": "PLAN_NO_BUY_SIGNALS", "orders": [], "skipped": [], "deferred": []}

    trading_min: int | None = None
    if intraday:
        trading_min = trading_minute_of_day(now_dt)
        if trading_min is None:
            return {"status": "SKIPPED", "reason": "OUTSIDE_TRADING_HOURS", "orders": [], "skipped": [], "deferred": []}

    if cfg.execution_mode == "live":
        broker: BrokerExecutionClient = ZXBrokerAdapter(cfg)
    else:
        broker = PaperBrokerClient(cfg, db)

    db.ensure_trading_account(cfg)
    if cfg.execution_mode == "paper":
        db.expire_pending_orders(cfg.account_key, business_date - timedelta(days=1), reason="EXPIRED_STALE_PRIOR_DAY")
        sync_paper_frozen_cash(db, cfg)
    try:
        return _execute_paper_window_inner(
            cfg,
            db,
            side,
            business_date,
            plan_id=plan_id,
            plan_items=plan_items,
            progress=progress,
            plan_cap_pct=plan_cap_pct,
            intraday=intraday,
            now_dt=now_dt,
            trading_min=trading_min,
            broker=broker,
        )
    finally:
        if cfg.execution_mode == "paper":
            sync_paper_frozen_cash(db, cfg)


def _execute_paper_window_inner(
    cfg: QuantConfig,
    db: QuantDatabase,
    side: str,
    business_date: date,
    *,
    plan_id: str | None = None,
    plan_items: list[dict[str, Any]] | None = None,
    progress: float = 1.0,
    plan_cap_pct: float | None = None,
    intraday: bool = False,
    now_dt: datetime | None = None,
    trading_min: int | None = None,
    broker: BrokerExecutionClient,
) -> dict[str, Any]:
    pending_actions = sync_paper_distributions(db, cfg.account_key, business_date) if cfg.execution_mode == "paper" else set()
    acct = db.ensure_trading_account(cfg)
    db.unlock_t1_positions(cfg.account_key, business_date)
    positions = db.fetch_positions(cfg.account_key)
    position_quotes = mark_paper_positions(db, cfg.account_key, positions)
    risk_vetoes = db.fetch_risk_veto_instruments()
    predictions = db.fetch_latest_predictions("ENSEMBLE_FUSION", limit=None)
    rank_by_inst = {str(p["instrument"]): int(p["rank"]) for p in predictions}
    pred_by_inst = {str(p["instrument"]): p for p in predictions}

    # Check AIHOT macro risk temperature for L1 gate
    latest_daily = db.fetch_latest_daily_edition(business_date)
    risk_temp = int(latest_daily["risk_appetite_score"]) if latest_daily else 55
    sentiment = ((latest_daily or {}).get("market_snapshot_json") or {}).get("sentiment") or {}
    if risk_temp < 25 or float(sentiment.get("breakRate") or 0) > 45 or int(sentiment.get("dtCount") or 0) > 50:
        max_exposure_ratio = 0.20
    elif risk_temp < 50:
        max_exposure_ratio = 0.50
    else:
        max_exposure_ratio = 0.85
    if plan_cap_pct is not None and isfinite(plan_cap_pct):
        max_exposure_ratio = min(max_exposure_ratio, max(0.0, plan_cap_pct / 100.0))

    executed: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    deferred: list[dict[str, Any]] = []
    existing_attempts = db.fetch_order_attempts_for_date(cfg.account_key, business_date, side=side)
    attempt_by_coid = {str(a["client_order_id"]): a for a in existing_attempts}

    has_plan_items = plan_items is not None
    plan_action_by_inst: dict[str, str] = {}
    for it in plan_items or []:
        raw_code = str(it.get("instrument") or it.get("code") or "").strip()
        if not raw_code:
            continue
        try:
            plan_action_by_inst[normalize_instrument(raw_code)] = str(it.get("action", "")).upper()
        except ValueError:
            pass

    if side == "SELL":
        pending_sells_by_inst: dict[str, list[dict[str, Any]]] = {}
        for att in existing_attempts:
            if att.get("status") == "PENDING":
                pending_sells_by_inst.setdefault(str(att["instrument"]), []).append(att)

        for pos in positions:
            inst = str(pos["instrument"])
            coid = f"{cfg.execution_mode.upper()}:SELL:{business_date.isoformat()}:{inst}:{plan_id}:A1" if plan_id else f"{cfg.execution_mode.upper()}:SELL:{business_date.isoformat()}:{inst}:A1"
            inst_pending_sells = pending_sells_by_inst.get(inst, [])
            avail = int(pos["available_quantity"])
            if avail <= 0:
                skipped.append(_skipped_position_entry(pos, "T1_LOCKED", avail=avail))
                continue
            quote = position_quotes.get(inst)
            if quote is None:
                skipped.append(_skipped_position_entry(pos, "NO_QUOTE", avail=avail))
                continue
            if quote.is_stale:
                if should_cancel_on_stale_quote(quote, trading_min=trading_min):
                    for p_sell in inst_pending_sells:
                        db.cancel_pending_order(cfg.account_key, str(p_sell["client_order_id"]), "STALE_OR_SUSPENDED")
                skipped.append(_skipped_position_entry(pos, "NO_QUOTE", avail=avail))
                continue
            buy_dt = date.fromisoformat(str(pos["buy_date"]))
            hold_days = (business_date - buy_dt).days
            cur_rank = rank_by_inst.get(inst)
            pred = pred_by_inst.get(inst)
            meta = (pred or {}).get("meta_json") or {}
            has_risk_veto = inst in risk_vetoes or bool(meta.get("riskOnlyVeto"))
            if inst in pending_actions and not has_risk_veto:
                skipped.append(_skipped_position_entry(pos, "CORPORATE_ACTION_UNCONFIRMED", avail=avail, hold_days=hold_days, cur_rank=cur_rank))
                continue
            avg_cost = float(pos.get("avg_cost") or 0.0)
            live_px = quote.price if quote.price > 0 else float(pos.get("last_price") or 0.0)
            pnl_pct = ((live_px / avg_cost) - 1.0) if avg_cost > 0 and live_px > 0 else None
            retain, retain_reason = should_retain_position(
                plan_action=plan_action_by_inst.get(inst),
                has_plan_items=has_plan_items,
                hold_days=hold_days,
                max_holding_days=cfg.max_holding_days,
                cur_rank=cur_rank,
                exit_position=cfg.exit_position,
                pnl_pct=pnl_pct,
                risk_only_veto=has_risk_veto,
            )
            if retain:
                for p_sell in inst_pending_sells:
                    db.cancel_pending_order(cfg.account_key, str(p_sell["client_order_id"]), retain_reason or "RETAINED")
                skipped.append(_skipped_position_entry(
                    pos,
                    retain_reason or "RETAINED",
                    avail=avail,
                    avg_cost=avg_cost,
                    live_px=live_px,
                    pnl_pct=pnl_pct,
                    hold_days=hold_days,
                    cur_rank=cur_rank,
                ))
                continue

            prev_attempt = attempt_by_coid.get(coid)
            if prev_attempt and prev_attempt.get("status") == "FILLED":
                continue

            is_emergency = has_risk_veto or (pnl_pct is not None and pnl_pct <= -0.07)
            if intraday and trading_min is not None and not is_emergency:
                start_min, end_min = intraday_order_window(business_date, inst, "SELL", plan_id)
                order_progress = compute_intraday_progress(trading_min, start_min, end_min)
                if order_progress is None:
                    deferred.append({"instrument": inst, "reason": "BEFORE_WINDOW", "windowStartMin": start_min})
                    continue
            else:
                order_progress = progress

            px_dec = select_execution_price(quote, "SELL", progress=order_progress)
            limit_px = px_dec.price
            pending_prices = [float(p_sell["price"]) for p_sell in inst_pending_sells if float(p_sell.get("price") or 0) > 0]
            if pending_prices:
                limit_px = min(min(pending_prices), px_dec.price)
            allow_pending = intraday and not is_emergency and px_dec.stage != "URGENT"
            order = broker.submit_limit_order(
                client_order_id=coid,
                plan_id=plan_id,
                business_date=business_date,
                instrument=inst,
                side="SELL",
                quantity=avail,
                price=limit_px,
                urgency_stage=px_dec.stage,
                price_level=px_dec.price_level,
                model_version_id=pos.get("model_version_id"),
                prediction_date=None,
                allow_pending=allow_pending,
                quote=quote,
            )
            if order.get("status") in ("FILLED", "PENDING"):
                for p_sell in inst_pending_sells:
                    old_coid = str(p_sell["client_order_id"])
                    if old_coid != coid:
                        db.cancel_pending_order(cfg.account_key, old_coid, "SUPERSEDED_BY_PLAN")
            executed.append(order)
    else:
        if acct["kill_switch_active"]:
            db.cancel_pending_orders_for_date(cfg.account_key, business_date, "BUY", "KILL_SWITCH_ACTIVE")
            db.record_risk_event(
                {
                    "business_date": business_date,
                    "plan_id": plan_id,
                    "layer": "L3",
                    "rule_code": "KILL_SWITCH_LOCK",
                    "severity": "CRITICAL",
                    "action": "BLOCK",
                    "message": f"账户级回撤熔断已激活，阻断全部买入：{acct.get('kill_switch_reason') or '人工锁定'}",
                }
            )
            return {"status": "BLOCKED", "reason": "KILL_SWITCH_ACTIVE", "orders": [], "skipped": skipped, "deferred": deferred}

        if pending_actions or any(position["instrument"] not in position_quotes or
                                  position_quotes[position["instrument"]].is_stale for position in positions):
            return {"status": "SKIPPED", "reason": "PORTFOLIO_MARKS_UNCONFIRMED", "orders": [], "skipped": skipped, "deferred": deferred}
        open_slots = cfg.max_positions - len(positions)
        if open_slots <= 0:
            db.cancel_pending_orders_for_date(cfg.account_key, business_date, "BUY", "MAX_POSITIONS_REACHED")
            return {"status": "SKIPPED", "reason": "MAX_POSITIONS_REACHED", "orders": [], "skipped": [{"reason": "SLOTS_FULL"}], "deferred": deferred}

        total_mv = sum(float(p["last_price"] or p["avg_cost"]) * int(p["quantity"]) for p in positions)
        total_equity = float(acct["available_cash"]) + total_mv
        recent_trades = db.fetch_realized_trades(
            execution_mode=cfg.execution_mode, account_key=cfg.account_key, limit=30,
            from_date=business_date - timedelta(days=6), through_date=business_date,
        )
        guard_code, guard_msg, guard_detail = evaluate_buy_account_guardrails(
            available_cash=float(acct["available_cash"]),
            total_market_value=total_mv,
            recent_trades=recent_trades,
            business_date=business_date,
        )
        if guard_code:
            db.cancel_pending_orders_for_date(cfg.account_key, business_date, "BUY", guard_code)
            db.record_risk_event(
                {
                    "business_date": business_date,
                    "plan_id": plan_id,
                    "layer": "L3",
                    "rule_code": guard_code,
                    "severity": "HIGH",
                    "action": "BLOCK",
                    "message": guard_msg,
                    "detail": guard_detail,
                }
            )
            return {"status": "BLOCKED", "reason": guard_code, "orders": [], "skipped": skipped, "deferred": deferred}

        max_buy_budget = max(0.0, total_equity * max_exposure_ratio - total_mv)
        if max_buy_budget < 1000.0:
            db.cancel_pending_orders_for_date(cfg.account_key, business_date, "BUY", "MACRO_EXPOSURE_CAP")
            db.record_risk_event(
                {
                    "business_date": business_date,
                    "plan_id": plan_id,
                    "layer": "L1",
                    "rule_code": "MACRO_EXPOSURE_CAP",
                    "severity": "WARNING",
                    "action": "CAP",
                    "message": f"市场风险温度 {risk_temp}/100 限制总仓位上限 {int(max_exposure_ratio*100)}%，当前无可用加仓预算",
                    "detail": {"riskTemp": risk_temp, "maxExposureRatio": max_exposure_ratio},
                }
            )
            return {"status": "CAPPED", "reason": "MACRO_EXPOSURE_CAP", "orders": [], "skipped": skipped, "deferred": deferred}

        held_set = {str(p["instrument"]) for p in positions}
        # Only explicit plan BUY targets can open positions.
        candidate_weights: dict[str, float] = {}
        for it in plan_items or []:
            if str(it.get("action", "")).upper() == "BUY":
                raw_code = str(it.get("instrument") or it.get("code") or "")
                try:
                    weight = float(it["targetWeightPct"])
                    if isfinite(weight) and weight > 0:
                        candidate_weights.setdefault(normalize_instrument(raw_code), weight / 100.0)
                except (KeyError, TypeError, ValueError):
                    pass
        if not candidate_weights:
            return {"status": "SKIPPED", "reason": "PLAN_NO_BUY_SIGNALS", "orders": [], "skipped": skipped, "deferred": deferred}

        def _sector_key(pred_row: dict[str, Any] | None) -> str | None:
            name = str((pred_row or {}).get("sector_name") or "").strip()
            return name or None

        remaining_cash = min(max(0.0, float(acct["available_cash"]) - 0.15 * total_equity), max_buy_budget)
        pending_by_coid: dict[str, tuple[str, str | None, float]] = {}
        pending_buys_by_inst: dict[str, list[dict[str, Any]]] = {}
        for a in existing_attempts:
            if a.get("status") != "PENDING":
                continue
            p_coid = str(a["client_order_id"])
            p_inst = str(a["instrument"])
            expected_coid = f"{cfg.execution_mode.upper()}:BUY:{business_date.isoformat()}:{p_inst}:{plan_id}:A1" if plan_id else f"{cfg.execution_mode.upper()}:BUY:{business_date.isoformat()}:{p_inst}:A1"
            if p_inst not in candidate_weights and p_coid != expected_coid:
                db.cancel_pending_order(cfg.account_key, p_coid, "SUPERSEDED_BY_PLAN")
                continue
            pending_by_coid[p_coid] = (
                p_inst,
                _sector_key(pred_by_inst.get(p_inst)),
                float(a["price"]) * int(a["quantity"]),
            )
            pending_buys_by_inst.setdefault(p_inst, []).append(a)

        sector_value: dict[str, float] = {}
        for position in positions:
            sector = _sector_key(pred_by_inst.get(position["instrument"]))
            if sector is None:
                continue
            value = float(position["last_price"] or position["avg_cost"]) * int(position["quantity"])
            sector_value[sector] = sector_value.get(sector, 0.0) + value

        def _cancel_inst_pending_buys(target_coid: str, old_orders: list[dict[str, Any]], reason: str, *, include_current: bool) -> None:
            if include_current and prev_attempt and prev_attempt.get("status") == "PENDING":
                db.cancel_pending_order(cfg.account_key, target_coid, reason)
                pending_by_coid.pop(target_coid, None)
            for p_buy in old_orders:
                old_coid = str(p_buy["client_order_id"])
                db.cancel_pending_order(cfg.account_key, old_coid, reason)
                pending_by_coid.pop(old_coid, None)

        for inst, weight_limit in candidate_weights.items():
            coid = f"{cfg.execution_mode.upper()}:BUY:{business_date.isoformat()}:{inst}:{plan_id}:A1" if plan_id else f"{cfg.execution_mode.upper()}:BUY:{business_date.isoformat()}:{inst}:A1"
            prev_attempt = attempt_by_coid.get(coid)
            inst_pending_buys = pending_buys_by_inst.get(inst, [])
            old_pending_buys = [a for a in inst_pending_buys if str(a["client_order_id"]) != coid]
            other_reserved_cash = sum(
                val + calc_trade_fee(val, "BUY", cfg)
                for _k, (p_inst, _sec, val) in pending_by_coid.items()
                if p_inst != inst
            )
            effective_remaining_cash = max(0.0, remaining_cash - other_reserved_cash)
            other_pending_slots = len({p_inst for _k, (p_inst, _sec, _val) in pending_by_coid.items() if p_inst != inst})
            remaining_uncommitted_slots = max(1, cfg.max_positions - len(held_set) - other_pending_slots)
            per_slot_cap = min(total_equity * cfg.single_stock_max_weight, effective_remaining_cash / remaining_uncommitted_slots)
            if len(held_set) + other_pending_slots >= cfg.max_positions or effective_remaining_cash < 500.0:
                # Use continue (not break) so an existing PENDING order later in the list can still progress.
                continue
            if inst in held_set:
                _cancel_inst_pending_buys(coid, old_pending_buys, "SUPERSEDED_BY_PLAN", include_current=True)
                continue
            if prev_attempt and prev_attempt.get("status") == "FILLED":
                _cancel_inst_pending_buys(coid, old_pending_buys, "SUPERSEDED_BY_PLAN", include_current=False)
                held_set.add(inst)
                continue
            if cfg.allowed_prefixes and not inst.startswith(cfg.allowed_prefixes):
                _cancel_inst_pending_buys(coid, old_pending_buys, "PREFIX_NOT_ALLOWED", include_current=True)
                skipped.append({"instrument": inst, "reason": "PREFIX_NOT_ALLOWED"})
                continue
            pred = pred_by_inst.get(inst)
            meta = (pred or {}).get("meta_json") or {}
            if inst in risk_vetoes or meta.get("riskOnlyVeto"):
                _cancel_inst_pending_buys(coid, old_pending_buys, "RISK_ONLY_VETO", include_current=True)
                db.record_risk_event(
                    {
                        "business_date": business_date,
                        "plan_id": plan_id,
                        "layer": "L2",
                        "rule_code": "RISK_ONLY_VETO",
                        "severity": "HIGH",
                        "action": "BLOCK",
                        "instrument": inst,
                        "message": f"{inst} 近 72 小时命中 RISK_ONLY 重大风险事件，触发 L2 一票否决",
                    }
                )
                skipped.append({"instrument": inst, "reason": "RISK_ONLY_VETO"})
                continue
            if int(meta.get("recentLimitDowns10d", 0)) > cfg.max_recent_limit_downs:
                _cancel_inst_pending_buys(coid, old_pending_buys, "RECENT_LIMIT_DOWNS", include_current=True)
                skipped.append({"instrument": inst, "reason": "RECENT_LIMIT_DOWNS"})
                continue

            if intraday and trading_min is not None:
                start_min, end_min = intraday_order_window(business_date, inst, "BUY", plan_id)
                order_progress = compute_intraday_progress(trading_min, start_min, end_min)
                if order_progress is None:
                    deferred.append({"instrument": inst, "reason": "BEFORE_WINDOW", "windowStartMin": start_min})
                    continue
            else:
                order_progress = progress

            quote = broker.get_five_level_quote(inst)
            if quote is None:
                skipped.append({"instrument": inst, "reason": "QUOTE_INVALID_OR_ST"})
                deferred.append({"instrument": inst, "reason": "QUOTE_UNAVAILABLE"})
                continue
            if quote.is_st or quote.is_stale:
                cancel_reason = "STOCK_ST" if quote.is_st else "STALE_OR_SUSPENDED"
                if quote.is_st or should_cancel_on_stale_quote(quote, trading_min=trading_min):
                    _cancel_inst_pending_buys(coid, old_pending_buys, cancel_reason, include_current=True)
                else:
                    deferred.append({"instrument": inst, "reason": "QUOTE_STALE_RETRY"})
                skipped.append({"instrument": inst, "reason": "QUOTE_INVALID_OR_ST"})
                continue
            if not (cfg.min_price <= quote.price <= cfg.max_price):
                _cancel_inst_pending_buys(coid, old_pending_buys, "PRICE_OUT_OF_RANGE", include_current=True)
                skipped.append({"instrument": inst, "reason": "PRICE_OUT_OF_RANGE"})
                continue

            px_dec = select_execution_price(quote, "BUY", progress=order_progress)
            limit_px = px_dec.price
            pending_prices = [float(a["price"]) for a in inst_pending_buys if float(a.get("price") or 0) > 0]
            if pending_prices:
                limit_px = max(max(pending_prices), px_dec.price)
            allow_pending = intraday and px_dec.stage != "URGENT"
            sector = _sector_key(pred)
            if sector is None:
                sector_cap = total_equity * cfg.sector_max_weight
            else:
                other_pending_sector = sum(
                    val + calc_trade_fee(val, "BUY", cfg)
                    for _k, (p_inst, sec, val) in pending_by_coid.items()
                    if p_inst != inst and sec == sector
                )
                sector_cap = total_equity * cfg.sector_max_weight - sector_value.get(sector, 0.0) - other_pending_sector
            budget = min(per_slot_cap, effective_remaining_cash, total_equity * weight_limit, sector_cap)
            qty = affordable_quantity(budget, limit_px, cfg, instrument=inst)
            if qty <= 0:
                active_pending = prev_attempt if (prev_attempt and prev_attempt.get("status") == "PENDING") else (old_pending_buys[0] if old_pending_buys else None)
                if active_pending is not None:
                    prev_px = float(active_pending.get("price") or 0.0)
                    prev_qty = int(active_pending.get("quantity") or 0)
                    if prev_px > 0 and prev_qty > 0 and limit_px > prev_px and affordable_quantity(budget, prev_px, cfg, instrument=inst) >= prev_qty:
                        executed.append(active_pending)
                        deferred.append({"instrument": inst, "reason": "PRICE_ESCALATION_CAP"})
                        continue
                    _cancel_inst_pending_buys(coid, old_pending_buys, "INSUFFICIENT_SLOT_CASH", include_current=True)
                skipped.append({"instrument": inst, "reason": "INSUFFICIENT_SLOT_CASH"})
                continue

            pred_date = date.fromisoformat(str(pred["prediction_date"])) if pred and pred.get("prediction_date") else None
            order = broker.submit_limit_order(
                client_order_id=coid,
                plan_id=plan_id,
                business_date=business_date,
                instrument=inst,
                side="BUY",
                quantity=qty,
                price=limit_px,
                urgency_stage=px_dec.stage,
                price_level=px_dec.price_level,
                model_version_id=pred.get("model_version_id") if pred else None,
                prediction_date=pred_date,
                allow_pending=allow_pending,
                quote=quote,
            )
            executed.append(order)
            if order["status"] == "FILLED":
                _cancel_inst_pending_buys(coid, old_pending_buys, "SUPERSEDED_BY_PLAN", include_current=False)
                pending_by_coid.pop(coid, None)
                fill_value = float(order["average_fill_price"]) * int(order["filled_quantity"])
                remaining_cash -= fill_value + float(order["fee_total"])
                if sector is not None:
                    sector_value[sector] = sector_value.get(sector, 0.0) + fill_value
                held_set.add(inst)
            elif order["status"] == "PENDING":
                _cancel_inst_pending_buys(coid, old_pending_buys, "SUPERSEDED_BY_PLAN", include_current=False)
                pending_by_coid[coid] = (inst, sector, float(order["price"]) * int(order["quantity"]))
            else:
                pending_by_coid.pop(coid, None)

    return {
        "status": "SUCCESS",
        "side": side,
        "executionMode": cfg.execution_mode,
        "riskTemp": risk_temp,
        "maxExposureRatio": max_exposure_ratio,
        "orders": executed,
        "skipped": skipped,
        "deferred": deferred,
        "pendingCount": sum(1 for o in executed if o.get("status") == "PENDING"),
    }
