ALTER TABLE stock_decision_logs
ADD CONSTRAINT stock_decision_nontrade_outcome
CHECK ((decision_type NOT IN ('RISK_BLOCKED', 'HOLD_DECISION') AND action <> 'HOLD')
  OR (outcome_status IN ('PENDING', 'SKIPPED') AND realized_return IS NULL)) NOT VALID;
