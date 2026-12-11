UPDATE stock_review_insights
SET status = 'ARCHIVED', updated_at = now()
WHERE status = 'ACTIVE' AND (
  (title = '市场冰点期严守 L1 仓位阀门'
   AND action_rule = '保持温度 <25 锁死 <=20% 仓位，绝不人工情绪化突破上限。')
  OR (title = '决策与结果分离复盘'
      AND action_rule = '坚持每笔闭环卖出后对照原 Evidence 快照核查因子是否如期兑现。')
);
