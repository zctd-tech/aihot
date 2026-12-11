import { getPaperLedgerSummary } from "./paper-ledger-summary.ts";
import { sql } from "@aihot/backend/db";
import { getTrackingDashboardData } from "./position-tracking-service.ts";
import { listDistilledInsights, type DistilledInsightView } from "./review-insights-service.ts";
import { STRONG_BUY_SIGNAL_THRESHOLD, STRONG_SELL_SIGNAL_THRESHOLD } from "./trade-plan-service.ts";

/**
 * 公开只读量化研究面板数据（/api/stock/quant）：
 * - 最新模型注册表（LightGBM / XGBoost / PyTorch Ranking-LSTM / Ensemble 连续权重）
 * - 最新横截面融合排名 Top 30（附分模型百分位、预期超额收益、10% 下行风险分位、点时情感分）
 * - 策略参数回测记录 & AIHOT 历史研报选股 T+1 实证验真
 * - 情感分析双模型（Active vs Shadow）与 RISK_ONLY 风险事件统计
 * - 近期 DAG 任务运行状态
 */
export async function getQuantDashboardData() {
  const [models, latestDateRow, backtests, sentimentStats, riskEvents, recentTasks, evaluations] = await Promise.all([
    sql<{
      id: string;
      model_id: string;
      algorithm: string;
      feature_set: string;
      role_mode: string;
      ensemble_weight: number;
      contract_hash: string;
      metrics_json: Record<string, unknown>;
      updated_at: Date;
    }[]>`
      SELECT DISTINCT ON (model_id)
             id, model_id, algorithm, feature_set, role_mode, ensemble_weight,
             contract_hash, metrics_json, updated_at
      FROM stock_model_versions
      ORDER BY model_id, created_at DESC, id DESC
    `,
    sql<{ d: string | null; exec_d: string | null; model_version_id: string | null }[]>`
      WITH target_date AS (
        SELECT max(prediction_date) AS d
        FROM stock_prediction_ranks
        WHERE model_id = 'ENSEMBLE_FUSION'
      )
      SELECT to_char(r.prediction_date, 'YYYY-MM-DD') AS d,
             to_char(r.execution_date, 'YYYY-MM-DD') AS exec_d,
             r.model_version_id::text AS model_version_id
      FROM stock_prediction_ranks r
      JOIN stock_model_versions mv ON mv.id = r.model_version_id
      JOIN target_date td ON r.prediction_date = td.d
      WHERE r.model_id = 'ENSEMBLE_FUSION'
      ORDER BY mv.created_at DESC, mv.id DESC
      LIMIT 1
    `,
    sql<{
      backtest_id: string;
      source_kind: string;
      model_id: string;
      strategy_name: string;
      initial_cash: number;
      test_start: string | null;
      test_end: string | null;
      closed_trades: number;
      gross_profit: number;
      gross_return: number;
      net_profit: number;
      net_return: number;
      max_drawdown: number;
      win_rate: number;
      rank_ic: number;
      avg_holding_days: number;
      summary_json: Record<string, unknown>;
      equity_curve_json: Array<Record<string, unknown>>;
      created_at: Date;
    }[]>`
      SELECT backtest_id, source_kind, model_id, strategy_name, initial_cash,
             to_char(test_start, 'YYYY-MM-DD') AS test_start,
             to_char(test_end, 'YYYY-MM-DD') AS test_end,
             closed_trades, gross_profit, gross_return, net_profit, net_return,
             max_drawdown, win_rate, rank_ic, avg_holding_days,
             summary_json, equity_curve_json, created_at
      FROM stock_backtest_runs
      ORDER BY (backtest_id = 'aihot_reports_t1_audit_latest') DESC, created_at DESC, backtest_id
      LIMIT 12
    `,
    sql<{
      model_id: string;
      role_mode: string;
      total_scored: string;
      avg_score: number;
      avg_conf: number;
      abstained_cnt: string;
    }[]>`
      SELECT model_id, role_mode, count(*)::text AS total_scored,
             round(avg(sentiment_score)::numeric, 4)::float AS avg_score,
             round(avg(calibrated_conf)::numeric, 4)::float AS avg_conf,
             sum(CASE WHEN abstained THEN 1 ELSE 0 END)::text AS abstained_cnt
      FROM stock_sentiment_scores
      GROUP BY model_id, role_mode
      ORDER BY role_mode ASC, model_id ASC
    `,
    sql<{
      id: string;
      event_key: string;
      source_type: string;
      published_at: Date;
      title: string;
      instruments: string[];
    }[]>`
      SELECT id, event_key, source_type, published_at, title, instruments
      FROM stock_event_facts
      WHERE event_role = 'RISK_ONLY'
      ORDER BY published_at DESC
      LIMIT 10
    `,
    sql<{
      business_key: string;
      task_type: string;
      business_date: string;
      status: string;
      started_at: Date;
      finished_at: Date | null;
      quality_json: Record<string, unknown>;
      error_message: string | null;
    }[]>`
      SELECT business_key, task_type, to_char(business_date, 'YYYY-MM-DD') AS business_date,
             status, started_at, finished_at, quality_json, error_message
      FROM stock_quant_task_runs
      ORDER BY started_at DESC
      LIMIT 12
    `,
    sql<{
      business_key: string;
      model_id: string;
      business_date: string;
      observations: number;
      window_observations: number;
      positive_period_ratio: number | null;
      total_gross_return: number | null;
      total_net_return: number | null;
      max_drawdown: number | null;
      avg_rank_ic: number | null;
      decision: string;
      reason: string;
      retrain_status: string;
    }[]>`
      SELECT business_key, model_id, to_char(business_date, 'YYYY-MM-DD') AS business_date,
             observations, window_observations, positive_period_ratio,
             total_gross_return, total_net_return, max_drawdown, avg_rank_ic,
             decision, reason, retrain_status
      FROM stock_model_evaluations
      ORDER BY business_date DESC
      LIMIT 6
    `,
  ]);

  const latestPredDate = latestDateRow[0]?.d ?? null;
  const latestModelVersionId = latestDateRow[0]?.model_version_id ?? null;
  const rankings = latestPredDate && latestModelVersionId
    ? await sql<{
        rank: number;
        instrument: string;
        stock_name: string;
        sector_name: string;
        score: number;
        expected_return: number;
        up_prob: number;
        downside_quantile: number;
        sentiment_score: number;
        meta_json: Record<string, unknown>;
      }[]>`
        SELECT rank, instrument, stock_name, sector_name, score, expected_return,
               up_prob, downside_quantile, sentiment_score, meta_json
        FROM stock_prediction_ranks
        WHERE model_id = 'ENSEMBLE_FUSION'
          AND prediction_date = ${latestPredDate}::date
          AND model_version_id = ${latestModelVersionId}::bigint
        ORDER BY rank ASC
        LIMIT 30
      `
    : [];

  return {
    predictionDate: latestPredDate,
    executionDate: latestDateRow[0]?.exec_d ?? null,
    models: models.map((m) => ({
      id: Number(m.id),
      modelId: m.model_id,
      algorithm: m.algorithm,
      featureSet: m.feature_set,
      roleMode: m.role_mode,
      ensembleWeight: m.ensemble_weight,
      contractHash: m.contract_hash,
      metrics: m.metrics_json,
      updatedAt: m.updated_at.toISOString(),
    })),
    rankings: rankings.map((r) => ({
      rank: r.rank,
      instrument: r.instrument,
      code: r.instrument.slice(2),
      stockName: r.stock_name,
      sectorName: r.sector_name,
      score: r.score,
      expectedReturn: r.expected_return,
      upProb: r.up_prob,
      downsideQuantile: r.downside_quantile,
      sentimentScore: r.sentiment_score,
      meta: r.meta_json,
    })),
    backtests: backtests.map((b) => ({
      backtestId: b.backtest_id,
      sourceKind: b.source_kind,
      modelId: b.model_id,
      strategyName: b.strategy_name,
      initialCash: b.initial_cash,
      testStart: b.test_start,
      testEnd: b.test_end,
      closedTrades: b.closed_trades,
      grossProfit: b.gross_profit,
      grossReturn: b.gross_return,
      netProfit: b.net_profit,
      netReturn: b.net_return,
      maxDrawdown: b.max_drawdown,
      winRate: b.win_rate,
      rankIc: b.rank_ic,
      avgHoldingDays: b.avg_holding_days,
      summary: b.summary_json,
      equityCurve: b.equity_curve_json,
      createdAt: b.created_at.toISOString(),
    })),
    sentiment: {
      models: sentimentStats.map((s) => ({
        modelId: s.model_id,
        roleMode: s.role_mode,
        totalScored: Number(s.total_scored),
        avgScore: s.avg_score,
        avgConf: s.avg_conf,
        abstainedCount: Number(s.abstained_cnt),
      })),
      riskOnlyAlerts: riskEvents.map((e) => ({
        id: Number(e.id),
        sourceType: e.source_type,
        publishedAt: e.published_at.toISOString(),
        title: e.title,
        instruments: e.instruments,
      })),
    },
    evaluations,
    recentTasks: recentTasks.map((t) => ({
      businessKey: t.business_key,
      taskType: t.task_type,
      businessDate: t.business_date,
      status: t.status,
      startedAt: t.started_at.toISOString(),
      finishedAt: t.finished_at ? t.finished_at.toISOString() : null,
      quality: t.quality_json,
      errorMessage: t.error_message,
    })),
  };
}

