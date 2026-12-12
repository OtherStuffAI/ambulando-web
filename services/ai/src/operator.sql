-- Compare the immutable debits to call projections. Never infer provider cost from retail.
WITH debits AS (
  SELECT account_id,call_id,sum(debt_delta::numeric-lot_delta) retail
  FROM ledger_entries WHERE kind IN ('charge','debt') AND call_id IS NOT NULL
  GROUP BY account_id,call_id
), usage_rows AS (
  SELECT c.account_id, coalesce(d.retail,0) retail, c.state,
         coalesce(d.retail,0) <> coalesce(c.charge,0) mismatch,
         CASE WHEN c.usage->>'cost_usd' ~ '^[0-9]{1,16}([.][0-9]{1,12})?$'
              THEN ((c.usage->>'cost_usd')::numeric*1000000000000)::numeric(40,0) END cost
  FROM calls c LEFT JOIN debits d ON c.id=d.call_id AND c.account_id=d.account_id
  WHERE c.state IN ('settled','pending_reconcile','resolved_written_off') OR d.call_id IS NOT NULL
), summary AS (
  SELECT a.id, a.owner_kind, a.owner_ref, coalesce(sum(retail),0) retail,
         CASE WHEN count(*) FILTER (WHERE state='settled' AND cost IS NULL)=0
              THEN coalesce(sum(cost) FILTER (WHERE state='settled'),0) END wholesale,
         count(*) FILTER (WHERE state='settled' AND cost IS NULL) missing,
         count(*) FILTER (WHERE state='pending_reconcile') pending,
         count(*) FILTER (WHERE state='resolved_written_off') written_off,
         count(*) FILTER (WHERE mismatch) mismatches
  FROM billing_accounts a LEFT JOIN usage_rows u ON u.account_id=a.id
  GROUP BY GROUPING SETS ((a.id,a.owner_kind,a.owner_ref),())
), reports AS (
  SELECT id,jsonb_build_object('owner',owner_ref,'kind',owner_kind,'retail',retail::text,
    'wholesale',wholesale::text,'margin',(retail-wholesale)::text,'missing',missing,
    'pending',pending,'written_off',written_off,'mismatches',mismatches) row_data FROM summary
), page AS (
  SELECT * FROM reports WHERE id IS NOT NULL AND ($1::uuid IS NULL OR id<$1)
  ORDER BY id DESC LIMIT 26
)
SELECT jsonb_build_object('total',(SELECT row_data FROM reports WHERE id IS NULL),
  'customers',coalesce((SELECT jsonb_agg(row_data ORDER BY id DESC) FROM (SELECT * FROM page ORDER BY id DESC LIMIT 25) v),'[]'),
  'next_before',CASE WHEN (SELECT count(*) FROM page)>25 THEN (SELECT id FROM page ORDER BY id DESC OFFSET 24 LIMIT 1) END)
