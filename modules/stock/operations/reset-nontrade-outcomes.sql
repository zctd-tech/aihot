UPDATE stock_decision_logs
SET outcome_status = 'PENDING', realized_return = NULL, updated_at = now()
WHERE (decision_type IN ('RISK_BLOCKED', 'HOLD_DECISION') OR action = 'HOLD')
  AND outcome_status IN ('WIN', 'LOSS', 'NEUTRAL');
