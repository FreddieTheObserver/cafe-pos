# CafePOS

`DESIGN.md` is the specification. `docs/api.md` section 9 lists where the code is known to differ. If you find another difference, report it instead of picking a side.

## Commands

- Setup, once per checkout: `pnpm install`. The developer provides `apps/api/.env`.
- Services: `docker compose up -d`, then `pnpm db:migrate` (Postgres is on port 5433)
- Quick check, after each step: `pnpm typecheck && pnpm test` (needs no services)
- Lint, as CI runs it: `pnpm --filter @cafepos/api exec eslint "{src,test}/**/*.ts"` (`pnpm lint` also rewrites files)
- Integration tests: `pnpm build`, then `pnpm test:e2e` with the environment variable `STRIPE_API_BASE=http://localhost:12111` (needs the services). Without the variable, payment tests call the real Stripe test API.
- One integration suite: add part of its file name, for example `pnpm test:e2e refunds`
- Browser journeys: `pnpm test:journey` (needs the services). Set `PLAYWRIGHT_CHANNEL=msedge` to use Edge if Playwright's own browser is missing.
- After any change to a request, a response or a socket event: use the `api-change` skill

## Rules that are easy to break

- Money is integer minor units (satang) plus a currency code. Never a float, never whole baht.
- Prices come from the server. Never trust an amount from a client.
- An order becomes `PAID` only when a payment succeeds, through the Stripe webhook or a cash payment. The status endpoint never sets it.
- Order status changes are guarded updates (`WHERE id = ? AND status = ?`). Zero rows means 409.
- Store a payment webhook before you process it. The same event can arrive twice.
- `detail` in an error response never contains driver messages, stack traces or connection strings.

## Boundaries

- Ask first: new dependencies, the permission matrix, payments, refunds, anything that deletes data.
- Never edit by hand: `apps/api/drizzle/meta/`, migrations on `main`, `docs/openapi.json` and `packages/api-client/src/generated/`.

## Done means

1. The quick check and lint pass, and the integration tests too if you touched the database, payments or permissions.
2. New behaviour has a test that fails without the change.
3. You list what you did not check.
