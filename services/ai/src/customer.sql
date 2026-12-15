-- One snapshot. Missing personal account yields zero balances without creating it.
WITH owner AS (
  SELECT id, debt FROM billing_accounts WHERE owner_kind='person' AND owner_ref=$1
), credit AS (
  SELECT coalesce(sum(remaining) FILTER (WHERE kind='monthly_included'),0) monthly,
         coalesce(sum(remaining) FILTER (WHERE kind='purchased'),0) purchased,
         coalesce(sum(remaining) FILTER (WHERE kind='trial'),0) trial,
         coalesce(sum(remaining) FILTER (WHERE kind='adopted'),0) adopted,
         coalesce((SELECT debt FROM owner),0) debt,
         coalesce((SELECT sum(hold_amount) FROM calls WHERE account_id=(SELECT id FROM owner)
                   AND state IN ('held','dispatched','pending_reconcile')),0) held
  FROM lots WHERE account_id=(SELECT id FROM owner) AND (expires_at IS NULL OR expires_at>now())
), entries AS (
  SELECT id, created_at, call_id, kind, memo ? 'historical_batch' historical, lot_delta::numeric-debt_delta delta
  FROM ledger_entries WHERE account_id=(SELECT id FROM owner)
), charges AS (
  -- One settlement can drain several lots and incur debt. Include zero-price settlements.
  -- Keep the original history cursor when a later debit settles a waiver.
  SELECT max(e.id) FILTER (WHERE NOT e.historical) id, c.finished_at AT TIME ZONE 'UTC' stamp, c.agent_npub agent, c.model,
         (c.usage->>'prompt')::bigint + (c.usage->>'completion')::bigint tokens,
         -- Release supplies a history id for zero-price calls, never spend.
         -coalesce(sum(e.delta) FILTER (WHERE e.kind IN ('charge','debt')),0) spend
  FROM entries e JOIN calls c ON c.id=e.call_id AND c.account_id=(SELECT id FROM owner)
  WHERE c.state='settled' AND e.kind IN ('charge','debt','hold_release')
  GROUP BY c.id
), groups AS (
  SELECT dimension, label, sum(spend)::text spend,
         CASE WHEN count(tokens)=count(*) THEN sum(tokens) END tokens
  FROM charges CROSS JOIN LATERAL (VALUES
    ('daily',to_char(stamp,'YYYY-MM-DD')), ('monthly_spend',to_char(stamp,'YYYY-MM')),
    ('agents',agent), ('models',model)) d(dimension,label)
  GROUP BY dimension,label
), series AS (
  SELECT dimension, jsonb_agg(jsonb_build_object('key',label,'spend',spend,'tokens',tokens) ORDER BY label) rows
  FROM groups GROUP BY dimension
), history AS (
  SELECT id, stamp, 'charge' kind, -spend delta, agent, model, tokens FROM charges
  UNION ALL
  SELECT id, created_at AT TIME ZONE 'UTC', kind, delta, null, null, null FROM entries
  WHERE kind NOT IN ('hold','hold_release','charge') AND NOT (kind='debt' AND call_id IS NOT NULL)
), page AS (
  SELECT * FROM history WHERE ($2::bigint IS NULL OR id<$2) ORDER BY id DESC LIMIT $3+1
), visible AS (
  SELECT * FROM page ORDER BY id DESC LIMIT $3
)
SELECT jsonb_build_object(
  'owner',jsonb_build_object('kind','person','npub',$1::text),
  'unlimited',false,
  'available',(monthly+purchased+trial+adopted-debt-held)::text,
  'monthly',monthly::text,'purchased',purchased::text,'trial',trial::text,
  'adopted',adopted::text,'debt',debt::text,'held',held::text,
  'daily','[]'::jsonb,'monthly_spend','[]'::jsonb,'agents','[]'::jsonb,'models','[]'::jsonb,
  'history',coalesce((SELECT jsonb_agg(jsonb_build_object(
     'id',id::text,'at',to_char(stamp,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'kind',kind,
     'delta',delta::text,'agent',agent,'model',model,'tokens',tokens) ORDER BY id DESC) FROM visible),'[]'),
  'next_before',CASE WHEN (SELECT count(*) FROM page)>$3 THEN (SELECT min(id)::text FROM visible) END
) || coalesce((SELECT jsonb_object_agg(dimension,rows) FROM series),'{}') FROM credit
