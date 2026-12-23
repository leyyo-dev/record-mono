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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/record-mono

The records of the Leyyo platform: one contract for leyyo's own persistence (keys, revisions, claims, TTL, the clock, the schema) and its stores on every database

Workspaces (each versions on its own), in build order:

| Folder                 | Package                   | Role                                                                |
| ---------------------- | ------------------------- | ------------------------------------------------------------------- |
| `workspaces/base`      | `@leyyo/record`           | record stores, record collections, the memory store (`/testing`)    |
| `workspaces/testing`   | `@leyyo/record-testing`   | the shared suites every store runs, on Vitest (a dev dependency)    |
| `workspaces/document`  | `@leyyo/record-document`  | record stores on the document stores of `@leyyo/document`           |
| `workspaces/sql`       | `@leyyo/record-sql`       | record stores on the SQL databases of `@leyyo/sql`                  |
| `workspaces/couchbase` | `@leyyo/record-couchbase` | the record store on Couchbase                                       |
| `workspaces/mongodb`   | `@leyyo/record-mongodb`   | the record store on MongoDB                                         |
| `workspaces/firestore` | `@leyyo/record-firestore` | the record store on Firestore                                       |
| `workspaces/dynamodb`  | `@leyyo/record-dynamodb`  | the record store on DynamoDB                                        |
| `workspaces/cosmos`    | `@leyyo/record-cosmos`    | the record store on Azure Cosmos DB                                 |
| `workspaces/couchdb`   | `@leyyo/record-couchdb`   | the record store on Apache CouchDB, without transactions            |
| `workspaces/postgres`  | `@leyyo/record-postgres`  | the record store on PostgreSQL                                      |
| `workspaces/mysql`     | `@leyyo/record-mysql`     | the record store on MySQL                                           |
| `workspaces/mssql`     | `@leyyo/record-mssql`     | the record store on SQL Server 2025 and Azure SQL                   |
| `workspaces/oracle`    | `@leyyo/record-oracle`    | the record store on Oracle Database 21c and later                   |
| `workspaces/sqlite`    | `@leyyo/record-sqlite`    | the record store on SQLite, for tutorials, tests and small services |

## Paged reads

`RecordCollection.find` (and `StoreCollection.find` below it) reads a page with `limit` and
`offset`. The pages of an ordered find never skip or repeat a record that did not change between
them: every store ends the order with the key of the record, so the order is total also when
many records have the same values at the `orderBy` fields (uploads expiring in the same
millisecond, runs of one state). The caller adds no field for it.

```ts
const page = await uploads.find({
  where: [{ path: 'state', op: 'eq', values: ['uploading'] }],
  orderBy: [{ path: 'expiresAtMs', direction: 'asc' }], // read as: expiresAtMs, then the key
  limit: 100,
  offset: 200,
});
```

- A record written, inserted or removed between two pages may move the ones after it by a place,
  as in every list read by `offset`; a loop that removes what it reads asks for the first page
  again instead of raising `offset`.
- Without an `orderBy` a find promises no order and no stable pages; no sort is added to it, so
  "any 100 that match" stays as cheap as it is. A paged list gives an `orderBy`.
- An index declared for the order (`(state, expiresAtMs)`) stays as it is declared: the layer adds
  no key to it (CONTRIBUTING.md, "Paged reads").

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
