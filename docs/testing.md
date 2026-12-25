# Manual Testing & Operations Guide

## 1. Local Postgres Setup

```bash
docker compose up -d
cp .env.example .env
# Generate JWT_SECRET (min 32 chars) and configure LLM_API_KEY in .env:
node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(32).toString('hex'))" >> .env
# Enable DEMO_MODE=true only when using /demo/bootstrap and the local demo UI
pnpm build
pnpm db:migrate
pnpm db:seed
```

Start backend (with `DEMO_MODE=true` for `/demo/bootstrap`) and demo UI in two terminals:

```bash
DEMO_MODE=true pnpm start
pnpm web:dev
```

Open `http://127.0.0.1:5173` for the three-column sales console (Inbox, Chat Simulator, Order Slip) plus Orders, Products lookup, and Activity Log views.

## 2. Quick API Smoke Test (curl)

Fetch demo tokens for seeded tenant `minh-an`:

```bash
curl -s "http://127.0.0.1:3000/demo/bootstrap?slug=minh-an" | jq .
```

Export `CUST_TOKEN`, `SALES_TOKEN`, and `ADMIN_TOKEN` from the response, then test:

```bash
# List catalog products
curl -s -H "Authorization: Bearer $SALES_TOKEN" \
  "http://127.0.0.1:3000/products" | jq .

# Tenant-wide activity log
curl -s -H "Authorization: Bearer $SALES_TOKEN" \
  "http://127.0.0.1:3000/audit" | jq .

# Search debugger
curl -s -H "Authorization: Bearer $SALES_TOKEN" \
  "http://127.0.0.1:3000/products/search?q=tc%20den" | jq .

# Send customer message (immediate turn)
curl -s -X POST "http://127.0.0.1:3000/conversations/new/messages" \
  -H "Authorization: Bearer $CUST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"lấy c 5 bịch tc đen vs 2 hũ mứt dâu 1,2kg","processImmediately":true}' | jq .

# Customer confirm draft
curl -s -X POST "http://127.0.0.1:3000/orders/<ORDER_ID>/customer-confirm" \
  -H "Authorization: Bearer $CUST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"version":1}' | jq .

# Sales approve (requires Idempotency-Key + If-Match)
curl -s -X POST "http://127.0.0.1:3000/orders/<ORDER_ID>/approve" \
  -H "Authorization: Bearer $SALES_TOKEN" \
  -H "Idempotency-Key: manual-approve-1" \
  -H "If-Match: 2" | jq .

# Sales cancel & release stock
curl -s -X POST "http://127.0.0.1:3000/orders/<ORDER_ID>/cancel" \
  -H "Authorization: Bearer $SALES_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reason":"manual test cancel"}' | jq .
```

## 3. Staff Accounts and Credit Limits

The first admin is created from the command line. It reads `APP_DATABASE_URL` from `.env` and the password from
`STAFF_PASSWORD`, so the password never shows in the process list:

```bash
read -rs STAFF_PASSWORD && export STAFF_PASSWORD # at least 8 characters
pnpm staff:create --tenant minh-an --email boss@example.test --role admin
```

The admin does the rest through the API:

```bash
API=http://127.0.0.1:3000
JSON="Content-Type: application/json"
TOKEN=$(curl -s -X POST "$API/auth/login" -H "$JSON" \
  -d "{\"tenantSlug\":\"minh-an\",\"email\":\"boss@example.test\",\"password\":\"$STAFF_PASSWORD\"}" | jq -r .token)
AUTH="Authorization: Bearer $TOKEN"

# Create a warehouse account, then lock it
STAFF_ID=$(curl -s -X POST "$API/admin/users" -H "$AUTH" -H "$JSON" \
  -d '{"email":"kho@example.test","password":"change-me-soon","role":"warehouse"}' | jq -r .id)
curl -s -X PATCH "$API/admin/users/$STAFF_ID" -H "$AUTH" -H "$JSON" -d '{"active":false}' | jq -c .
curl -s -H "$AUTH" "$API/admin/users" | jq -c '.users[]'

# Error path: the last active admin cannot be locked (409)
ADMIN_ID=$(curl -s -H "$AUTH" "$API/admin/users" | jq -r '.users[] | select(.email=="boss@example.test") | .id')
curl -s -X PATCH "$API/admin/users/$ADMIN_ID" -H "$AUTH" -H "$JSON" -d '{"active":false}' | jq -c .

# Set a credit limit; null removes it
CUSTOMER_ID=$(curl -s -H "$AUTH" "$API/customers?limit=1" | jq -r '.customers[0].id')
curl -s -X PUT "$API/admin/customers/$CUSTOMER_ID/credit-limit" -H "$AUTH" -H "$JSON" \
  -d '{"creditLimitVnd":5000000}' | jq -c .
```

## 4. Warehouse and Credit Flow (curl)

Follows one manual order from entry to payment. The demo `ADMIN_TOKEN` may call every endpoint here; staff accounts get
their own token from `POST /auth/login`.