/**
 * 交易计划、四层风控与可审计执行面板数据（/api/stock/trading）：
 * 公开匿名仅返回系统模拟盘基准（paper:default），绝不泄露任何实盘账户凭据或敏感信息。
 */
export async function getTradingConsoleData() {
  const executionMode = (process.env.STOCK_EXECUTION_MODE || "paper").toLowerCase();
  const accountKey = "paper:default";

  const [acctRows, positions, plans, riskEvents, orderAttempts, realizedTrades, tracking, distilledInsights, ledgerSummary] = await Promise.all([
    sql<{
      account_key: string;
      execution_mode: string;
      initial_cash: number;
      available_cash: number;
      frozen_cash: number;
      kill_switch_active: boolean;
      kill_switch_reason: string | null;
      config_json: Record<string, unknown>;
      updated_at: Date;
    }[]>`SELECT * FROM stock_trading_accounts WHERE account_key = ${accountKey} LIMIT 1`,
    sql<{
      instrument: string;
      stock_name: string;
      quantity: number;
      available_quantity: number;
      avg_cost: number;
      last_price: number;
      buy_date: string;
      buy_time: Date | null;
      plan_id: string | null;
      rank_grace_used: boolean;
    }[]>`
      SELECT p.instrument, p.stock_name, p.quantity, p.available_quantity, p.avg_cost, p.last_price,
             to_char(p.buy_date, 'YYYY-MM-DD') AS buy_date,
             COALESCE(
               (
                 SELECT oa.created_at
                 FROM stock_order_attempts oa
                 WHERE oa.execution_mode = 'paper'
                   AND oa.status = 'FILLED'
                   AND oa.side = 'BUY'
                   AND oa.instrument = p.instrument
                 ORDER BY CASE WHEN oa.business_date = p.buy_date THEN 0 ELSE 1 END, oa.created_at DESC
                 LIMIT 1
               ),
               p.updated_at
             ) AS buy_time,
             p.plan_id, p.rank_grace_used
      FROM stock_trading_positions p
      WHERE p.account_key = ${accountKey} AND p.quantity > 0
      ORDER BY p.buy_date ASC
    `,
    sql<{
      plan_id: string;
      business_date: string;
      target_execution_date: string | null;
      execution_mode: string;
      status: string;
      evidence_hash: string;
      summary: string;
      market_regime: string;
      max_exposure_pct: number;
      items_json: unknown[];
      risk_audit_json: Record<string, unknown>;
      generated_by: string;
      reviewed_by: string | null;
      review_note: string | null;
      reviewed_at: Date | null;
      created_at: Date;
    }[]>`
      SELECT plan_id, to_char(business_date, 'YYYY-MM-DD') AS business_date,
             to_char(target_execution_date, 'YYYY-MM-DD') AS target_execution_date, execution_mode, status, evidence_hash, summary, market_regime,
             max_exposure_pct, items_json, risk_audit_json, generated_by,
             reviewed_by, review_note, reviewed_at, created_at
      FROM stock_trade_plans
      ORDER BY created_at DESC
      LIMIT 12
    `,
    sql<{
      id: string;
      business_date: string;
      plan_id: string | null;
      layer: string;
      rule_code: string;
      severity: string;
      action: string;
      instrument: string | null;
      message: string;
      created_at: Date;
    }[]>`
      SELECT id, to_char(business_date, 'YYYY-MM-DD') AS business_date,
             plan_id, layer, rule_code, severity, action, instrument, message, created_at
      FROM stock_risk_events
      ORDER BY created_at DESC
      LIMIT 25
    `,
    sql<{
      client_order_id: string;
      plan_id: string | null;
      execution_mode: string;
      business_date: string;
      instrument: string;
      stock_name: string;
      side: string;
      quantity: number;
      filled_quantity: number;
      price: number;
      average_fill_price: number;
      urgency_stage: string;
      price_level: string;
      status: string;
      broker_order_id: string | null;
      fee_total: number;
      error_message: string | null;
      created_at: Date;
    }[]>`
      SELECT client_order_id, plan_id, execution_mode,
             to_char(business_date, 'YYYY-MM-DD') AS business_date,
             instrument, stock_name, side, quantity, filled_quantity, price,
             average_fill_price, urgency_stage, price_level, status,
             broker_order_id, fee_total, error_message, created_at
      FROM stock_order_attempts
      WHERE account_key = ${accountKey}
      ORDER BY created_at DESC
      LIMIT 30
    `,
    sql<{
      trade_key: string;
      instrument: string;
      stock_name: string;
      buy_date: string;
      sell_date: string;
      buy_time: Date | null;
      sell_time: Date | null;
      quantity: number;
      buy_price: number;
      sell_price: number;
      buy_fee: number;
      sell_fee: number;
      cost_basis: number;
      sell_amount: number;
      gross_profit: number;
      net_profit: number;
      gross_return: number;
      net_return: number;
      holding_days: number;
    }[]>`
      SELECT rt.trade_key, rt.instrument, rt.stock_name,
             to_char(rt.buy_date, 'YYYY-MM-DD') AS buy_date,
             to_char(rt.sell_date, 'YYYY-MM-DD') AS sell_date,
             bo.created_at AS buy_time,
             COALESCE(so.created_at, rt.created_at) AS sell_time,
             rt.quantity, rt.buy_price, rt.sell_price, rt.buy_fee, rt.sell_fee,
             rt.cost_basis, rt.sell_amount, rt.gross_profit, rt.net_profit,
             rt.gross_return, rt.net_return, rt.holding_days
      FROM stock_realized_trades rt
      LEFT JOIN stock_order_attempts bo ON bo.client_order_id = rt.buy_order_id
      LEFT JOIN stock_order_attempts so ON so.client_order_id = rt.sell_order_id
      WHERE rt.account_key = ${accountKey}
      ORDER BY rt.sell_date DESC, rt.created_at DESC
      LIMIT 30
    `,
    getTrackingDashboardData().catch(() => ({
      holding: [],
      postSell: [],
      stats: { holdingCount: 0, postSellCount: 0, strongSellAlerts: 0, validatedExits: 0, missedExits: 0 },
    })),
    listDistilledInsights({ status: "ACTIVE", limit: 10 }).catch(() => [] as DistilledInsightView[]),
    getPaperLedgerSummary(),
  ]);

  const acct = acctRows[0];
  const marketValue = positions.reduce((acc, p) => acc + (p.last_price || p.avg_cost) * p.quantity, 0);
  return {
    systemExecutionMode: executionMode,
    signalThresholds: {
      buy: STRONG_BUY_SIGNAL_THRESHOLD,
      sell: STRONG_SELL_SIGNAL_THRESHOLD,
    },
    distilledInsights,
    tracking,
    account: acct
      ? {
          accountKey: acct.account_key,
          executionMode: acct.execution_mode,
          initialCash: acct.initial_cash,
          availableCash: Number(acct.available_cash.toFixed(2)),
          marketValue: Number(marketValue.toFixed(2)),
          totalEquity: Number((acct.available_cash + marketValue).toFixed(2)),
          killSwitchActive: acct.kill_switch_active,
          killSwitchReason: acct.kill_switch_reason,
          config: acct.config_json,
          updatedAt: acct.updated_at.toISOString(),
        }
      : {
          accountKey,
          executionMode: "paper",
          initialCash: 100_000,
          availableCash: 100_000,
          marketValue: 0,
          totalEquity: 100_000,
          killSwitchActive: false,
          killSwitchReason: null,
          config: {},
          updatedAt: new Date().toISOString(),
        },
    realizedSummary: {
      closedTrades: ledgerSummary.closedTrades,
      winRate: Number(ledgerSummary.winRate.toFixed(4)),
      grossProfit: Number(ledgerSummary.grossProfit.toFixed(2)),
      netProfit: Number(ledgerSummary.netProfit.toFixed(2)),
      totalFees: Number(ledgerSummary.totalFees.toFixed(2)),
    },
    positions: positions.map((p) => ({
      instrument: p.instrument,
      code: p.instrument.slice(2),
      stockName: p.stock_name,
      quantity: p.quantity,
      availableQuantity: p.available_quantity,
      avgCost: p.avg_cost,
      lastPrice: p.last_price || p.avg_cost,
      marketValue: Number(((p.last_price || p.avg_cost) * p.quantity).toFixed(2)),
      unrealizedPct: p.avg_cost > 0 ? Number((((p.last_price || p.avg_cost) / p.avg_cost - 1) * 100).toFixed(2)) : 0,
      buyDate: p.buy_date,
      buyTime: p.buy_time ? p.buy_time.toISOString() : null,
      planId: p.plan_id,
      rankGraceUsed: p.rank_grace_used,
    })),
    plans: plans.map((p) => ({
      planId: p.plan_id,
      businessDate: p.business_date,
      targetExecutionDate: p.target_execution_date,
      executionMode: p.execution_mode,
      status: p.status,
      evidenceHash: p.evidence_hash,
      summary: p.summary,
      marketRegime: p.market_regime,
      maxExposurePct: p.max_exposure_pct,
      items: Array.isArray(p.items_json) ? p.items_json : [],
      riskAudit: p.risk_audit_json,
      generatedBy: p.generated_by,
      reviewedBy: p.reviewed_by,
      reviewNote: p.review_note,
      reviewedAt: p.reviewed_at ? p.reviewed_at.toISOString() : null,
      createdAt: p.created_at.toISOString(),
    })),
    riskEvents: riskEvents.map((e) => ({
      id: Number(e.id),
      businessDate: e.business_date,
      planId: e.plan_id,
      layer: e.layer,
      ruleCode: e.rule_code,
      severity: e.severity,
      action: e.action,
      instrument: e.instrument,
      message: e.message,
      createdAt: e.created_at.toISOString(),
    })),
    orderAttempts: orderAttempts.map((o) => ({
      clientOrderId: o.client_order_id,
      planId: o.plan_id,
      executionMode: o.execution_mode,
      businessDate: o.business_date,
      instrument: o.instrument,
      code: o.instrument.slice(2),
      stockName: o.stock_name,
      side: o.side,
      quantity: o.quantity,
      filledQuantity: o.filled_quantity,
      price: o.price,
      averageFillPrice: o.average_fill_price,
      urgencyStage: o.urgency_stage,
      priceLevel: o.price_level,
      status: o.status,
      brokerOrderId: o.broker_order_id,
      feeTotal: o.fee_total,
      errorMessage: o.error_message,
      createdAt: o.created_at.toISOString(),
    })),
    realizedTrades: realizedTrades.map((t) => ({
      ...t,
      buy_time: t.buy_time ? t.buy_time.toISOString() : null,
      sell_time: t.sell_time ? t.sell_time.toISOString() : null,
    })),
  };
}

export async function toggleAccountKillSwitch(active: boolean, reason?: string | null) {
  const accountKey = "paper:default";
  await sql`
    INSERT INTO stock_trading_accounts (account_key, execution_mode, initial_cash, available_cash, kill_switch_active, kill_switch_reason)
    VALUES (${accountKey}, 'paper', 100000, 100000, ${active}, ${reason ?? null})
    ON CONFLICT (account_key) DO UPDATE SET
      kill_switch_active = EXCLUDED.kill_switch_active,
      kill_switch_reason = EXCLUDED.kill_switch_reason,
      updated_at = now()
  `;
  return { accountKey, killSwitchActive: active, killSwitchReason: reason ?? null };
}
