-- Compare the immutable debits to call projections. Never infer provider cost from retail.
WITH debits AS (
  SELECT account_id,call_id,sum(debt_delta::numeric-lot_delta) retail,
         bool_or(kind='charge' AND lot_delta<0 AND memo ? 'historical_batch') historical,
         CASE WHEN count(*)=1 THEN
           max(CASE WHEN kind='charge' AND memo->>'unlimited'='true'
                     AND memo->>'metered_pico_usd' ~ '^[0-9]{1,19}$'
                    THEN (memo->>'metered_pico_usd')::numeric END)
         END metered
  FROM ledger_entries WHERE kind IN ('charge','debt') AND call_id IS NOT NULL
  GROUP BY account_id,call_id
), receipts AS (
  -- Bound the cast and accept only amounts representable in whole pico-USD.
  SELECT id,account_id,model,agent_npub,tariff_id,coalesce(finished_at,created_at) stamp,usage,state,charge,hold_amount,
         CASE WHEN state='settled' AND jsonb_typeof(usage->'cost_usd')='string'
                   AND usage->>'cost_usd' ~ '^[0-9]{1,16}([.][0-9]{1,12})?([eE]-[0-9]{1,2})?$'
                  THEN (usage->>'cost_usd')::numeric * 1000000000000 END pico
  FROM calls
), usage_rows AS (
  SELECT c.id,c.model,c.agent_npub,c.tariff_id,c.stamp,
         CASE WHEN c.usage->>'prompt' ~ '^[0-9]{1,19}$' THEN (c.usage->>'prompt')::numeric END input,
         CASE WHEN c.usage->>'completion' ~ '^[0-9]{1,19}$' THEN (c.usage->>'completion')::numeric END output,
         CASE WHEN c.usage->>'cached_prompt' ~ '^[0-9]{1,19}$' THEN (c.usage->>'cached_prompt')::numeric END cached,
         c.account_id, CASE WHEN c.state='settled' THEN coalesce(d.retail,0) ELSE 0 END retail, c.state,
         -- Settlement uses the original reservation, even if the owner changes later.
         c.state='settled' AND (c.hold_amount>0 OR coalesce(d.historical,false)) paid,
         c.state='settled' AND c.hold_amount=0 AND NOT coalesce(d.historical,false) waived, d.metered,
         -- Compare once per call, including split debits. A waived meter is never a debit.
         CASE WHEN d.historical THEN c.hold_amount<>0 OR c.charge IS DISTINCT FROM 0 OR d.retail IS DISTINCT FROM 2*c.pico
              WHEN c.state='settled' THEN
                c.charge IS DISTINCT FROM coalesce(d.retail,0)
                OR (c.hold_amount=0 AND (d.metered IS NULL OR d.retail<>0))
              ELSE d.call_id IS NOT NULL OR coalesce(c.charge,0)<>0 END mismatch,
         CASE WHEN c.pico=trunc(c.pico) THEN trunc(c.pico) END cost
  FROM receipts c LEFT JOIN debits d ON c.id=d.call_id AND c.account_id=d.account_id
  WHERE c.state IN ('settled','pending_reconcile','resolved_written_off') OR d.call_id IS NOT NULL OR coalesce(c.charge,0)<>0
)
