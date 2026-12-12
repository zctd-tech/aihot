import { sql } from "../db.ts";

// Return only the public slice of a plan. Never expose the underlying evidence bundle.
export function publishedTradingPlans() {
  return sql<{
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
    funds_observation: unknown;
    generated_by: string;
    reviewed_by: string | null;
    review_note: string | null;
    reviewed_at: Date | null;
    created_at: Date;
  }[]>`
    SELECT plan_id, to_char(business_date, 'YYYY-MM-DD') AS business_date,
           to_char(target_execution_date, 'YYYY-MM-DD') AS target_execution_date, execution_mode, status, evidence_hash, summary, market_regime,
           max_exposure_pct, items_json, risk_audit_json, generated_by,
           CASE WHEN execution_mode = 'paper' THEN evidence_json->'fundsObservation' END AS funds_observation,
           reviewed_by, review_note, reviewed_at, created_at
    FROM stock_trade_plans
    ORDER BY created_at DESC
    LIMIT 12
  `;
}
