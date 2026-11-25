from __future__ import annotations

import logging
import os
from collections import deque
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Protocol

from aihot_quant.backtest import calc_trade_fee
from aihot_quant.config import QuantConfig, SHANGHAI_TZ, normalize_instrument
from aihot_quant.db import QuantDatabase
from aihot_quant.market import FiveLevelQuote, fetch_tencent_five_level_quotes

LOGGER = logging.getLogger(__name__)
LOT_SIZE = 100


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


def affordable_quantity(cash: float, price: float, cfg: QuantConfig) -> int:
    if cash <= 0 or price <= 0:
        return 0
    qty = int(cash // (price * LOT_SIZE)) * LOT_SIZE
    while qty > 0:
        notional = price * qty
        fee = calc_trade_fee(notional, "BUY", cfg)
        if notional + fee <= cash:
            return qty
        qty -= LOT_SIZE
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
    ) -> dict[str, Any]:
        inst = normalize_instrument(instrument)
        quote = self.get_five_level_quote(inst)
        stock_name = quote.name if quote else inst

        # Step 1: Persist PREPARED -> SUBMITTING intent before matching (crash-safe audit)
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
        self._db.upsert_order_attempt(base_order)

        if quote is None or quote.price <= 0:
            base_order["status"] = "REJECTED"
            base_order["error_message"] = "NO_LIVE_QUOTE"
            self._db.upsert_order_attempt(base_order)
            return base_order

        if quote.is_stale:
            base_order["status"] = "REJECTED"
            base_order["error_message"] = "STALE_OR_SUSPENDED"
            self._db.upsert_order_attempt(base_order)
            return base_order

        # Limit-up / Limit-down lock check
        if side == "BUY" and quote.limit_up > 0 and quote.asks[0] <= 0 and quote.price >= quote.limit_up - 0.01:
            base_order["status"] = "REJECTED"
            base_order["error_message"] = "LIMIT_UP_LOCKED"
            self._db.upsert_order_attempt(base_order)
            return base_order
        if side == "SELL" and quote.limit_down > 0 and quote.bids[0] <= 0 and quote.price <= quote.limit_down + 0.01:
            base_order["status"] = "REJECTED"
            base_order["error_message"] = "LIMIT_DOWN_LOCKED"
            self._db.upsert_order_attempt(base_order)
            return base_order

        # Simulate execution fill price against real orderbook with conservative slippage
        fill_px = price
        if side == "BUY":
            ask1 = quote.asks[0] if quote.asks[0] > 0 else quote.price
            fill_px = round(min(max(price, ask1), quote.limit_up if quote.limit_up > 0 else max(price, ask1)), 2)
        else:
            bid1 = quote.bids[0] if quote.bids[0] > 0 else quote.price
            fill_px = round(max(min(price, bid1), quote.limit_down if quote.limit_down > 0 else min(price, bid1)), 2)

        notional = fill_px * quantity
        fee = calc_trade_fee(notional, side, self._cfg)
        broker_oid = f"PAPER-{business_date.strftime('%Y%m%d')}-{abs(hash(client_order_id)) % 1000000:06d}"

        with self._db.connect() as conn:
            acct = conn.execute(
                "SELECT available_cash, kill_switch_active FROM stock_trading_accounts WHERE account_key = %s FOR UPDATE",
                (self._cfg.account_key,),
            ).fetchone()
            if not acct:
                raise RuntimeError("Trading account not initialized")
            if side == "BUY" and acct["kill_switch_active"]:
                base_order["status"] = "REJECTED"
                base_order["error_message"] = "KILL_SWITCH_ACTIVE"
                self._db.upsert_order_attempt(base_order)
                return base_order

            if side == "BUY":
                total_cost = notional + fee
                if float(acct["available_cash"]) < total_cost:
                    base_order["status"] = "REJECTED"
                    base_order["error_message"] = "INSUFFICIENT_CASH"
                    self._db.upsert_order_attempt(base_order)
                    return base_order
                conn.execute(
                    "UPDATE stock_trading_accounts SET available_cash = available_cash - %s, updated_at = now() WHERE account_key = %s",
                    (total_cost, self._cfg.account_key),
                )
                # Insert/update position with available_quantity = 0 for newly bought T+1 locked shares
                existing = conn.execute(
                    "SELECT quantity, available_quantity, avg_cost FROM stock_trading_positions WHERE account_key = %s AND instrument = %s",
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
                    self._db.upsert_order_attempt(base_order)
                    return base_order
                rem_qty = int(pos["quantity"]) - quantity
                rem_avail = int(pos["available_quantity"]) - quantity
                proceeds = notional - fee
                conn.execute(
                    "UPDATE stock_trading_accounts SET available_cash = available_cash + %s, updated_at = now() WHERE account_key = %s",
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
            conn.commit()

        base_order["status"] = "FILLED"
        base_order["filled_quantity"] = quantity
        base_order["average_fill_price"] = fill_px
        base_order["broker_order_id"] = broker_oid
        base_order["fee_total"] = fee
        self._db.upsert_order_attempt(base_order)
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
    orders = db.fetch_filled_orders(account_key)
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
            if str(buy["business_date"]) >= str(order["business_date"]):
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
    trades = db.fetch_realized_trades(execution_mode=cfg.execution_mode, limit=500)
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
            net_rets.append(np_ / cb)

    pos_ratio = sum(1 for r in gross_rets if r > 0) / obs if obs > 0 else None
    tot_gross = None
    tot_net = None
    max_dd = None
    if gross_rets:
        eq = 1.0
        peak = 1.0
        dd = 0.0
        for r in gross_rets:
            eq *= 1.0 + r
            peak = max(peak, eq)
            dd = max(dd, 1.0 - eq / peak)
        tot_gross = round(eq - 1.0, 5)
        max_dd = round(dd, 5)
        eq_n = 1.0
        for r in net_rets:
            eq_n *= 1.0 + r
        tot_net = round(eq_n - 1.0, 5)

    decision = "WARMUP"
    retrain_status = "NONE"
    reason = f"已实现月度闭环观测 {obs}/{cfg.model_eval_window}，处于冷启动观察期"
    if obs >= cfg.model_eval_window and tot_gross is not None and pos_ratio is not None and max_dd is not None:
        if tot_gross > 0 and pos_ratio >= cfg.model_min_positive_ratio and max_dd <= cfg.model_max_drawdown:
            decision = "KEEP"
            reason = "月度已实现毛收益、盈利月份占比与最大回撤全部达标"
        else:
            decision = "RETRAIN"
            retrain_status = "PENDING"
            reason = "月度已实现毛收益、盈利月份占比或最大回撤触发重训阈值"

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


def execute_paper_window(
    cfg: QuantConfig,
    db: QuantDatabase,
    side: str,
    business_date: date,
    *,
    plan_id: str | None = None,
    plan_items: list[dict[str, Any]] | None = None,
    progress: float = 0.65,
) -> dict[str, Any]:
    """
    Execute morning SELL or afternoon BUY window deterministically using PaperBrokerClient (default)
    or ZXBrokerAdapter (only if STOCK_EXECUTION_MODE=live).
    """
    if cfg.execution_mode == "disabled":
        return {"status": "SKIPPED", "reason": "EXECUTION_DISABLED", "orders": []}
    if cfg.execution_mode == "live":
        broker: BrokerExecutionClient = ZXBrokerAdapter(cfg)
    else:
        broker = PaperBrokerClient(cfg, db)

    acct = db.ensure_trading_account(cfg)
    db.unlock_t1_positions(cfg.account_key, business_date)
    positions = db.fetch_positions(cfg.account_key)
    predictions = db.fetch_latest_predictions("ENSEMBLE_FUSION", limit=80)
    rank_by_inst = {str(p["instrument"]): int(p["rank"]) for p in predictions}
    pred_by_inst = {str(p["instrument"]): p for p in predictions}

    # Check AIHOT macro risk temperature for L1 gate
    latest_daily = db.fetch_latest_daily_edition()
    risk_temp = int(latest_daily["risk_appetite_score"]) if latest_daily else 55
    if risk_temp < 25:
        max_exposure_ratio = 0.20
    elif risk_temp < 50:
        max_exposure_ratio = 0.50
    else:
        max_exposure_ratio = 0.90

    executed: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    if side == "SELL":
        for pos in positions:
            inst = str(pos["instrument"])
            avail = int(pos["available_quantity"])
            if avail <= 0:
                skipped.append({"instrument": inst, "reason": "T1_LOCKED"})
                continue
            buy_dt = date.fromisoformat(str(pos["buy_date"]))
            hold_days = (business_date - buy_dt).days
            cur_rank = rank_by_inst.get(inst)
            explicit_exit = any(
                str(it.get("action")).upper() == "SELL" and normalize_instrument(str(it.get("code") or it.get("instrument") or "")) == inst
                for it in (plan_items or [])
                if it.get("code") or it.get("instrument")
            )
            if not explicit_exit and hold_days < cfg.max_holding_days and cur_rank is not None and cur_rank <= cfg.exit_position:
                skipped.append({"instrument": inst, "reason": f"RANK_RETAINED_#{cur_rank}"})
                continue
            quote = broker.get_five_level_quote(inst)
            if quote is None:
                skipped.append({"instrument": inst, "reason": "NO_QUOTE"})
                continue
            px_dec = select_execution_price(quote, "SELL", progress=progress)
            coid = f"{cfg.execution_mode.upper()}:SELL:{business_date.isoformat()}:{inst}:A1"
            order = broker.submit_limit_order(
                client_order_id=coid,
                plan_id=plan_id,
                business_date=business_date,
                instrument=inst,
                side="SELL",
                quantity=avail,
                price=px_dec.price,
                urgency_stage=px_dec.stage,
                price_level=px_dec.price_level,
                model_version_id=pos.get("model_version_id"),
                prediction_date=None,
            )
            executed.append(order)
    else:
        if acct["kill_switch_active"]:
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
            return {"status": "BLOCKED", "reason": "KILL_SWITCH_ACTIVE", "orders": [], "skipped": skipped}

        open_slots = cfg.max_positions - len(positions)
        if open_slots <= 0:
            return {"status": "SKIPPED", "reason": "MAX_POSITIONS_REACHED", "orders": [], "skipped": [{"reason": "SLOTS_FULL"}]}

        total_mv = sum(float(p["last_price"] or p["avg_cost"]) * int(p["quantity"]) for p in positions)
        total_equity = float(acct["available_cash"]) + total_mv
        max_buy_budget = max(0.0, total_equity * max_exposure_ratio - total_mv)
        if max_buy_budget < 1000.0:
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
            return {"status": "CAPPED", "reason": "MACRO_EXPOSURE_CAP", "orders": [], "skipped": skipped}

        held_set = {str(p["instrument"]) for p in positions}
        # Prefer explicit plan_items BUY targets; otherwise fall back to Ensemble Top candidates
        candidate_insts: list[str] = []
        for it in plan_items or []:
            if str(it.get("action", "")).upper() == "BUY":
                raw_code = str(it.get("instrument") or it.get("code") or "")
                try:
                    candidate_insts.append(normalize_instrument(raw_code))
                except ValueError:
                    pass
        if not candidate_insts:
            candidate_insts = [str(p["instrument"]) for p in predictions[:15]]

        remaining_cash = min(float(acct["available_cash"]), max_buy_budget)
        per_slot_cap = min(total_equity * cfg.single_stock_max_weight, remaining_cash / max(open_slots, 1))

        for inst in candidate_insts:
            if len(executed) >= open_slots or remaining_cash < 500.0:
                break
            if inst in held_set:
                continue
            if cfg.allowed_prefixes and not inst.startswith(cfg.allowed_prefixes):
                skipped.append({"instrument": inst, "reason": "PREFIX_NOT_ALLOWED"})
                continue
            pred = pred_by_inst.get(inst)
            meta = (pred or {}).get("meta_json") or {}
            if meta.get("riskOnlyVeto"):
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
                skipped.append({"instrument": inst, "reason": "RECENT_LIMIT_DOWNS"})
                continue

            quote = broker.get_five_level_quote(inst)
            if quote is None or quote.is_st or quote.is_stale:
                skipped.append({"instrument": inst, "reason": "QUOTE_INVALID_OR_ST"})
                continue
            if not (cfg.min_price <= quote.price <= cfg.max_price):
                skipped.append({"instrument": inst, "reason": "PRICE_OUT_OF_RANGE"})
                continue

            px_dec = select_execution_price(quote, "BUY", progress=progress)
            qty = affordable_quantity(min(per_slot_cap, remaining_cash), px_dec.price, cfg)
            if qty <= 0:
                skipped.append({"instrument": inst, "reason": "INSUFFICIENT_SLOT_CASH"})
                continue

            coid = f"{cfg.execution_mode.upper()}:BUY:{business_date.isoformat()}:{inst}:A1"
            pred_date = date.fromisoformat(str(pred["prediction_date"])) if pred and pred.get("prediction_date") else None
            order = broker.submit_limit_order(
                client_order_id=coid,
                plan_id=plan_id,
                business_date=business_date,
                instrument=inst,
                side="BUY",
                quantity=qty,
                price=px_dec.price,
                urgency_stage=px_dec.stage,
                price_level=px_dec.price_level,
                model_version_id=pred.get("model_version_id") if pred else None,
                prediction_date=pred_date,
            )
            executed.append(order)
            if order["status"] == "FILLED":
                remaining_cash -= float(order["average_fill_price"]) * int(order["filled_quantity"]) + float(order["fee_total"])
                held_set.add(inst)

    return {
        "status": "SUCCESS",
        "side": side,
        "executionMode": cfg.execution_mode,
        "riskTemp": risk_temp,
        "maxExposureRatio": max_exposure_ratio,
        "orders": executed,
        "skipped": skipped,
    }
