---
name: api-change
description: Change a CafePOS API request, response, route, error code or socket event and carry it through to every client. Use for any change to a controller, a DTO, a type that a route returns, an error code or a socket event.
---

# API change

The contract flows one way: API code, `docs/openapi.json`, generated client types, then the apps.

1. Name the change: added, changed or removed. If a kiosk that is already running would break, stop and ask.
2. If it changes which roles may call a route, update `apps/api/test/authz-matrix.e2e-spec.ts` first and see it fail.
3. Change the API code: the DTO, the controller or the type that the service returns. Add or change the tests next to it.
4. Run `pnpm openapi`. Read the diff of `docs/openapi.json`. It must show only what you intended.
5. Run `pnpm --filter @cafepos/api-client generate`, then `pnpm typecheck`. Each type error is a client that you still have to fix. The command stops at the first package that fails, so repeat it until it passes.
6. Socket events are not in `docs/openapi.json`. If one changed, update `packages/api-client/src/realtime.ts` by hand.
7. Update `DESIGN.md` section 5 and `docs/api.md`. `pnpm test` compares the routes, roles, error codes and enums in `docs/api.md` with the code, but not the fields. If a route moved, update `postman/cafepos.postman_collection.json` too.
8. Run the quick check, lint and the integration tests as `AGENTS.md` describes. If a screen changed, also run the browser journeys.

Report the contract diff, the clients you changed and anything you did not run.
