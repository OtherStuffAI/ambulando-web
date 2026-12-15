SELECT (coalesce((SELECT sum(remaining) FROM lots WHERE account_id=$1
    AND (expires_at IS NULL OR expires_at>statement_timestamp())),0)
    - coalesce((SELECT sum(hold_amount) FROM calls WHERE account_id=$1
    AND state IN ('held','dispatched','pending_reconcile')),0) - debt)::bigint
FROM billing_accounts WHERE id=$1
