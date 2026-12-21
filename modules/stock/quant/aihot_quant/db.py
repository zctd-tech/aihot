from __future__ import annotations

import json
from contextlib import contextmanager
from datetime import date, datetime
from typing import Any, Iterator

import psycopg
from psycopg.rows import dict_row

from aihot_quant.config import QuantConfig


class QuantDatabase:
    """Single-authority PostgreSQL repository shared with AIHOT modules/stock."""

    def __init__(self, database_url: str) -> None:
        self._dsn = database_url

    @contextmanager
    def connect(self) -> Iterator[psycopg.Connection]:
        with psycopg.connect(self._dsn, row_factory=dict_row) as conn:
            yield conn

    # ── Task Run Idempotency & Prerequisite Gate ─────────────────────────────

    def start_task_run(self, business_key: str, task_type: str, business_date: date) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO stock_quant_task_runs (business_key, task_type, business_date, status, started_at, finished_at, error_message)
                VALUES (%s, %s, %s, 'RUNNING', now(), NULL, NULL)
                ON CONFLICT (business_key) DO UPDATE SET
                  status = 'RUNNING',
                  started_at = now(),
                  finished_at = NULL,
                  error_message = NULL
                """,
                (business_key, task_type, business_date),
            )
            conn.commit()

    def finish_task_run(
        self,
        business_key: str,
        status: str,
        quality: dict[str, Any] | None = None,
        summary: dict[str, Any] | None = None,
        error_message: str | None = None,
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                UPDATE stock_quant_task_runs
                SET status = %s,
                    finished_at = now(),
                    quality_json = %s::jsonb,
                    summary_json = %s::jsonb,
                    error_message = %s
                WHERE business_key = %s
                """,
                (
                    status,
                    json.dumps(quality or {}, ensure_ascii=False, default=str),
                    json.dumps(summary or {}, ensure_ascii=False, default=str),
                    error_message,
                    business_key,
                ),
            )
            conn.commit()

    def list_recent_tasks(self, limit: int | None = 30) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT business_key, task_type, to_char(business_date, 'YYYY-MM-DD') AS business_date,
                           status, started_at, finished_at, quality_json, summary_json, error_message
                    FROM stock_quant_task_runs
                    ORDER BY started_at DESC
                    LIMIT %s
                    """,
                    (limit,),
                ).fetchall()
            )

    # ── Existing AIHOT Tables Readers (Telegraphs / XWLB / Reports / Daily) ──

    def fetch_recent_telegraphs(self, limit: int = 500) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT id, ctime, level, coalesce(title, '') AS title, content,
                           coalesce(ai_summary, '') AS ai_summary
                    FROM stock_telegraphs
                    ORDER BY ctime DESC
                    LIMIT %s
                    """,
                    (limit,),
                ).fetchall()
            )

    def fetch_recent_xwlb_items(self, days: int = 30) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT i.id, to_char(i.report_date, 'YYYY-MM-DD') AS report_date,
                           i.seq, i.title, i.body, d.market_mood,
                           coalesce(
                             (SELECT array_agg(DISTINCT m.sector_slug)
                              FROM stock_sector_mentions m
                              WHERE m.xwlb_item_id = i.id),
                             '{}'::text[]
                           ) AS sector_slugs
                    FROM stock_xwlb_items i
                    LEFT JOIN stock_xwlb_days d ON d.report_date = i.report_date
                    WHERE i.report_date >= current_date - (%s * interval '1 day')
                    ORDER BY i.report_date DESC, i.seq ASC
                    """,
                    (days,),
                ).fetchall()
            )

    def fetch_historical_reports(self, limit: int = 60) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT id, to_char(report_date, 'YYYY-MM-DD') AS report_date,
                           slot, summary, market_mood, stocks_json
                    FROM stock_reports report
                    WHERE NOT EXISTS (SELECT 1 FROM stock_daily_editions edition
                      WHERE edition.report_date = report.report_date AND NOT edition.is_trading_day)
                    ORDER BY report_date DESC, CASE slot WHEN 'evening' THEN 0 WHEN 'post' THEN 1 WHEN 'mid' THEN 2 ELSE 3 END
                    LIMIT %s
                    """,
                    (limit,),
                ).fetchall()
            )

    def fetch_latest_daily_edition(self, as_of: date | None = None) -> dict[str, Any] | None:
        with self.connect() as conn:
            return conn.execute(
                """
                SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date,
                       wind_direction, risk_appetite_score,
                       xwlb_divergence_direction, xwlb_divergence_score,
                       market_snapshot_json
                FROM stock_daily_editions
                WHERE is_trading_day AND (%s::date IS NULL OR report_date <= %s::date)
                ORDER BY report_date DESC
                LIMIT 1
                """,
                (as_of, as_of),
            ).fetchone()

    def fetch_sectors_map(self) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    "SELECT slug, name, category_group FROM stock_sectors WHERE enabled = true"
                ).fetchall()
            )

    # ── Event Facts & Calibrated Sentiment ───────────────────────────────────

    def upsert_event_facts(self, events: list[dict[str, Any]]) -> int:
        if not events:
            return 0
        count = 0
        with self.connect() as conn:
            for ev in events:
                row = conn.execute(
                    """
                    INSERT INTO stock_event_facts (
                      event_key, source_type, source_id, published_at, observed_at,
                      event_role, title, content, instruments, sector_slugs, is_backfill, meta_json
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                    ON CONFLICT (event_key) DO UPDATE SET
                      event_role = EXCLUDED.event_role,
                      instruments = EXCLUDED.instruments,
                      sector_slugs = EXCLUDED.sector_slugs,
                      meta_json = EXCLUDED.meta_json
                    RETURNING id
                    """,
                    (
                        ev["event_key"],
                        ev["source_type"],
                        str(ev["source_id"]),
                        ev["published_at"],
                        ev.get("observed_at") or ev["published_at"],
                        ev.get("event_role", "TRADE_SIGNAL"),
                        ev.get("title", ""),
                        ev.get("content", ""),
                        ev.get("instruments", []),
                        ev.get("sector_slugs", []),
                        bool(ev.get("is_backfill", False)),
                        json.dumps(ev.get("meta", {}), ensure_ascii=False, default=str),
                    ),
                ).fetchone()
                if row:
                    count += 1
            conn.commit()
        return count

    def fetch_unscored_events(self, model_id: str, limit: int = 800) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT f.id, f.event_key, f.source_type, f.published_at, f.observed_at,
                           f.event_role, f.title, f.content, f.instruments, f.sector_slugs
                    FROM stock_event_facts f
                    LEFT JOIN stock_sentiment_scores s
                      ON s.event_id = f.id AND s.model_id = %s
                    WHERE s.id IS NULL
                    ORDER BY f.published_at DESC
                    LIMIT %s
                    """,
                    (model_id, limit),
                ).fetchall()
            )

    def save_sentiment_scores(self, rows: list[dict[str, Any]]) -> int:
        if not rows:
            return 0
        with self.connect() as conn:
            for r in rows:
                conn.execute(
                    """
                    INSERT INTO stock_sentiment_scores (
                      event_id, model_id, role_mode, p_pos, p_neu, p_neg,
                      sentiment_score, calibrated_conf, entropy, abstained, scored_at
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, now())
                    ON CONFLICT (event_id, model_id) DO UPDATE SET
                      role_mode = EXCLUDED.role_mode,
                      p_pos = EXCLUDED.p_pos,
                      p_neu = EXCLUDED.p_neu,
                      p_neg = EXCLUDED.p_neg,
                      sentiment_score = EXCLUDED.sentiment_score,
                      calibrated_conf = EXCLUDED.calibrated_conf,
                      entropy = EXCLUDED.entropy,
                      abstained = EXCLUDED.abstained,
                      scored_at = now()
                    """,
                    (
                        int(r["event_id"]),
                        r["model_id"],
                        r.get("role_mode", "ACTIVE"),
                        float(r["p_pos"]),
                        float(r["p_neu"]),
                        float(r["p_neg"]),
                        float(r["sentiment_score"]),
                        float(r["calibrated_conf"]),
                        float(r["entropy"]),
                        bool(r.get("abstained", False)),
                    ),
                )
            conn.commit()
        return len(rows)

    def fetch_point_in_time_sentiment(
        self,
        cutoff: datetime,
        lookback_days: int = 10,
        model_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """Strict point-in-time query: published_at <= cutoff AND observed_at <= cutoff."""
        with self.connect() as conn:
            if model_id:
                return list(
                    conn.execute(
                        """
                        SELECT f.id, f.source_type, f.published_at, f.event_role, f.title,
                               f.instruments, f.sector_slugs,
                               s.model_id, s.p_pos, s.p_neu, s.p_neg, s.sentiment_score,
                               s.calibrated_conf, s.entropy, s.abstained
                        FROM stock_event_facts f
                        JOIN stock_sentiment_scores s ON s.event_id = f.id
                        WHERE s.model_id = %s
                          AND f.published_at <= %s
                          AND (f.is_backfill = true OR f.observed_at <= %s)
                          AND f.published_at >= %s - (%s * interval '1 day')
                        ORDER BY f.published_at DESC
                        """,
                        (model_id, cutoff, cutoff, cutoff, lookback_days),
                    ).fetchall()
                )
            return list(
                conn.execute(
                    """
                    SELECT f.id, f.source_type, f.published_at, f.event_role, f.title,
                           f.instruments, f.sector_slugs,
                           s.model_id, s.p_pos, s.p_neu, s.p_neg, s.sentiment_score,
                           s.calibrated_conf, s.entropy, s.abstained
                    FROM stock_event_facts f
                    JOIN stock_sentiment_scores s ON s.event_id = f.id AND s.role_mode = 'ACTIVE'
                    WHERE f.published_at <= %s
                      AND (f.is_backfill = true OR f.observed_at <= %s)
                      AND f.published_at >= %s - (%s * interval '1 day')
                    ORDER BY f.published_at DESC
                    """,
                    (cutoff, cutoff, cutoff, lookback_days),
                ).fetchall()
            )

    # ── Model Registry & Predictions ─────────────────────────────────────────

    def register_model_version(
        self,
        model_id: str,
        artifact_hash: str,
        algorithm: str,
        feature_set: str,
        role_mode: str,
        ensemble_weight: float,
        contract_hash: str,
        artifact_path: str,
        metrics: dict[str, Any],
    ) -> int:
        with self.connect() as conn:
            row = conn.execute(
                """
                INSERT INTO stock_model_versions (
                  model_id, artifact_hash, algorithm, feature_set, role_mode,
                  ensemble_weight, contract_hash, artifact_path, metrics_json, updated_at
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, now())
                ON CONFLICT (artifact_hash) DO UPDATE SET
                  role_mode = EXCLUDED.role_mode,
                  ensemble_weight = EXCLUDED.ensemble_weight,
                  artifact_path = EXCLUDED.artifact_path,
                  metrics_json = EXCLUDED.metrics_json,
                  updated_at = now()
                RETURNING id
                """,
                (
                    model_id,
                    artifact_hash,
                    algorithm,
                    feature_set,
                    role_mode,
                    float(ensemble_weight),
                    contract_hash,
                    artifact_path,
                    json.dumps(metrics, ensure_ascii=False, default=str),
                ),
            ).fetchone()
            conn.commit()
            return int(row["id"])

    def save_prediction_ranks(
        self,
        model_version_id: int,
        model_id: str,
        prediction_date: date,
        execution_date: date,
        rows: list[dict[str, Any]],
    ) -> int:
        if not rows:
            return 0
        with self.connect() as conn:
            for r in rows:
                conn.execute(
                    """
                    INSERT INTO stock_prediction_ranks (
                      model_version_id, model_id, prediction_date, execution_date,
                      instrument, stock_name, rank, score, expected_return, up_prob,
                      downside_quantile, sentiment_score, sector_name, realized_label, meta_json
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                    ON CONFLICT (model_version_id, prediction_date, instrument) DO UPDATE SET
                      execution_date = EXCLUDED.execution_date,
                      stock_name = EXCLUDED.stock_name,
                      rank = EXCLUDED.rank,
                      score = EXCLUDED.score,
                      expected_return = EXCLUDED.expected_return,
                      up_prob = EXCLUDED.up_prob,
                      downside_quantile = EXCLUDED.downside_quantile,
                      sentiment_score = EXCLUDED.sentiment_score,
                      sector_name = EXCLUDED.sector_name,
                      realized_label = COALESCE(EXCLUDED.realized_label, stock_prediction_ranks.realized_label),
                      meta_json = EXCLUDED.meta_json
                    """,
                    (
                        int(model_version_id),
                        model_id,
                        prediction_date,
                        execution_date,
                        r["instrument"],
                        r.get("stock_name", ""),
                        int(r["rank"]),
                        float(r["score"]),
                        float(r.get("expected_return", 0.0)),
                        float(r.get("up_prob", 0.5)),
                        float(r.get("downside_quantile", 0.0)),
                        float(r.get("sentiment_score", 0.0)),
                        r.get("sector_name", ""),
                        r.get("realized_label"),
                        json.dumps(r.get("meta", {}), ensure_ascii=False, default=str, allow_nan=False),
                    ),
                )
            conn.commit()
        return len(rows)

    def fetch_latest_predictions(self, model_id: str = "ENSEMBLE_FUSION", limit: int = 30) -> list[dict[str, Any]]:
        with self.connect() as conn:
            latest = conn.execute(
                """
                WITH target_date AS (
                    SELECT max(prediction_date) AS d
                    FROM stock_prediction_ranks
                    WHERE model_id = %s
                )
                SELECT r.prediction_date AS d, r.model_version_id
                FROM stock_prediction_ranks r
                JOIN stock_model_versions mv ON mv.id = r.model_version_id
                JOIN target_date td ON r.prediction_date = td.d
                WHERE r.model_id = %s
                ORDER BY mv.created_at DESC, mv.id DESC
                LIMIT 1
                """,
                (model_id, model_id),
            ).fetchone()
            if not latest or not latest["d"]:
                return []
            return list(
                conn.execute(
                    """
                    SELECT r.model_version_id, r.model_id,
                           to_char(r.prediction_date, 'YYYY-MM-DD') AS prediction_date,
                           to_char(r.execution_date, 'YYYY-MM-DD') AS execution_date,
                           r.instrument, r.stock_name, r.rank, r.score,
                           r.expected_return, r.up_prob, r.downside_quantile,
                           r.sentiment_score, r.sector_name, r.meta_json
                    FROM stock_prediction_ranks r
                    WHERE r.model_id = %s AND r.prediction_date = %s AND r.model_version_id = %s
                    ORDER BY r.rank ASC
                    LIMIT %s
                    """,
                    (model_id, latest["d"], latest["model_version_id"], limit),
                ).fetchall()
            )

    # ── Backtest Runs & Model Evaluations ────────────────────────────────────

    def save_backtest_run(self, record: dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO stock_backtest_runs (
                  backtest_id, source_kind, model_id, model_version_id, strategy_name,
                  initial_cash, test_start, test_end, closed_trades,
                  gross_profit, gross_return, net_profit, net_return,
                  max_drawdown, win_rate, rank_ic, avg_holding_days,
                  summary_json, equity_curve_json, created_at
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, now())
                ON CONFLICT (backtest_id) DO UPDATE SET
                  test_start = EXCLUDED.test_start,
                  test_end = EXCLUDED.test_end,
                  closed_trades = EXCLUDED.closed_trades,
                  gross_profit = EXCLUDED.gross_profit,
                  gross_return = EXCLUDED.gross_return,
                  net_profit = EXCLUDED.net_profit,
                  net_return = EXCLUDED.net_return,
                  max_drawdown = EXCLUDED.max_drawdown,
                  win_rate = EXCLUDED.win_rate,
                  rank_ic = EXCLUDED.rank_ic,
                  avg_holding_days = EXCLUDED.avg_holding_days,
                  summary_json = EXCLUDED.summary_json,
                  equity_curve_json = EXCLUDED.equity_curve_json
                """,
                (
                    record["backtest_id"],
                    record["source_kind"],
                    record["model_id"],
                    record.get("model_version_id"),
                    record["strategy_name"],
                    float(record["initial_cash"]),
                    record.get("test_start"),
                    record.get("test_end"),
                    int(record.get("closed_trades", 0)),
                    float(record.get("gross_profit", 0.0)),
                    float(record.get("gross_return", 0.0)),
                    float(record.get("net_profit", 0.0)),
                    float(record.get("net_return", 0.0)),
                    float(record.get("max_drawdown", 0.0)),
                    float(record.get("win_rate", 0.0)),
                    float(record.get("rank_ic", 0.0)),
                    float(record.get("avg_holding_days", 0.0)),
                    json.dumps(record.get("summary", {}), ensure_ascii=False, default=str),
                    json.dumps(record.get("equity_curve", []), ensure_ascii=False, default=str),
                ),
            )
            conn.commit()

    def save_model_evaluation(self, record: dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO stock_model_evaluations (
                  business_key, model_id, model_version_id, business_date,
                  window_observations, observations, positive_period_ratio,
                  total_gross_return, total_net_return, max_drawdown,
                  avg_rank_ic, decision, reason, retrain_status
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (business_key) DO UPDATE SET
                  observations = EXCLUDED.observations,
                  positive_period_ratio = EXCLUDED.positive_period_ratio,
                  total_gross_return = EXCLUDED.total_gross_return,
                  total_net_return = EXCLUDED.total_net_return,
                  max_drawdown = EXCLUDED.max_drawdown,
                  avg_rank_ic = EXCLUDED.avg_rank_ic,
                  decision = EXCLUDED.decision,
                  reason = EXCLUDED.reason,
                  retrain_status = EXCLUDED.retrain_status
                """,
                (
                    record["business_key"],
                    record["model_id"],
                    record.get("model_version_id"),
                    record["business_date"],
                    int(record.get("window_observations", 6)),
                    int(record.get("observations", 0)),
                    record.get("positive_period_ratio"),
                    record.get("total_gross_return"),
                    record.get("total_net_return"),
                    record.get("max_drawdown"),
                    record.get("avg_rank_ic"),
                    record["decision"],
                    record["reason"],
                    record.get("retrain_status", "NONE"),
                ),
            )
            conn.commit()

    # ── Trading Account, Positions, Orders, Risk & Realized Trades ───────────

    def ensure_trading_account(self, cfg: QuantConfig) -> dict[str, Any]:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO stock_trading_accounts (account_key, execution_mode, initial_cash, available_cash, frozen_cash, config_json)
                VALUES (%s, %s, %s, %s, 0, %s::jsonb)
                ON CONFLICT (account_key) DO NOTHING
                """,
                (
                    cfg.account_key,
                    cfg.execution_mode,
                    cfg.initial_cash,
                    cfg.initial_cash,
                    json.dumps(
                        {
                            "maxPositions": cfg.max_positions,
                            "singleStockMaxWeight": cfg.single_stock_max_weight,
                            "sectorMaxWeight": cfg.sector_max_weight,
                            "allowedPrefixes": list(cfg.allowed_prefixes),
                            "exitPosition": cfg.exit_position,
                            "exitFallbackPosition": cfg.exit_fallback_position,
                            "maxHoldingDays": cfg.max_holding_days,
                        },
                        ensure_ascii=False,
                    ),
                ),
            )
            conn.commit()
            return dict(
                conn.execute(
                    "SELECT * FROM stock_trading_accounts WHERE account_key = %s",
                    (cfg.account_key,),
                ).fetchone()
            )

    def fetch_positions(self, account_key: str) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT account_key, instrument, stock_name, quantity, available_quantity,
                           avg_cost, last_price, to_char(buy_date, 'YYYY-MM-DD') AS buy_date,
                           model_version_id, plan_id, rank_grace_used, updated_at
                    FROM stock_trading_positions
                    WHERE account_key = %s AND quantity > 0
                    ORDER BY buy_date ASC, instrument ASC
                    """,
                    (account_key,),
                ).fetchall()
            )

    def unlock_t1_positions(self, account_key: str, business_date: date) -> int:
        """T+1 rule: shares bought strictly before business_date become sellable."""
        with self.connect() as conn:
            res = conn.execute(
                """
                UPDATE stock_trading_positions
                SET available_quantity = quantity, updated_at = now()
                WHERE account_key = %s AND buy_date < %s AND available_quantity < quantity
                """,
                (account_key, business_date),
            )
            conn.commit()
            return res.rowcount

    def record_risk_event(self, ev: dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO stock_risk_events (
                  business_date, plan_id, layer, rule_code, severity, action, instrument, message, detail_json
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                """,
                (
                    ev["business_date"],
                    ev.get("plan_id"),
                    ev["layer"],
                    ev["rule_code"],
                    ev.get("severity", "WARNING"),
                    ev.get("action", "WARN"),
                    ev.get("instrument"),
                    ev["message"],
                    json.dumps(ev.get("detail", {}), ensure_ascii=False, default=str),
                ),
            )
            conn.commit()

    def upsert_order_attempt(self, conn: psycopg.Connection, order: dict[str, Any]) -> None:
        conn.execute(
            """
            INSERT INTO stock_order_attempts (
              client_order_id, plan_id, account_key, execution_mode, business_date,
              instrument, stock_name, side, quantity, filled_quantity, price,
              average_fill_price, urgency_stage, price_level, model_version_id,
              prediction_date, status, broker_order_id, fee_total, error_message,
              audit_json, updated_at
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, now())
            ON CONFLICT (client_order_id) DO UPDATE SET
              plan_id = COALESCE(EXCLUDED.plan_id, stock_order_attempts.plan_id),
              business_date = EXCLUDED.business_date,
              stock_name = COALESCE(NULLIF(EXCLUDED.stock_name, ''), stock_order_attempts.stock_name),
              quantity = EXCLUDED.quantity,
              filled_quantity = EXCLUDED.filled_quantity,
              price = EXCLUDED.price,
              average_fill_price = EXCLUDED.average_fill_price,
              urgency_stage = EXCLUDED.urgency_stage,
              price_level = EXCLUDED.price_level,
              model_version_id = COALESCE(EXCLUDED.model_version_id, stock_order_attempts.model_version_id),
              prediction_date = COALESCE(EXCLUDED.prediction_date, stock_order_attempts.prediction_date),
              status = EXCLUDED.status,
              broker_order_id = COALESCE(EXCLUDED.broker_order_id, stock_order_attempts.broker_order_id),
              fee_total = EXCLUDED.fee_total,
              error_message = EXCLUDED.error_message,
              audit_json = EXCLUDED.audit_json,
              updated_at = now()
            """,
            (
                order["client_order_id"],
                order.get("plan_id"),
                order.get("account_key", "paper:default"),
                order.get("execution_mode", "paper"),
                order["business_date"],
                order["instrument"],
                order.get("stock_name", ""),
                order["side"],
                int(order["quantity"]),
                int(order.get("filled_quantity", 0)),
                float(order["price"]),
                float(order.get("average_fill_price", 0.0)),
                order.get("urgency_stage", "NORMAL"),
                order.get("price_level", "BID1"),
                order.get("model_version_id"),
                order.get("prediction_date"),
                order["status"],
                order.get("broker_order_id"),
                float(order.get("fee_total", 0.0)),
                order.get("error_message"),
                json.dumps(order.get("audit", {}), ensure_ascii=False, default=str),
            ),
        )

    def fetch_order_attempts_for_date(
        self,
        account_key: str,
        business_date: date,
        *,
        side: str | None = None,
    ) -> list[dict[str, Any]]:
        with self.connect() as conn:
            if side:
                return list(
                    conn.execute(
                        """
                        SELECT client_order_id, plan_id, account_key, execution_mode,
                               to_char(business_date, 'YYYY-MM-DD') AS business_date,
                               instrument, stock_name, side, quantity, filled_quantity,
                               price, average_fill_price, urgency_stage, price_level,
                               status, error_message, created_at, updated_at
                        FROM stock_order_attempts
                        WHERE account_key = %s AND business_date = %s AND side = %s
                        ORDER BY created_at ASC
                        """,
                        (account_key, business_date, side),
                    ).fetchall()
                )
            return list(
                conn.execute(
                    """
                    SELECT client_order_id, plan_id, account_key, execution_mode,
                           to_char(business_date, 'YYYY-MM-DD') AS business_date,
                           instrument, stock_name, side, quantity, filled_quantity,
                           price, average_fill_price, urgency_stage, price_level,
                           status, error_message, created_at, updated_at
                    FROM stock_order_attempts
                    WHERE account_key = %s AND business_date = %s
                    ORDER BY created_at ASC
                    """,
                    (account_key, business_date),
                ).fetchall()
            )

    def expire_pending_orders(self, account_key: str, through_date: date, reason: str = "EXPIRED_AT_CLOSE") -> int:
        """Close out unfilled PENDING resting orders after market close."""
        with self.connect() as conn:
            res = conn.execute(
                """
                UPDATE stock_order_attempts
                SET status = 'REJECTED',
                    error_message = COALESCE(error_message, %s),
                    updated_at = now()
                WHERE account_key = %s AND business_date <= %s AND status = 'PENDING'
                """,
                (reason, account_key, through_date),
            )
            conn.commit()
            return res.rowcount

    def cancel_pending_order(self, account_key: str, client_order_id: str, reason: str) -> int:
        """Reject a specific resting PENDING order when a deterministic block supersedes it."""
        with self.connect() as conn:
            res = conn.execute(
                """
                UPDATE stock_order_attempts
                SET status = 'REJECTED',
                    error_message = %s,
                    updated_at = now()
                WHERE account_key = %s AND client_order_id = %s AND status = 'PENDING'
                """,
                (reason, account_key, client_order_id),
            )
            conn.commit()
            return res.rowcount

    def cancel_pending_orders_for_date(self, account_key: str, business_date: date, side: str, reason: str) -> int:
        """Reject all resting PENDING orders on a given date/side when account-level risk blocks execution."""
        with self.connect() as conn:
            res = conn.execute(
                """
                UPDATE stock_order_attempts
                SET status = 'REJECTED',
                    error_message = %s,
                    updated_at = now()
                WHERE account_key = %s AND business_date = %s AND side = %s AND status = 'PENDING'
                """,
                (reason, account_key, business_date, side),
            )
            conn.commit()
            return res.rowcount

    def fetch_pending_buy_orders(self, account_key: str) -> list[dict[str, Any]]:
        """Fetch all resting PENDING BUY orders for frozen_cash synchronization."""
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT client_order_id, price, quantity
                    FROM stock_order_attempts
                    WHERE account_key = %s AND side = 'BUY' AND status = 'PENDING'
                    """,
                    (account_key,),
                ).fetchall()
            )

    def set_frozen_cash(self, account_key: str, frozen_cash: float) -> None:
        """Persist book-reserved cash for resting PENDING BUY orders without double-deducting available_cash."""
        with self.connect() as conn:
            conn.execute(
                """
                UPDATE stock_trading_accounts
                SET frozen_cash = GREATEST(0, round(%s::numeric, 6)::double precision), updated_at = now()
                WHERE account_key = %s AND frozen_cash IS DISTINCT FROM GREATEST(0, round(%s::numeric, 6)::double precision)
                """,
                (frozen_cash, account_key, frozen_cash),
            )
            conn.commit()


    def fetch_filled_orders(self, account_key: str) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT client_order_id, plan_id, account_key, execution_mode,
                           to_char(business_date, 'YYYY-MM-DD') AS business_date,
                           instrument, stock_name, side, filled_quantity,
                           average_fill_price, fee_total, model_version_id, created_at
                    FROM stock_order_attempts
                    WHERE account_key = %s AND status = 'FILLED' AND filled_quantity > 0
                    ORDER BY business_date ASC, created_at ASC
                    """,
                    (account_key,),
                ).fetchall()
            )

    def fetch_corporate_share_lots(self, account_key: str) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(conn.execute(
                """SELECT 'CORP:' || instrument || ':' || ex_date::text AS client_order_id, instrument,
                          share_date::text AS business_date, bonus_quantity AS filled_quantity,
                          0 AS average_fill_price, 0 AS fee_total, 'BUY' AS side,
                          true AS corporate_shares
                   FROM stock_paper_corporate_actions
                   WHERE account_key = %s AND shares_credited""",
                (account_key,),
            ).fetchall())

    def save_realized_trades(self, trades: list[dict[str, Any]]) -> int:
        if not trades:
            return 0
        inserted = 0
        with self.connect() as conn:
            for t in trades:
                row = conn.execute(
                    """
                    INSERT INTO stock_realized_trades (
                      trade_key, account_key, execution_mode, plan_id, model_version_id,
                      instrument, stock_name, buy_order_id, sell_order_id, buy_date, sell_date,
                      quantity, buy_price, sell_price, buy_fee, sell_fee,
                      cost_basis, sell_amount, gross_profit, net_profit,
                      gross_return, net_return, holding_days
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (trade_key) DO NOTHING
                    RETURNING trade_key
                    """,
                    (
                        t["trade_key"],
                        t["account_key"],
                        t["execution_mode"],
                        t.get("plan_id"),
                        t.get("model_version_id"),
                        t["instrument"],
                        t.get("stock_name", ""),
                        t["buy_order_id"],
                        t["sell_order_id"],
                        t["buy_date"],
                        t["sell_date"],
                        int(t["quantity"]),
                        float(t["buy_price"]),
                        float(t["sell_price"]),
                        float(t["buy_fee"]),
                        float(t["sell_fee"]),
                        float(t["cost_basis"]),
                        float(t["sell_amount"]),
                        float(t["gross_profit"]),
                        float(t["net_profit"]),
                        float(t["gross_return"]),
                        float(t["net_return"]),
                        int(t.get("holding_days", 1)),
                    ),
                ).fetchone()
                if row:
                    inserted += 1
            conn.commit()
        return inserted

    def mark_position_prices(self, account_key: str, prices: dict[str, float]) -> None:
        if not prices:
            return
        with self.connect() as conn:
            with conn.cursor() as cursor:
                cursor.executemany(
                    """UPDATE stock_trading_positions SET last_price = %s, updated_at = now()
                       WHERE account_key = %s AND instrument = %s AND last_price IS DISTINCT FROM %s""",
                    [(price, account_key, instrument, price) for instrument, price in prices.items()],
                )

    def fetch_risk_veto_instruments(self) -> set[str]:
        with self.connect() as conn:
            rows = conn.execute(
                """SELECT DISTINCT unnest(instruments) AS instrument FROM stock_event_facts
                   WHERE event_role = 'RISK_ONLY' AND published_at BETWEEN now() - interval '72 hours' AND now()"""
            ).fetchall()
        return {row["instrument"] for row in rows}

    def fetch_realized_trades(
        self, execution_mode: str = "paper", limit: int = 200, *,
        account_key: str | None = None, from_date: date | None = None, through_date: date | None = None,
    ) -> list[dict[str, Any]]:
        with self.connect() as conn:
            return list(
                conn.execute(
                    """
                    SELECT trade_key, instrument, stock_name,
                           to_char(buy_date, 'YYYY-MM-DD') AS buy_date,
                           to_char(sell_date, 'YYYY-MM-DD') AS sell_date,
                           quantity, buy_price, sell_price, buy_fee, sell_fee,
                           cost_basis, sell_amount, gross_profit, net_profit,
                           gross_return, net_return, holding_days, model_version_id
                    FROM stock_realized_trades
                    WHERE execution_mode = %s
                      AND (%s::text IS NULL OR account_key = %s)
                      AND (%s::date IS NULL OR sell_date >= %s)
                      AND (%s::date IS NULL OR sell_date <= %s)
                    ORDER BY sell_date DESC, created_at DESC
                    LIMIT %s
                    """,
                    (execution_mode, account_key, account_key, from_date, from_date, through_date, through_date, limit),
                ).fetchall()
            )
