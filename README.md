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
  as in every list read by `offset`; a loop over a set that changes while it is read pages by
  `after` instead ("Keyset pages" below).
- Without an `orderBy` a find promises no order and no stable pages; no sort is added to it, so
  "any 100 that match" stays as cheap as it is. A paged list gives an `orderBy`.
- An index declared for the condition and the order (`(state, expiresAtMs)`) gives such a page
  without a sort ("Indexes" below).

### Keyset pages

A find with `after` gives the records strictly after a place in the order of the query: the
`orderBy` fields with their directions, then the key ascending, exactly the order the store
writes. The place is the order values and the key of the last record read;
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
  search without a temporary B-tree. A descending first term after a present value has no such
  bound (its missing values come last, which no single range names): the index still gives the
  order, and the rows before the place are filtered.
- The stores on `@leyyo/document` (MongoDB, Couchbase, Cosmos DB, CouchDB, DynamoDB, Firestore,
  and `DocumentRecordStore` of any other) hand the place to the document layer (`after` of its
  `find`, `@leyyo/document` 2.0.47 and later), whose key is the key of the record: MongoDB and
  Couchbase compare the place in the query, Firestore reads from a cursor on a query it sorts
  itself, Cosmos DB compares it in the statement of a query it sorts itself, and DynamoDB and
  CouchDB, which sort nothing in the database, compare it in the scan the layer sorts. What each
  costs, and where the layer reads past the place instead (a place with a list or an object on
  MongoDB and Cosmos DB, an inequality on another field on Firestore), is in the README of
  `@leyyo/document`, "Keyset pages". On MongoDB a missing field and `null` are one place of the
  order. On Firestore a query it sorts itself ends with the key in the direction of the last
  order term (Firestore's own rule), so after a descending last term the records of equal order
  values come by their key descending, in a find and in its pages alike; the pages still hold
  every record once.
- Every store reads the page itself: a store of your own (`StoreCollection.readQuery`) gets the
  `after` of the query and answers the records strictly after it.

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
- Records with big values (a chunk of an upload, a mebibyte in a field). An ordered read never
  fails for their size, and where the index gives the order nothing is sorted. Where the database
  sorts (a descending order, an order no index has, or a table the planner would rather scan: a
  new one without statistics, or a condition most of its records match), what the sort holds
  differs:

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
  keep the first try from failing, declare the index of the condition and the order and read
  ascending, or raise `sort_buffer_size` of the server above the biggest record.

- A descending order (`n DESC`, then the key ascending), of a page or of a find without a
  window, reads the index backward on PostgreSQL and sorts only the ties (incremental sort);
  SQLite sorts the ties too, the other databases sort the matching records, because the key term
  runs the other way.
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
