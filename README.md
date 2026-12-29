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

_Contracts for Leyyo record keys, revisions, expiration, and storage._

# @leyyo/record-mono

The records of the Leyyo platform: one contract for leyyo's own persistence (keys, revisions, claims, TTL, the clock, the schema) and its stores on every database

Workspaces (each versions on its own), in build order:

| Workspace                                                                            | Package                                                                            | Role                                                                |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [base](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/base)           | [`@leyyo/record`](https://www.npmjs.com/package/@leyyo/record)                     | record stores, record collections, the memory store (`/testing`)    |
| [testing](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/testing)     | [`@leyyo/record-testing`](https://www.npmjs.com/package/@leyyo/record-testing)     | the shared suites every store runs, on Vitest (a dev dependency)    |
| [document](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/document)   | [`@leyyo/record-document`](https://www.npmjs.com/package/@leyyo/record-document)   | record stores on the document stores of `@leyyo/document`           |
| [sql](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/sql)             | [`@leyyo/record-sql`](https://www.npmjs.com/package/@leyyo/record-sql)             | record stores on the SQL databases of `@leyyo/sql`                  |
| [couchbase](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/couchbase) | [`@leyyo/record-couchbase`](https://www.npmjs.com/package/@leyyo/record-couchbase) | the record store on Couchbase                                       |
| [mongodb](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/mongodb)     | [`@leyyo/record-mongodb`](https://www.npmjs.com/package/@leyyo/record-mongodb)     | the record store on MongoDB                                         |
| [firestore](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/firestore) | [`@leyyo/record-firestore`](https://www.npmjs.com/package/@leyyo/record-firestore) | the record store on Firestore                                       |
| [dynamodb](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/dynamodb)   | [`@leyyo/record-dynamodb`](https://www.npmjs.com/package/@leyyo/record-dynamodb)   | the record store on DynamoDB                                        |
| [cosmos](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/cosmos)       | [`@leyyo/record-cosmos`](https://www.npmjs.com/package/@leyyo/record-cosmos)       | the record store on Azure Cosmos DB                                 |
| [couchdb](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/couchdb)     | [`@leyyo/record-couchdb`](https://www.npmjs.com/package/@leyyo/record-couchdb)     | the record store on Apache CouchDB, without transactions            |
| [postgres](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/postgres)   | [`@leyyo/record-postgres`](https://www.npmjs.com/package/@leyyo/record-postgres)   | the record store on PostgreSQL                                      |
| [mysql](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/mysql)         | [`@leyyo/record-mysql`](https://www.npmjs.com/package/@leyyo/record-mysql)         | the record store on MySQL                                           |
| [mssql](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/mssql)         | [`@leyyo/record-mssql`](https://www.npmjs.com/package/@leyyo/record-mssql)         | the record store on SQL Server 2025 and Azure SQL                   |
| [oracle](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/oracle)       | [`@leyyo/record-oracle`](https://www.npmjs.com/package/@leyyo/record-oracle)       | the record store on Oracle Database 21c and later                   |
| [sqlite](https://github.com/leyyo-dev/record-mono/tree/main/workspaces/sqlite)       | [`@leyyo/record-sqlite`](https://www.npmjs.com/package/@leyyo/record-sqlite)       | the record store on SQLite, for tutorials, tests and small services |

## Paged reads

`RecordCollection.find` (and `StoreCollection.find` below it) reads a page with `limit` and
`offset`. The pages of an ordered find never skip or repeat a record that did not change between
them: every store ends the order with the key of the record, so the order is total also when
many records have the same values at the `orderBy` fields (uploads expiring in the same
millisecond, runs of one state). The caller adds no field for it. The key ends every ordered
find, with a window or without, on the databases and in the memory store of `/testing` alike:
records with equal order values come by their key, never in the order they were written.

The key runs in the direction of the last `orderBy` field, in every store
(`storeMatcher.keyDirection`; the stores on `@leyyo/document` from its 2.0.48 on): after an ascending field ascending, after a descending one
descending. So a descending order is the ascending one reversed, record for record, and the
index that gives the ascending order gives the descending one read backward, without a sort. How
two keys compare is the store's own (a collation, the bytes of the id), so do not build on the
order of records with equal order values across stores.

```ts
const page = await uploads.find({
  where: [{ path: 'state', op: 'eq', values: ['uploading'] }],
  orderBy: [{ path: 'expiresAtMs', direction: 'asc' }], // read as: expiresAtMs, then the key
  // { path: 'expiresAtMs', direction: 'desc' } is read as: expiresAtMs DESC, then the key DESC
  limit: 100,
  offset: 200,
});
```

- A record written, inserted or removed between two pages may move the ones after it by a place,
  as in every list read by `offset`; a loop over a set that changes while it is read pages by
  `after` instead ("Keyset pages" below).
- Without an `orderBy` a find promises no order and no stable pages; no sort is added to it, so
  "any 100 that match" stays as cheap as it is. A paged list gives an `orderBy`.
- An index declared for the condition and the order (`(state, expiresAtMs)`) gives such a page
  without a sort ("Indexes" below).

### Keyset pages

A find with `after` gives the records strictly after a place in the order of the query: the
`orderBy` fields with their directions, then the key (in the direction of the last field),
exactly the order the store writes. The place is the order values and the key of the last record read;
`storeMatcher.position(record, orderBy)` makes it of a record the caller holds. Nothing that
happens before the place moves the page: a record that leaves an earlier page (removed, expired,
written to another state), the record of the place itself being removed, an insert before it. No
record that stays is skipped or read twice, and a record inserted behind the place is read when
its turn comes.

```ts
const orderBy = [{ path: 'expiresAtMs', direction: 'asc' }] as const;
let after: StoreAfter | undefined;
for (;;) {
  const page = await uploads.find({
    where: [{ path: 'state', op: 'eq', values: ['uploading'] }],
    orderBy,
    limit: 100,
    ...(after === undefined ? {} : { after }),
  });
  const last = page.at(-1);
  if (last === undefined) {
    break;
  }
  await work(page); // may remove or rewrite the records of the page
  after = storeMatcher.position(last, orderBy);
}
```

- `after` is `{ values, key }`: one value per `orderBy` term, in its order, and the key of the
  record. A field the record does not have is `undefined` there (`null` is the JSON `null`, which
  is another place), so a place kept as JSON (a cursor handed to a client) must keep which values
  were missing: `JSON.stringify` writes `undefined` in an array as `null`.
- Only with an `orderBy`; an `offset` together with `after`, a place with another number of
  values than the order has terms, an empty key or a value that is no JSON value is the developer
  error `leyyo.record.store.invalid-after`.
- With a `select`, the place of a record needs the `orderBy` paths among the selected ones.
- The SQL stores and the memory store of `/testing` answer it in the statement: the comparison of
  rows, written out term by term over the same key expressions the `ORDER BY` and the index use
  (the values of the place are bound once, as JSON, and their keys computed by the database). An
  index declared for the condition and the order is read from the place on, without a sort:
  PostgreSQL `Index Scan` with `state = ? AND n >= ?` as its index condition (the ties before the
  place are filtered), MySQL `Index range scan` (`type: range`, no filesort), SQLite an index
  search without a temporary B-tree. After a value of a descending first field the records are
  two ranges of the index: the ones at or below the value, and last the ones without the field.
  The store reads them in two statements: the records that have the field, with the place as a
  bound of the index read backward (PostgreSQL: `Index Scan Backward`, index condition
  `state = ? AND n <= ?`; MySQL: `Index range scan ... (reverse)`; SQLite: an index search with
  `<expr><?`; no sort on any), then, only when that page came short of its `limit` (or has
  none), the records without the field, by `state = ? AND n IS NULL`. So the last page of a
  descending read costs a second, small statement, and the two are not one snapshot (no two
  pages are).
- The stores on `@leyyo/document` (MongoDB, Couchbase, Cosmos DB, CouchDB, DynamoDB, Firestore,
  and `DocumentRecordStore` of any other) hand the place to the document layer (`after` of its
  `find`, `@leyyo/document` 2.0.48 and later), whose key is the key of the record: MongoDB and
  Couchbase compare the place in the query, Firestore reads from a cursor on a query it sorts
  itself, Cosmos DB compares it in the statement of a query it sorts itself, and DynamoDB and
  CouchDB, which sort nothing in the database, compare it in the scan the layer sorts. What each
  costs, and where the layer reads past the place instead (a place with a list or an object on
  MongoDB and Cosmos DB, an inequality on another field on Firestore), is in the README of
  `@leyyo/document`, "Keyset pages". On MongoDB a missing field and `null` are one place of the
  order.
- Every store reads the page itself: a store of your own (`StoreCollection.readQuery`) gets the
  `after` of the query and answers the records strictly after it. One that reads no `after`
  answers the first page again, and a loop over the pages would never end: `StoreCollection.find`
  refuses a page that holds the record of its place (the same key with the order values of the
  place) with the developer error `leyyo.record.store.ignored-after`, which names the store.
  `recordStoreSuite` of `@leyyo/record-testing` has the case (record-t86).

### Groups

The groups of an `aggregate` with a `groupBy` come in a total order whenever the query has an
`orderBy`, a `limit` or an `offset`: the `groupBy` paths the order does not name end it,
ascending, in every store (the rule of `@leyyo/document`). So groups that are equal in the order
(the same total) keep their places between two pages, and a window without an order is a window
of the groups by their keys. A group read with none of the three promises no order.

## Indexes

An index a collection declares (`indexes: [{ name: 'due', fields: ['state', 'expiresAtMs'] }]`)
is read by the finds of the SQL stores: an equality or a range on its first fields, and an
`orderBy` on the next ones, with a window or without. The index and the statements write the
same expressions of a field (its keys: the rank of its JSON type, then its value), from one
place in each driver, so the planner of the database matches them.

| Store      | A field in the index                                                         | The key of the record                  | A page `state = ? ORDER BY n` (ascending) | The same page descending               |
| ---------- | ---------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------- | -------------------------------------- |
| PostgreSQL | the `jsonb` value, `ASC NULLS FIRST`                                         | appended by the layer                  | index scan, no sort                       | `Index Scan Backward`, no sort         |
| MySQL      | rank, number (`DOUBLE`), first 250 characters                                | in every InnoDB index                  | index lookup, no sort                     | index lookup `(reverse)`, no sort      |
| SQL Server | three computed columns: rank, number (`float`, stored), first 250 characters | in every index (clustered primary key) | index seek, no sort                       | `Index Seek` backward, no sort         |
| Oracle     | rank (descending), number (`BINARY_DOUBLE`), first 1000 bytes                | appended by the layer                  | index range scan, `WINDOW NOSORT STOPKEY` | not run (the same statement, backward) |
| SQLite     | rank, value                                                                  | in every index (`WITHOUT ROWID`)       | index search, no sort                     | index search, no temporary B-tree      |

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
- Records with big values (a chunk of an upload, a mebibyte in a field). An ordered read never
  fails for their size, and where the index gives the order nothing is sorted. Where the database
  sorts (an order no index has, an order of several fields in mixed directions, or a table the
  planner would rather scan: a new one without statistics, or a condition most of its records
  match), what the sort holds differs:

  | Store      | A sort of records with big values                                                                                                                                     |
  | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | PostgreSQL | holds the row with a pointer to the value (TOAST); the value is read for the rows of the answer                                                                       |
  | MySQL      | holds the whole rows, the `JSON` value too (since 8.0.20), and fails with error 1038 on a row that does not fit `sort_buffer_size`; the store then reads in two steps |
  | SQL Server | never failed here (40 records of a mebibyte, sorted both ways); what its sort holds was not looked at                                                                 |
  | Oracle     | never failed here (the same records, sorted both ways); what its sort holds was not looked at                                                                         |
  | SQLite     | holds the rows in its temporary B-tree, in memory or in its temporary file                                                                                            |

  On MySQL the first try is always the plain statement, the one an index answers a page at a
  time. When it fails with "Out of sort memory" (`ER_OUT_OF_SORTMEMORY`), the same find is sent
  again as one statement of two steps: the key and the order keys of every record that matches
  in a derived table, that table sorted and cut to the window, and the records joined to it by
  their key. So the sort holds keys alone, and the price is a read of every matching record
  before the window, once more than the failed try. A `select` of small fields does not spare
  the first try: MySQL sorts the columns the statement reads, not the ones it answers. A claim
  (`claimDue`) whose sort fails the same way is done by compare-and-set over such a read. To
  keep the first try from failing, declare the index of the condition and the order, or raise
  `sort_buffer_size` of the server above the biggest record. The store remembers the read that
  failed by its shape (the table, the conditions and the order, without the place and the
  window), in the process: the next pages of the same read are sent in two steps at once, so a
  loop pays the failed try once (5 to 7 ms each on MySQL 8.4 here: 41 pages of one record paid
  40 of them before, 1 now). After 64 reads of a shape the plain statement is tried once more
  (a table that got its statistics reads the index again), and an index made on the table
  (`ensureIndex`) forgets its shapes; at most 64 shapes are kept per store.

- A descending order (`n DESC`, then the key descending), of a page or of a find without a
  window, reads the index backward on PostgreSQL, MySQL, SQL Server and SQLite, without a sort
  (record-t87; Oracle gets the same statement and was not run for it). An order of several
  fields in mixed directions (`a ASC, b DESC`) is in no index, forward or backward, and sorts.
- An index made by an older version, or made of a declaration that changed since (another list
  of fields under the same name), stays as it is: no start and no schema command drops an
  index. A SQL store that finds one under the name with another definition says so once at the
  start, as the developer warning `leyyo.record.changed.index` (the collection, the indexes, the
  fix), and goes on; such an index is still correct (a unique one still guards) but the finds
  may not read it. To renew it, drop it in a migration and run `leyyo run core.schema`, which
  makes it with the current definition. What "another definition" compares is what the catalog
  of the database tells:

  | Store      | Compared with the declaration                                                                            | Not compared                               |
  | ---------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
  | PostgreSQL | the paths of the fields in their order, the key column at the end, `UNIQUE`, the paths of the conditions | the operators and values of the conditions |
  | MySQL      | three key parts per field, the path of each part in order, uniqueness, whether it has conditions         | the conditions themselves                  |
  | SQLite     | the whole statement from its columns on (fields, keys, conditions), `UNIQUE`                             | nothing                                    |
  | SQL Server | three computed columns per field, the path of each in order                                              | the conditions (it has no unique index)    |
  | Oracle     | the number of columns (three per field, and the key), uniqueness                                         | the paths: a list of as many other fields  |

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
