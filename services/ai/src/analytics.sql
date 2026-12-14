-- Shared ledger rows, then one snapshot for all three grouping levels and the page.
, classified AS (
  SELECT u.*, a.owner_ref owner, to_char(stamp AT TIME ZONE 'UTC','YYYY-MM-DD') AS day,
         CASE WHEN paid THEN 'paid' WHEN waived THEN 'waived'
              WHEN state='resolved_written_off' THEN 'written_off' ELSE 'pending' END status
  FROM usage_rows u JOIN billing_accounts a ON a.id=u.account_id
  WHERE ($1::int=0 OR stamp>=now()-interval '24 hours' * $1)
    AND ($2::text IS NULL OR model=$2)
    AND ($3::text IS NULL OR a.owner_ref=$3)
    AND ($4::text IS NULL OR agent_npub=$4)
    AND ($10::text IS NULL OR strpos(lower(u.id::text),lower($10))>0
         OR strpos(lower(model),lower($10))>0 OR strpos(lower(agent_npub),lower($10))>0
         OR strpos(lower(a.owner_ref),lower($10))>0)
    AND ($11::date IS NULL OR stamp >= ($11::timestamp AT TIME ZONE 'UTC'))
    AND ($12::date IS NULL OR stamp < (($12 + 1)::timestamp AT TIME ZONE 'UTC'))
), filtered AS (
  SELECT * FROM classified WHERE $5::text IS NULL OR status=$5
), summary AS (
  SELECT model,day,count(*) calls,
         CASE WHEN count(input)=count(*) THEN sum(input) END input,
         CASE WHEN count(output)=count(*) THEN sum(output) END output,
         coalesce(sum(retail),0) retail,
         count(*) FILTER (WHERE paid) paid_calls,
         count(*) FILTER (WHERE waived) waived_calls,
         count(*) FILTER (WHERE status='pending') pending,
         count(*) FILTER (WHERE status='written_off') written_off,
         count(*) FILTER (WHERE (paid OR waived) AND cost IS NULL) missing,
         CASE WHEN count(*) FILTER (WHERE paid AND cost IS NULL)=0
              THEN coalesce(sum(cost) FILTER (WHERE paid),0) END paid_cost,
         CASE WHEN count(*) FILTER (WHERE waived AND cost IS NULL)=0
              THEN coalesce(sum(cost) FILTER (WHERE waived),0) END waived_cost,
         count(*) FILTER (WHERE paid AND retail<>2*cost) off_ratio,
         coalesce(sum(retail) FILTER (WHERE paid),0) paid_retail,
         count(*) FILTER (WHERE mismatch) mismatches
  FROM filtered GROUP BY GROUPING SETS ((),(model),(day))
), reports AS (
  SELECT model,day,jsonb_build_object(
    'calls',calls,'input',input,'output',output,'retail',retail::text,
    'cost',(paid_cost+waived_cost)::text,'margin',(retail-paid_cost-waived_cost)::text,
    'paid_calls',paid_calls,'waived_calls',waived_calls,'pending',pending,'written_off',written_off,
    'missing',missing,'paid_cost',paid_cost::text,'waived_cost',waived_cost::text,
    'paid_off_ratio',CASE WHEN paid_cost IS NOT NULL THEN off_ratio END,
    'paid_2x_variance',(paid_retail-2*paid_cost)::text,'mismatches',mismatches) data
  FROM summary
), keyed AS (
  -- Normalize to descending numeric keys without converting money to floats.
  SELECT *, (CASE WHEN $9::text='asc' THEN -1 ELSE 1 END) *
    CASE $8::text WHEN 'at' THEN (extract(epoch FROM stamp)*1000000)::bigint
      WHEN 'cost' THEN cost WHEN 'retail' THEN CASE WHEN paid OR waived THEN retail END
      WHEN 'margin' THEN retail-cost WHEN 'input' THEN input WHEN 'output' THEN output
    END AS sort_key
  FROM filtered
), page AS (
  SELECT * FROM keyed
  WHERE $7::uuid IS NULL OR
    (sort_key IS NOT NULL,coalesce(sort_key,0),id) <
    ($6::text IS NOT NULL,coalesce($6::text::numeric,0),$7)
  ORDER BY sort_key DESC NULLS LAST,id DESC LIMIT 26
), visible AS (
  SELECT * FROM page ORDER BY sort_key DESC NULLS LAST,id DESC LIMIT 25
)
SELECT jsonb_build_object(
  'total',(SELECT data FROM reports WHERE model IS NULL AND day IS NULL),
  'models',coalesce((SELECT jsonb_agg(data || jsonb_build_object('model',model) ORDER BY model)
                     FROM reports WHERE model IS NOT NULL),'[]'),
  'daily',coalesce((SELECT jsonb_agg(data || jsonb_build_object('day',day) ORDER BY day)
                    FROM reports WHERE day IS NOT NULL),'[]'),
  'requests',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'id',id,'at',to_char(stamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'model',model,'owner',owner,'agent',agent_npub,'status',status,'input',input,'output',output,
    'cached',cached,'retail',CASE WHEN paid OR waived THEN retail::text END,
    'cost',cost::text,'margin',(retail-cost)::text,'tariff',tariff_id)
    ORDER BY sort_key DESC NULLS LAST,id DESC) FROM visible),'[]'),
  'next_cursor',CASE WHEN (SELECT count(*) FROM page)>25 THEN (
    SELECT translate(encode(convert_to(coalesce(sort_key::text,'null') || '/' || id,'UTF8'),
                            'base64'),E'+/=\n','-_')
    FROM visible ORDER BY sort_key ASC NULLS FIRST,id LIMIT 1) END)
