, summary AS (
  SELECT a.id, a.owner_kind, a.owner_ref, coalesce(sum(retail),0) retail,
         count(*) FILTER (WHERE paid) paid_calls,
         count(*) FILTER (WHERE waived) waived_calls,
         count(*) FILTER (WHERE paid AND cost IS NULL) paid_missing,
         count(*) FILTER (WHERE waived AND cost IS NULL) waived_missing,
         coalesce(sum(retail) FILTER (WHERE paid),0) paid_retail,
         coalesce(sum(cost) FILTER (WHERE paid),0) paid_sum,
         coalesce(sum(cost) FILTER (WHERE waived),0) waived_sum,
         CASE WHEN count(*) FILTER (WHERE waived AND metered IS NULL)=0
              THEN coalesce(sum(metered) FILTER (WHERE waived),0) END waived_metered,
         count(*) FILTER (WHERE paid AND retail<>2*cost) off_ratio,
         count(*) FILTER (WHERE state='pending_reconcile') pending,
         count(*) FILTER (WHERE state='resolved_written_off') written_off,
         count(*) FILTER (WHERE mismatch) mismatches
  FROM billing_accounts a LEFT JOIN usage_rows u ON u.account_id=a.id
  GROUP BY GROUPING SETS ((a.id,a.owner_kind,a.owner_ref),())
), amounts AS (
  SELECT *, paid_missing+waived_missing missing,
         CASE WHEN paid_missing=0 THEN paid_sum END paid_cost,
         CASE WHEN waived_missing=0 THEN waived_sum END waived_cost
  FROM summary
), reports AS (
  SELECT id,jsonb_build_object('owner',owner_ref,'kind',owner_kind,'retail',retail::text,
    'wholesale',(paid_cost+waived_cost)::text,'margin',(retail-paid_cost-waived_cost)::text,
    'paid_calls',paid_calls,'waived_calls',waived_calls,'paid_retail',paid_retail::text,
    'paid_cost',paid_cost::text,'waived_cost',waived_cost::text,'waived_metered',waived_metered::text,
    'paid_missing',paid_missing,'waived_missing',waived_missing,
    'paid_2x_variance',(paid_retail-2*paid_cost)::text,
    'paid_off_ratio',CASE WHEN paid_missing=0 THEN off_ratio END,'missing',missing,
    'pending',pending,'written_off',written_off,'mismatches',mismatches) row_data FROM amounts
), page AS (
  SELECT * FROM reports WHERE id IS NOT NULL AND ($1::uuid IS NULL OR id<$1)
  ORDER BY id DESC LIMIT 26
)
SELECT jsonb_build_object('total',(SELECT row_data FROM reports WHERE id IS NULL),
  'customers',coalesce((SELECT jsonb_agg(row_data ORDER BY id DESC) FROM (SELECT * FROM page ORDER BY id DESC LIMIT 25) v),'[]'),
  'next_before',CASE WHEN (SELECT count(*) FROM page)>25 THEN (SELECT id FROM page ORDER BY id DESC OFFSET 24 LIMIT 1) END)