```bash
API=http://127.0.0.1:3000
AUTH="Authorization: Bearer $ADMIN_TOKEN"
JSON="Content-Type: application/json"
RUN=$(date +%s) # makes the idempotency keys new on every run

CUSTOMER_ID=$(curl -s "$API/demo/bootstrap?slug=minh-an" | jq -r '.customers[0].id')
read -r PRODUCT_ID UNIT_ID <<< "$(curl -s -H "$AUTH" "$API/products" | jq -r '.products[0] | "\(.id) \(.units[0].id)"')"

# Receive stock, then send the same key again: "replayed" is true and stock does not grow twice
for i in 1 2; do
  curl -s -X POST "$API/stock/receipts" -H "$AUTH" -H "$JSON" -H "Idempotency-Key: rec-$RUN" \
    -d "{\"productId\":\"$PRODUCT_ID\",\"qty\":50,\"reason\":\"new batch\"}" | jq -c .
done

# Create the order: version 1, awaiting_review
ORDER_ID=$(curl -s -X POST "$API/orders" -H "$AUTH" -H "$JSON" -H "Idempotency-Key: ord-$RUN" \
  -d "{\"customerId\":\"$CUSTOMER_ID\",\"lines\":[{\"productId\":\"$PRODUCT_ID\",\"productUnitId\":\"$UNIT_ID\",\"qty\":2}]}" | jq -r .orderId)

# Each step raises the version by one, which If-Match must name
curl -s -X POST "$API/orders/$ORDER_ID/approve" -H "$AUTH" -H "Idempotency-Key: app-$RUN" -H "If-Match: 1" | jq -c .
curl -s -X POST "$API/orders/$ORDER_ID/ship" -H "$AUTH" -H "Idempotency-Key: ship-$RUN" -H "If-Match: 2" | jq -c .

# Error path: a shipped order cannot be cancelled (409)
curl -s -X POST "$API/orders/$ORDER_ID/cancel" -H "$AUTH" -H "$JSON" -d '{}' | jq -c .

curl -s -X POST "$API/orders/$ORDER_ID/deliver" -H "$AUTH" -H "Idempotency-Key: del-$RUN" -H "If-Match: 3" | jq -c .

# The delivery is now a debit; a payment lowers the balance
curl -s -X POST "$API/customers/$CUSTOMER_ID/payments" -H "$AUTH" -H "$JSON" -H "Idempotency-Key: pay-$RUN" \
  -d '{"amountVnd":10000,"note":"bank transfer"}' | jq -c .
curl -s -H "$AUTH" "$API/customers/$CUSTOMER_ID/ledger" | jq '{balanceVnd, types: [.entries[].type]}'
```

### What the warehouse sees

Uses `API`, `AUTH`, `JSON` and `RUN` from above. Create a warehouse account as in section 3, then:

```bash
read -rs WAREHOUSE_PASSWORD
WH_TOKEN=$(curl -s -X POST "$API/auth/login" -H "$JSON" \
  -d "{\"tenantSlug\":\"minh-an\",\"email\":\"kho@example.test\",\"password\":\"$WAREHOUSE_PASSWORD\"}" | jq -r .token)
WH="Authorization: Bearer $WH_TOKEN"

# Approved orders with the version to send in If-Match; no prices or totals
curl -s -H "$WH" "$API/fulfillment/orders" | jq '.orders'
curl -s -H "$WH" "$API/fulfillment/orders?status=shipping" | jq '.orders'

# Stock per warehouse; units have no pricesByTier for this role
curl -s -H "$WH" "$API/products" | jq '.products[0]'

# Error path: only confirmed and shipping can be listed (400)
curl -s -H "$WH" "$API/fulfillment/orders?status=delivered" | jq -c .

# Stock count flow (warehouse counts, admin approves; warehouse cannot call /stock/adjustments)
COUNT_ID=$(curl -s -X POST "$API/stock/counts" -H "$WH" -H "$JSON" -H "Idempotency-Key: cnt-$RUN" \
  -d "{\"productId\":\"$PRODUCT_ID\",\"countedQty\":10}" | jq -r .id)
curl -s -H "$AUTH" "$API/stock/counts" | jq '{date, summary, pending: [.counts[] | select(.status=="pending") | {id, delta, question, movementsSinceCount}]}'

# Void a wrong count (requires cause), or approve as a different admin (Idempotency-Key)
curl -s -X POST "$API/stock/counts/$COUNT_ID/approve" -H "$AUTH" -H "$JSON" -H "Idempotency-Key: cnt-app-$RUN" \
  -d '{"cause":"damaged bags"}' | jq -c .

# Error path: warehouse calling /stock/adjustments directly returns 403
curl -s -X POST "$API/stock/adjustments" -H "$WH" -H "$JSON" -H "Idempotency-Key: wh-adj-$RUN" \
  -d "{\"productId\":\"$PRODUCT_ID\",\"qtyDelta\":-1,\"reason\":\"bypass\"}" | jq -c .
```

## 5. Running Evaluations

```bash
# Search recall@10 on dev set (no LLM calls)
pnpm eval:search -- --set dev

# Full dev-set comparison experiments (uses LLM_API_KEY from .env)
pnpm eval:experiments -- --set dev --limit 20

# Held-out test set (run ONCE only after finalizing prompts, thresholds, and human label audit)
pnpm eval:experiments -- --set test --runs 3
```
