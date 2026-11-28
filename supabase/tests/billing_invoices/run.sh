#!/usr/bin/env bash
# ============================================================
# Real-Postgres tests for migration 043 (GST invoicing).
#
# Throwaway postgres:16 container; never touches a real database.
#
# Scenario A (db "postgres"):
#   stubs → 040 → legacy seed → PREFLIGHT → fingerprint
#   → 043 (--single-transaction, as production would run it)
#   → 043 again (re-run safety) → fingerprint must be IDENTICAL
#   → 10 functional / 20 security / 30 rounding-fixture assertions
#   → concurrency hammer → rollback must REFUSE (GST invoices exist)
# Scenario B (db "rb"):
#   stubs → 040 → seed → fingerprint → 043 → rollback (allowed:
#   no GST invoices yet) → fingerprint IDENTICAL → 043 re-applies.
#
# Usage: bash supabase/tests/billing_invoices/run.sh
# ============================================================
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash on Windows: don't mangle /tmp paths

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
NAME="wacrm-invoice-test-$$"
IMAGE="${POSTGRES_IMAGE:-postgres:16}"
PARALLEL_DISTINCT="${PARALLEL_DISTINCT:-60}"
PARALLEL_SAME="${PARALLEL_SAME:-25}"
TMPDIR_LOCAL="$(mktemp -d)"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$TMPDIR_LOCAL"; }
trap cleanup EXIT

host_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }
copy_in() { docker cp "$(host_path "$1")" "$NAME:/tmp/$(basename "$1")"; }
# psql_file DB FILE [extra psql args...]
psql_file() {
  local db="$1" file="$2"; shift 2
  copy_in "$file"
  docker exec "$NAME" psql -U postgres -d "$db" -q -v ON_ERROR_STOP=1 "$@" -f "/tmp/$(basename "$file")" 2>&1 \
    | sed -e 's/^psql:[^ ]* NOTICE:  /  /' -e '/already exists, skipping/d'
  return "${PIPESTATUS[0]}"
}
psql_cmd() { local db="$1"; shift; docker exec "$NAME" psql -U postgres -d "$db" -q -v ON_ERROR_STOP=1 -At -c "$1"; }
fingerprint() { copy_in "$HERE/fingerprint.sql"; docker exec "$NAME" psql -U postgres -d "$1" -At -f /tmp/fingerprint.sql; }

echo "== generating tax fixtures from the real src/lib/billing/tax.ts"
(cd "$HERE" && npx --yes tsx gen-tax-fixtures.ts > "$TMPDIR_LOCAL/fixtures.csv")
echo "   $(wc -l < "$TMPDIR_LOCAL/fixtures.csv") rows"

docker run -d --name "$NAME" -e POSTGRES_PASSWORD=test "$IMAGE" -c max_connections=200 >/dev/null
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 2

# ---------------------------------------------------------------- A
echo "== [A] stubs, 040, legacy seed"
psql_file postgres "$HERE/00_supabase_stubs.sql"
psql_file postgres "$ROOT/supabase/migrations/040_saas_billing.sql"
psql_file postgres "$HERE/05_seed_legacy.sql"

echo "== [A] preflight (read-only)"
copy_in "$ROOT/supabase/preflight/043_billing_invoices.preflight.sql"
docker exec "$NAME" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/043_billing_invoices.preflight.sql
if docker exec "$NAME" psql -U postgres -At -f /tmp/043_billing_invoices.preflight.sql | grep -q '|FAIL|'; then
  echo "FAIL preflight reported FAIL on a valid pre-043 database"; exit 1
fi

BEFORE="$(fingerprint postgres)"
echo "== [A] 043 with --single-transaction, then again (re-run)"
psql_file postgres "$ROOT/supabase/migrations/043_billing_invoices.sql" --single-transaction
psql_file postgres "$ROOT/supabase/migrations/043_billing_invoices.sql" >/dev/null
AFTER="$(fingerprint postgres)"
[ "$BEFORE" = "$AFTER" ] || { echo "FAIL pre-existing billing data changed: $BEFORE -> $AFTER"; exit 1; }
echo "ok  every pre-existing subscription/payment/invoice/billing_details/webhook/plan value identical after 043 x2 ($AFTER)"

echo "== [A] functional assertions"
psql_file postgres "$HERE/10_assertions.sql"
echo "== [A] security / isolation / compatibility assertions"
psql_file postgres "$HERE/20_security.sql"
echo "== [A] rounding: application output vs DB constraints"
docker cp "$(host_path "$TMPDIR_LOCAL/fixtures.csv")" "$NAME:/tmp/fixtures.csv"
psql_file postgres "$HERE/30_rate_fixtures.sql"
echo "== [A] discounts, account-deletion guard, deactivation"
psql_file postgres "$HERE/40_discounts_accounts.sql"

echo "== [A] concurrency: $PARALLEL_DISTINCT distinct payments + $PARALLEL_SAME racers on one payment"
FY="$(psql_cmd postgres "SELECT invoice_financial_year(now())")"
START="$(psql_cmd postgres "SELECT COALESCE((SELECT last_number FROM invoice_sequences WHERE financial_year = '$FY'), 0)")"
psql_cmd postgres "
  INSERT INTO payments (id, account_id, provider, provider_payment_id, amount, currency, status)
  SELECT ('00000000-0000-0000-0001-' || lpad(g::text, 12, '0'))::uuid,
         '00000000-0000-0000-0000-0000000000a1', 'razorpay', 'pay_conc_' || g, 999.00, 'INR', 'captured'
  FROM generate_series(0, $PARALLEL_DISTINCT) g;" >/dev/null
