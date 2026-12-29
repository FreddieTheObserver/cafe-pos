---
paths:
  - "apps/api/src/database/schema/**"
  - "apps/api/drizzle/**"
---

- `DESIGN.md` 7.2 describes the tables and 7.3 the indexes. Update them in the same change.
- A schema change needs a migration from `pnpm db:generate` in the same change. Read the SQL before you keep it.
- After a rename, `pnpm db:generate` asks a question that needs a real terminal. Without one it prints an error, writes no migration and still exits with 0. Ask the developer to run it.
- Never regenerate migration 0000. It contains a hand-written `CREATE EXTENSION citext` that the generator drops.
- The lists in `enums.ts` drive both the TypeScript types and the database `CHECK`. Change them there only, and generate a migration.
