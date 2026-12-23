<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                                                   ░██
                                                   ░██
░██░████░███████  ░███████  ░███████ ░██░████░████████
░███   ░██    ░██░██    ░██░██    ░██░███   ░██    ░██
░██    ░█████████░██       ░██    ░██░██    ░██    ░██
░██    ░██       ░██    ░██░██    ░██░██    ░██   ░███
░██     ░███████  ░███████  ░███████ ░██     ░█████░██

                                ░██
                                ░██
░████████  ░███████  ░███████░████████░████████░██░████░███████  ░███████
░██    ░██░██    ░██░██         ░██  ░██    ░██░███   ░██    ░██░██
░██    ░██░██    ░██ ░███████   ░██  ░██    ░██░██    ░█████████ ░███████
░███   ░██░██    ░██       ░██  ░██  ░██   ░███░██    ░██              ░██
░██░█████  ░███████  ░███████    ░████░█████░██░██     ░███████  ░███████
░██                                         ░██
░██                                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 postgres
🟩 postgresql
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/record-postgres

The record store of `@leyyo/record` on PostgreSQL, over a database of `@leyyo/sql-postgres`: one
table per collection, `(key text PRIMARY KEY, value jsonb, cas text)`.

```bash
npm install @leyyo/core @leyyo/sql @leyyo/sql-postgres @leyyo/record @leyyo/record-sql @leyyo/record-postgres
```

```ts
SqlPostgres.create('main').configure({ host, database, user, password }).attach();
PostgresRecordStore.create().database('main').schema('sales').attach(); // the record store `main`
```

- `.schema(...)` names a schema of the database for the tables. A collection creates it with its
  table when it is missing (`ensureCollection`, `CREATE SCHEMA IF NOT EXISTS`), so the user needs
  the right to create a schema, or the schema must exist.
- Conditions use `#>` paths, `jsonb_typeof` guards and `COLLATE "C"` for strings; unique indexes are
  partial expression indexes. An index holds the `jsonb` value of each field (`ASC NULLS FIRST`,
  the order of a find) and, unless it is unique, the key column at its end, so a find with an
  equality, an order and a window reads it without a sort.
- Its tests run the shared tests of `@leyyo/record-testing` when `SQL_POSTGRES_HOST` is set,
  with the other `SQL_POSTGRES_*` keys of `@leyyo/sql-postgres`'s config.