pids=()
for i in $(seq 1 "$PARALLEL_DISTINCT"); do
  docker exec "$NAME" psql -U postgres -q -v ON_ERROR_STOP=1 -At -c \
    "SET ROLE service_role; SELECT test_issue('00000000-0000-0000-0000-0000000000a1', ('00000000-0000-0000-0001-' || lpad('$i', 12, '0'))::uuid)" >/dev/null &
  pids+=($!)
done
for _ in $(seq 1 "$PARALLEL_SAME"); do
  docker exec "$NAME" psql -U postgres -q -v ON_ERROR_STOP=1 -At -c \
    "SET ROLE service_role; SELECT test_issue('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0001-000000000000')" >/dev/null &
  pids+=($!)
done
fail=0
for p in "${pids[@]}"; do wait "$p" || fail=$((fail + 1)); done
[ "$fail" -eq 0 ] || { echo "FAIL $fail concurrent issue_invoice calls errored"; exit 1; }
EXPECTED=$((PARALLEL_DISTINCT + 1))
psql_cmd postgres "
DO \$\$
DECLARE n_new INT; n_distinct INT; min_seq INT; max_seq INT; last INT; same_payment INT;
BEGIN
  SELECT count(*), count(DISTINCT invoice_number), min(sequence_number), max(sequence_number)
    INTO n_new, n_distinct, min_seq, max_seq
  FROM invoices WHERE financial_year = '$FY' AND sequence_number > $START AND sequence_number < 900000;
  SELECT last_number INTO last FROM invoice_sequences WHERE financial_year = '$FY';
  SELECT count(*) INTO same_payment FROM invoices WHERE payment_id = '00000000-0000-0000-0001-000000000000';
  IF n_new <> $EXPECTED THEN RAISE EXCEPTION 'FAIL expected $EXPECTED new invoices, got %', n_new; END IF;
  IF n_distinct <> n_new THEN RAISE EXCEPTION 'FAIL duplicate invoice numbers'; END IF;
  IF min_seq <> $START + 1 OR max_seq <> $START + $EXPECTED THEN RAISE EXCEPTION 'FAIL not gapless: % .. %', min_seq, max_seq; END IF;
  IF last <> max_seq THEN RAISE EXCEPTION 'FAIL counter % ahead of issued %', last, max_seq; END IF;
  IF same_payment <> 1 THEN RAISE EXCEPTION 'FAIL % invoices for one payment under race', same_payment; END IF;
END
\$\$;" >/dev/null
echo "ok  $EXPECTED concurrent invoices as service_role: unique, gapless ($((START + 1))..$((START + EXPECTED))), 1 invoice for the raced payment"

echo "== [A] rollback must refuse once GST invoices exist"
copy_in "$ROOT/supabase/rollbacks/043_billing_invoices.down.sql"
if docker exec "$NAME" psql -U postgres -q -v ON_ERROR_STOP=1 --single-transaction -f /tmp/043_billing_invoices.down.sql >/dev/null 2>&1; then
  echo "FAIL rollback ran despite issued GST invoices"; exit 1
fi
[ "$(psql_cmd postgres "SELECT to_regclass('public.invoice_sequences') IS NOT NULL")" = "t" ] || { echo "FAIL refused rollback still changed schema"; exit 1; }
echo "ok  rollback refused and changed nothing"

# ---------------------------------------------------------------- B
echo "== [B] fresh db: 043 → rollback → 043"
psql_cmd postgres "CREATE DATABASE rb" >/dev/null
psql_file rb "$HERE/00_supabase_stubs.sql" >/dev/null
psql_file rb "$ROOT/supabase/migrations/040_saas_billing.sql" >/dev/null
psql_file rb "$HERE/05_seed_legacy.sql" >/dev/null
B0="$(fingerprint rb)"
psql_file rb "$ROOT/supabase/migrations/043_billing_invoices.sql" --single-transaction >/dev/null
docker exec "$NAME" psql -U postgres -d rb -q -v ON_ERROR_STOP=1 --single-transaction -f /tmp/043_billing_invoices.down.sql >/dev/null
B1="$(fingerprint rb)"
[ "$B0" = "$B1" ] || { echo "FAIL rollback changed pre-043 data"; exit 1; }
LEFT="$(psql_cmd rb "SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND column_name IN ('tax_treatment','gross_amount','discount_amount','amount_refunded','attempts','state_code')) + (SELECT count(*) FROM pg_trigger WHERE tgname = 'prevent_account_delete_with_financial_records') + (CASE WHEN to_regclass('public.account_deactivations') IS NULL THEN 0 ELSE 1 END) + (SELECT count(*) FROM pg_proc WHERE proname IN ('issue_invoice','invoice_line_items_sum','prevent_account_delete_with_financial_records'))")"
[ "$LEFT" = "0" ] || { echo "FAIL rollback left $LEFT 043 columns"; exit 1; }
psql_file rb "$ROOT/supabase/migrations/043_billing_invoices.sql" --single-transaction >/dev/null
echo "ok  rollback removes every 043 object, leaves pre-043 data identical, and 043 re-applies cleanly"

echo "ALL BILLING INVOICE DB TESTS PASSED"
