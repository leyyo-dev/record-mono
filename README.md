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
millisecond, runs of one state). The caller adds no field for it. The key ends every ordered
find, with a window or without, on the databases and in the memory store of `/testing` alike:
records with equal order values come by their key, never in the order they were written.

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
- An index declared for the condition and the order (`(state, expiresAtMs)`) gives such a page
  without a sort ("Indexes" below).

## Indexes

An index a collection declares (`indexes: [{ name: 'due', fields: ['state', 'expiresAtMs'] }]`)
is read by the finds of the SQL stores: an equality or a range on its first fields, and an
`orderBy` on the next ones, with a window or without. The index and the statements write the
same expressions of a field (its keys: the rank of its JSON type, then its value), from one
place in each driver, so the planner of the database matches them.

| Store      | A field in the index                                                         | The key of the record                  | A page `state = ? ORDER BY n` (ascending) |
| ---------- | ---------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------- |
| PostgreSQL | the `jsonb` value, `ASC NULLS FIRST`                                         | appended by the layer                  | index scan, no sort                       |
| MySQL      | rank, number (`DOUBLE`), first 250 characters                                | in every InnoDB index                  | index lookup, no sort                     |
| SQL Server | three computed columns: rank, number (`float`, stored), first 250 characters | in every index (clustered primary key) | index seek, no sort                       |
| Oracle     | rank (descending), number (`BINARY_DOUBLE`), first 1000 bytes                | appended by the layer                  | index range scan, `WINDOW NOSORT STOPKEY` |
| SQLite     | rank, value                                                                  | in every index (`WITHOUT ROWID`)       | index search, no sort                     |

- The fields of the index are in the order of use: the fields compared with `eq` first, then the
  fields of the `orderBy`, in its order. A unique index gets no key column: it would make every
  record unique.
- The planner still decides. SQL Server scanned and sorted a table of 4 000 records and took the
  index at 20 000; Oracle takes it by its estimate of the matching records, which needs the
  statistics of the table (and a histogram on the index columns for a value that is common).
- What no index answers: a negation (`not-eq`, `not-in`), the string operators (`starts`,
  `contains`, `matches`), a condition inside an `any`, and on PostgreSQL a range of strings
  (`jsonb` compares strings by the collation of the database, the store by code point). On MySQL
  and SQL Server a string is sorted by its first 250 characters, on Oracle by its first 1000
  bytes: longer strings that share them come in no promised order among themselves. On MySQL an
  index with conditions, and on Oracle an index with conditions or a unique index of several
  fields, only guards: the statements do not read it. On Oracle a unique index of one field
  answers the conditions of the field, not an order by it. SQL Server has no index for the
  elements of a list.
- A unique index compares the same keys, so what counts as one value follows them: on MySQL and
  Oracle a number is compared as a double (`1` and `1.0` are one value, and integers beyond 2^53
  that share a double are one value), on SQLite by its value; on MySQL a unique text is its first
  250 characters. Keep a big integer that must be unique as a string.
- A descending order (`n DESC`, then the key ascending), of a page or of a find without a
  window, reads the index backward on PostgreSQL and sorts only the ties (incremental sort);
  SQLite sorts the ties too, the other databases sort the matching records, because the key term
  runs the other way.
- An index made by an older version stays as it is: no start and no schema command drops an
  index. A SQL store that finds one under the name with another definition says so once at the
  start, as the developer warning `leyyo.record.changed.index` (the collection, the indexes, the
  fix), and goes on; such an index is still correct (a unique one still guards) but the finds
  may not read it. To renew it, drop it in a migration and run `leyyo run core.schema`, which
  makes it with the current definition.

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
