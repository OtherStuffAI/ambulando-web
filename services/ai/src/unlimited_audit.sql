-- Reprice the waived calls using frozen terms and compare to the immutable meter.
WITH meters AS (
    SELECT c.state, c.charge, a.owner_kind, a.owner_ref, g.payer_npub, c.model,
           t.model tariff_model, e.lot_delta, e.debt_delta, e.hold_delta,
           (e.memo->>'metered_pico_usd')::numeric metered,
           (c.usage->>'prompt')::numeric * t.input_pico_per_token
             + coalesce((c.usage->>'cached_prompt')::numeric,0) *
               (coalesce(t.cached_input_pico_per_token,t.input_pico_per_token)-t.input_pico_per_token)
             + (c.usage->>'completion')::numeric * t.output_pico_per_token expected
    FROM calls c JOIN billing_accounts a ON c.account_id=a.id
    JOIN grants g ON c.grant_id=g.id JOIN tariffs t ON c.tariff_id=t.id
    LEFT JOIN ledger_entries e ON e.call_id=c.id AND e.account_id=c.account_id
         AND e.kind='charge' AND e.memo->>'unlimited'='true'
    WHERE c.hold_amount=0 AND c.state='settled'
)
SELECT count(*) settlements, coalesce(sum(metered),0)::text metered,
       count(*) FILTER (WHERE owner_kind<>'person' OR owner_ref<>$1 OR payer_npub<>$1
          OR model<>tariff_model OR charge IS DISTINCT FROM 0 OR metered IS NULL
          OR metered IS DISTINCT FROM expected OR lot_delta<>0 OR debt_delta<>0 OR hold_delta<>0) mismatches
FROM meters
