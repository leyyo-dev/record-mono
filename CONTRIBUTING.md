# Contributing

A Leyyo monorepo (the leyyo `mon` rules). Its packages live in `workspaces/<folder>` and each has its
own version; the root `workspaces` field lists them in build order. The developer tools (bump, commit,
publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing
a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry; it is a peer dependency of every package, and a dev
  dependency for its own tests.
- `@leyyo/document` (leyyo/document-mono) is a peer dependency of `@leyyo/record`: the query
  check takes the linear subset of regular expressions (`linearPattern`) from it. It is the base
  package only, no driver.
- `@leyyo/entity-types` (leyyo/entity-mono) is a peer dependency of `@leyyo/record`: the filter
  operators and report functions (`FilterOpItems`, `ReportFnItems`) are the contract the front
  ends share, so the store layer checks against the same lists. It is types and literal lists only.
- Each database has a driver workspace, `@leyyo/record-<database>`, that depends on its driver
  (`@leyyo/document-*` of leyyo/document-mono, `@leyyo/sql-*` of leyyo/sql-mono) and on the shared
  adapter of its kind (`@leyyo/record-document`, `@leyyo/record-sql`).
- `@leyyo/entity` (leyyo/entity-mono) builds its repositories on these stores; nothing here
  depends on it. The store layer and the drivers moved here from leyyo/entity-mono on 2026-12-07
  (`docs/stores.md` of leyyo/common-mono, section 3); their test ids kept their `entity-t` numbers.
- Inside this repository packages resolve to their source through the `@leyyo/record-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/leyyo/namespace.ts` (prefix `leyyo.record`, made with `leyyo g fqn leyyo.record -w base`), never
typed by hand: `@Fqn(FQN)`, `@ErrorDef(FQN, { ... })` and `@Config(FQN, ...)` add the class name,
`FQN.of('X')` names anything else.

- Stores attached after `RecordStoreHost.connect` ran (decided 2026-12-23, record-39, the agent's
  own decision): the host opens what is attached late; the application declares nothing. The pool
  tells the host of every attach (`storePool.watch`, from the moment the host took its list until
  its shutdown hook; `recordStores.$testReset()` ends it too). Since 2026-12-23 that watch is the
  one of `@leyyo/core` 2.0.269 (`createAttachWatch`, a field of the pool as a data-source pool has
  it), and the host's list of late opens, its start flag and the loop of `connectLate` are the
  core's `begin`, `late` and `settle`; the pool is not a `DataSourcePool`, so it makes the watch
  itself, without a reset key of its own (the pool's reset puts it back). The host registers the store with
  `connections` of `@leyyo/core` and begins its open in the attach itself, and gives it its health
  check. `RecordStore.ensureOpen()` (called by `_guarded` of the store and of its collections)
  waits for an open that `connections` knows and that has not ended, so the order of the hooks
  does not matter and no second open is made. `RecordStoreHost.connectLate`, a hook of `ready` and
  of `verify`, waits for the late opens and throws the first failure, so the start fails with the
  store's own error (`StoreUnavailableError` of a driver), never silently; after `verify` a
  failure is logged as an error and the next call opens again. The shutdown hook closes every
  store of the pool, late ones included, and ends the watch. The other way, a hook with
  `before: [RecordStoreHost]`, works (the host is exported) but makes the application know the
  host; it stays allowed. An application that still calls `store.connect()` itself next to the
  host's open makes two `connect()` calls on the store; sharing two concurrent first calls is
  the adapter's (`PooledRecordStore` leaves it to its connection), so the application drops its
  own call.
  After the shutdown `ensureOpen` fails with `StoreUnavailableError` (`op: 'down'`) for a store
  that is not connected, where the operation's own name was given before.

- Paged reads (decided 2026-12-23, record-60; decided by proposal, by the session that works the
  todo, not by the user yet). Found on SQL Server 2025 by file-259: a `find` with `orderBy` and
  `offset` whose order values are equal repeated one record and left another out. Run on the old
  code, the suite test `record-t61` (30 records of two order values, pages of 4 and 7) lost and
  repeated records on SQL Server 2025, PostgreSQL 16 and MySQL 8.4 alike: every one of them says
  that pages are stable only under a unique `ORDER BY` (SQL Server: "the ORDER BY clause contains
  a column or combination of columns that are guaranteed to be unique"; PostgreSQL: different
  `LIMIT`/`OFFSET` values "will give inconsistent results" without a predictable order; MySQL:
  rows with identical `ORDER BY` values come "in any order", differently with a `LIMIT`).
  - The rule: an ordered query with a window (`limit`, `offset` or both; since the same day
    every ordered query, see "Every ordered find" below) ends its order with the
    key of the record, in every store; the caller adds no field. (Ascending at first; now in the
    direction of the last order term in every store: the SQL stores and the memory store since the
    same day, the stores on `@leyyo/document` since its 2.0.48, 2026-12-24; see "The follow-ups
    of the paging work" below.) The key is a column
    (or the document id), never a path of the value, so an `orderBy` cannot name it and there is
    no second term to leave out. A value field that repeats the key (`id`) in an `orderBy` is
    redundant from now on, not wrong.
  - Where it is done: the SQL stores in `SqlStoreCollection.readQuery` (one place for PostgreSQL,
    MySQL, SQL Server, Oracle and SQLite; `writeClaim` had it already), the memory store in its
    sort. The document stores had it in `@leyyo/document` already, and nothing changed here:
    MongoDB sorts by the paths and `_id`, Couchbase by the paths and `META().id`, Cosmos DB by
    the path and the id (its composite index), CouchDB and DynamoDB never sort in the database
    (the base sorts a scan by the paths, then the key), each with the key in the direction of the
    last term since 2026-12-24, and Firestore's own sort ends with
    `__name__` by Firestore's rule (Standard edition: "If an order on `__name__` is not
    specified, it is appended by default", in the direction of the last order; the Enterprise
    edition promises no stable order, which is the document driver's to close).
  - Groups (`aggregate`): the SQL stores end the order of an ordered window with the group keys
    the order does not name (`g0 ASC, ...`), which name a group as the key names a record. The
    document drivers do the same since 2026-12-23 (`@leyyo/document`, document-t319: for every
    ordered or windowed `aggregate`). The memory store's groups (`storeMatcher.group`) are
    sorted by the given order alone, stably over the order of the first record of each group:
    open, it needs a test id.
  - Every ordered find, not only a window (decided 2026-12-23, record-60; decided by proposal,
    by the session that works the todo, not by the user yet). The rule above was built for a
    window in the SQL stores while the memory store ended every ordered find with the key, and
    the README promised the window only. Weighed: (a) the key on every ordered find everywhere,
    or (b) the window only, in the memory store too (ties as written, which is what hid a
    tie-order assumption in flow-mono's tests the same day). Taken: (a). One rule ("an
    `orderBy` is total") is easier to state than two, the document stores always did it, and a
    memory store that orders ties as the databases do shows such an assumption in a unit test.
    `record-t62` holds the statement (ordered without a window: the key once, last).
    - The price, by plan (2026-12-23, `state = ?` ordered by `n` without a window, index
      `(state, n)`, 4 000 rows, 380 and 20 matching; before → after): PostgreSQL 16 the same
      plan in both directions (bitmap index scan, a sort with one more key, 0.41 → 0.52 ms and
      0.45 → 0.47 ms for 380 rows); MySQL 8.4 ascending the same (`Index lookup`, no sort),
      descending a `Sort` of the matching records where the index was read backward without
      one; SQLite 3 ascending the same (`SEARCH ... USING INDEX`), descending now
      `USE TEMP B-TREE FOR LAST TERM OF ORDER BY` (the ties only). So it costs no index and no
      ascending read anything; a descending find without a window pays on MySQL and SQLite
      what a descending page already paid (next entry, "A descending page"), and that index
      order is a day old. SQL Server and Oracle were not measured for it (heavy containers);
      by the page measurement they sort a descending order too.
  - Without an `orderBy`: a find promises no order and so no stable pages, with an `offset` or
    without, and no sort is added. Ordering such a query by the key was weighed and left out: it
    turns "any N that match" into a sort of every match (or, on PostgreSQL, into a walk of the
    primary key that filters, which is slow when few rows match), and on MySQL a sort carries
    the whole JSON value of each row, which is what ran file-mono's chunk links out of sort
    memory (2026-12-02) and why they are read without an order. A paged list gives an `orderBy`;
    a loop that removes what it reads asks for the first page again.
  - Before record-60's index work (below) no declared index served the order. Measured then on
    the generated statement (`state = 'x'` ordered by `n`, `LIMIT 20 OFFSET 40`, index
    `(state, n)`, 2026-12-23), with and without the key term: PostgreSQL 16.15 (200 000 rows,
    20 000 matching) took the index for the condition (bitmap scan) and sorted with a top-N
    heapsort in both, 16 ms each; MySQL 8.4.13 (100 000 rows) scanned the table and sorted in
    both (42 and 44 ms); SQL Server 2025 (10 000 rows) scanned the clustered index and sorted
    (TopN Sort) in both, 482 logical reads each. So the key cost one more column in a sort that
    ran anyway.

- Indexes that the finds read (decided 2026-12-23, record-60; decided by proposal, by the session
  that works the todo, not by the user yet). The cause was two writers of a field's expression:
  `createIndex` wrote one, the builder's equality and `orderKey` others, and no planner matches
  an index by meaning, only by the expression.

  | Store      | The index held                                                      | The equality wrote                                           | The order wrote                                            |
  | ---------- | ------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------- |
  | PostgreSQL | `(value #> '{f}')`, NULLs last                                      | the same (matched)                                           | the same `ASC NULLS FIRST` (not the index's order)         |
  | MySQL      | `CAST(CONCAT(JSON_TYPE(x), ':', JSON_UNQUOTE(x)) AS CHAR(255))`     | `x = CAST(? AS JSON)`                                        | `x ASC` (a JSON value, which no functional key part holds) |
  | SQL Server | a computed column `CAST(JSON_VALUE(...) AS nvarchar(450))`          | `j.t = 1 AND j.v = @p` over `OUTER APPLY OPENJSON`           | three `CASE`s over that join                               |
  | Oracle     | `type \|\| ':' \|\| JSON_QUERY(... WITH ARRAY WRAPPER)` in a `CASE` | `type = 'string' AND '"' \|\| JSON_VALUE(...) = '"' \|\| :1` | three `CASE`s, `NULLS FIRST`                               |
  | SQLite     | `("value" -> '$."f"')` (JSON text)                                  | `json_type(x) = 'text' AND (x ->> '$') = ?`                  | `(x ->> '$')`                                              |
  - One writer: `SqlBuilder.keys(path)` gives the key expressions of a path (the rank of its JSON
    type, then its number and its text, or the value itself where the database orders it:
    PostgreSQL's `jsonb`, SQLite's values). `SqlDialect.createIndex` indexes them,
    `SqlBuilder.order` sorts by them, and an equality or a range compares them: as the exact
    condition (PostgreSQL, SQLite), as a `seek` written before the exact condition (MySQL,
    Oracle: `(seek AND exact)`; never inside a negation or an index definition), or instead of
    it (SQL Server, whose exact condition is a join of `OPENJSON` that no index reads; the keys
    answer `eq`, `in`, the ranges, `true`, `false` and `null` of numbers, booleans and strings
    under 250 characters on the record itself). `record-t67` holds the texts equal per driver.
  - The key column: PostgreSQL and Oracle keep no primary key in an index, so the layer ends an
    index that is not unique with the key column there (Oracle: also not one with conditions);
    InnoDB, SQL Server (clustered primary key) and SQLite (`WITHOUT ROWID`) end every index
    with it themselves, and the layer adds none. A unique index never gets it (`record-t69`).
    With the key, an ascending page comes off the index without a sort on all five.
  - A descending page (`n DESC, key ASC`) still sorted then, except on PostgreSQL (backward
    scan and an incremental sort of the ties). Running the key in the direction of the last
    order term (as Firestore does) closes it and was done the same day ("The follow-ups of the
    paging work" below).
  - Limits taken with it: MySQL's connection collation changes the type of a plain literal, so
    the keys write `_utf8mb4'...'` and `CHARACTER SET utf8mb4` (else the index is never
    matched); MySQL compares the number key with a `DOUBLE` (`0E0`, `CAST(? AS DOUBLE)`). SQL
    Server indexes a `float` computed column only when it is `PERSISTED`; the rank and the text
    are not stored. Oracle keeps a descending column as `SYS_OP_DESCEND(...)`, which is never
    NULL, so its unique indexes are ascending (and answer no order), and the rank is negative
    so that `rank DESC` puts a missing field first without `NULLS FIRST`. Strings are sorted
    by their first 250 characters (MySQL, SQL Server) or 1000 bytes (Oracle); before, they
    were sorted whole.
  - Measured (2026-12-23, `state = ?` ordered by `n`, `LIMIT 20 OFFSET 40`, index `(state, n)`;
    before → after):
    | Store                                                                                       | Rows    | Before                                                       | After                                                             |
    | ------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------ | ----------------------------------------------------------------- |
    | PostgreSQL 16.15                                                                            | 200 000 | bitmap index scan, top-N heapsort, 16 ms                     | `Index Scan using`, no sort, 0.15 ms                              |
    | MySQL 8.4.13                                                                                | 100 000 | table scan, sort, 42 ms                                      | `Index lookup`, no sort                                           |
    | SQL Server 2025                                                                             | 20 000  | clustered index scan, TopN Sort, 1012 logical reads          | `Index Seek` (ordered) and key lookup, no sort, 196 logical reads |
    | Oracle 23.26 Free                                                                           | 20 000  | `TABLE ACCESS FULL`, `WINDOW SORT PUSHED RANK`, 1256 buffers | `INDEX RANGE SCAN`, `WINDOW NOSORT STOPKEY`, 62 buffers           |
    | SQLite 3.43                                                                                 | 20 000  | `SCAN`, `USE TEMP B-TREE FOR ORDER BY`                       | `SEARCH ... USING INDEX`, no sort                                 |
    | The planner decides: SQL Server kept the scan and the sort at 4 000 rows, and for an        |
    | equality alone that matches a tenth of the table (2 000 key lookups cost more than the      |
    | scan; the rare value of the test takes the seek). Oracle took the index for the tenth only  |
    | with a histogram on the index columns; with plain statistics it scanned (1256 buffers), and |
    | `EXPLAIN PLAN` with a bound value reckons with the average value. The gated test            |
    | `record-t70` asserts the index in the plan of each server (SQLite always).                  |
  - Indexes that exist: nothing drops or recreates an index, as before (`ensureIndex` makes
    what is missing; the repo has no drop). `StoreCollection.inspect(indexes)` now also names
    the indexes that exist with another definition (`StoreSchemaState.changed`; the SQL stores
    read it of the catalog: `NULLS FIRST` in PostgreSQL's definition, the number of key columns
    elsewhere, the `CASE json_type(` in SQLite's), and `RecordCollection.start` logs them once
    as the developer warning `leyyo.record.changed.index` and goes on. The recreate is the
    migrate path's: drop the index in a migration, then `leyyo run core.schema`. An old index
    stays correct; an old unique index still guards (`record-t71`, `record-t72`).

- Keyset pages, index drift, the order of groups (decided 2026-12-23, record-60; decided by
  proposal, by the session that works the todo, not by the user yet).
  - `after` on `StoreQuery` and `RecordQuery` is `StoreAfter`, `{ values, key }`: the order
    values of the last record read, in the order of `orderBy`, and its key.
    `storeMatcher.position(record, orderBy)` makes it. A missing field is `undefined` (so the
    place tells missing from `null`, which are two places of the order); the price is that
    `JSON.stringify` of a place loses it, which the README says. `storeCheck.query` refuses
    `after` without an `orderBy`, with an `offset`, with another number of values, with an empty
    key or a value that is no JSON value (`leyyo.record.store.invalid-after`).
  - SQL (`SqlBuilder.after`): the comparison of rows written out as OR branches, over the keys of
    `SqlBuilder.keys(path)`, the one writer the `ORDER BY` and the index use; no dialect writes
    it again. A row value (`(a, b) > (?, ?)`) was not used: the terms have several keys each,
    mixed directions and NULL for a missing field, which a row comparison does not order. The
    keys of a value of the place are computed by the database, by the same expressions, of the
    value bound as JSON (`{"v": value}`, `SqlBuilder.valueKeys` over `keysAt(root, path)`), so
    no dialect has a second, hand-written encoding of a value that could drift from its keys. A
    dialect whose placeholders may be named again (`SqlDialect.hasNamedPlaceholders`:
    PostgreSQL, SQLite, SQL Server) binds a value once; MySQL and Oracle bind it once per place
    in the text. A missing value is no parameter: its first key is `IS NULL`. Before the
    branches stands one bound on the first key of the first term, alone (`k >= ?`, or `<=` where
    the key itself runs backward: Oracle's rank), which is what a planner seeks by; a descending
    first term after a present value had none then, because the missing values (NULL keys) come
    last there and no single range holds both (since the same day it is read in two statements,
    "The follow-ups of the paging work" below).
  - Plans, measured 2026-12-23 on index `(state, n)`, `state = ?` ordered by `n`, a page of 20
    after a place: PostgreSQL 16 (20 000 rows) `Index Scan using`, index condition
    `state = ? AND n >= ?`, the 20 ties before the place filtered, 43 shared buffers, 0.06 ms;
    descending: `Incremental Sort` over `Index Scan Backward` with `state = ?` alone, 920 rows
    filtered. MySQL 8.4 (20 000 rows) `Index range scan` on the index (`type: range`), no
    filesort; descending: index lookup by the state and a filesort (as every descending page
    there). SQLite: the index, no temporary B-tree. SQL Server and Oracle were not run; their
    statements are checked on the fake database only (`record-t76`), and `record-t77` asserts
    the plan on each server when it runs.
  - The document layer had no `after` then, and the base answered for the stores on it by an
    ordered read past the place (`canSeekNatively`, `_readAfter`, `orderValue`, `compareKeys`).
    Since `@leyyo/document` 2.0.47 (the floor of the workspaces, the same day) `DocumentQuery`
    has `after`, in the shape of `StoreAfter`, and `DocumentStoreCollection.readQuery` hands the
    query over whole: the key of a record is the key of its document in every store on the layer
    (`DocumentStoreCollection` passes keys through; no adapter of this repo changes one). That
    base path had no store left (the memory store and the SQL stores read the page themselves)
    and was removed with its four members, not deprecated: `StoreCollection.readQuery` now gets
    every `after`, and a store of its own answers it. Decided by proposal, by the session that
    works the todo, not by the user yet. The order: the layer ends an order with the key in
    the direction of the last order term in every store (`@leyyo/document` 2.0.48, the floor
    since 2026-12-24; before, ascending everywhere but on Firestore's native path), as this
    layer promises. Run with it: `record-t73`,
    `record-t74`, `record-t75` on MongoDB, Couchbase, CouchDB, the Firestore emulator and
    DynamoDB Local; `record-t64` where the store runs it. Cosmos DB was not run (no
    emulator started).
  - Index drift: `SqlDialect.isCurrentIndex(index, detail)` now compares the field list with
    what `schemaQuery` reads of the catalog. PostgreSQL: the paths in `pg_get_indexdef`
    (`#> '{a,b}'`) in order, `, key)` at the end of an index that is not unique,
    `CREATE UNIQUE`, the set of paths behind `WHERE`. MySQL: the detail became
    `parts|non-unique|guarded|paths` of `information_schema.STATISTICS` (the path of a part is
    the last `'$.` of its expression; a `GROUP_CONCAT` cut at `group_concat_max_len` is compared
    by what came). SQLite: the statement of `sqlite_master` from its columns on equals what
    `createIndex` writes now. SQL Server: the detail became `columns|definitions` (the
    definitions of the computed columns, `sys.computed_columns`, by `key_ordinal`); the last
    `'$...'` of each is its path, and where none is read only the number of columns counts.
    Oracle: `columns|uniqueness`; the expressions are a `LONG` of `all_ind_expressions`, which
    the one statement cannot aggregate, so a list of as many other fields is not told there.
    Seen first on PostgreSQL with file-mono's `expiry` (three fields made, two declared).
    PostgreSQL, MySQL and SQLite are run (`record-t71`, on the database); SQL Server's and
    Oracle's catalog forms are written from their documentation and tested on samples
    (`record-t78`) only.
  - Groups: `storeMatcher.hasGroupOrder(query)` is true with an `orderBy`, a `limit` or an
    `offset`; then `storeMatcher.group` (memory) and `readGroups` (SQL) end the order with the
    `groupBy` keys it does not name, ascending. Before, the SQL stores did so for a window only
    and the memory store never; `@leyyo/document` has the rule since document-t319
    (`hasGroupOrder` there), which the document-backed stores get from the layer: the lock file
    moved to `@leyyo/document` 2.0.46 and its drivers for it, and the ranges of the workspaces
    (`^2.0.34`, `^2.0.24`) still admit a version without the rule.

- The follow-ups of the paging work (decided by proposal (2026-12-23), record-60; by the session
  that works the todo, not by the user yet).
  - The key runs with the order. An ordered find of the SQL stores and of the memory store ends
    with the key in the direction of its last order term (`storeMatcher.keyDirection`, the one
    place that says it; `SqlStoreCollection._readStatement`, `SqlBuilder.after`, MySQL's
    `deferred` and the memory store's sort read it). Why a descending page sorted: the declared
    index is `(paths ASC, key ASC)` and the order was `paths DESC, key ASC`, mixed directions,
    which an index gives neither forward nor backward; only PostgreSQL could sort the ties alone.
    Weighed: (a) a second, descending index per path set (twice the writes and the space, and a
    declaration nobody asked for); (b) the key in the direction of the last term, so the same
    index read backward is the order; (c) leave it. Taken: (b). It changes which of two records
    with equal order values comes first in a descending order: the greater key now, the smaller
    before. Nothing else moves: an ascending order is as it was, and a descending order of one
    direction is now the ascending one reversed, record for record (`record-t90`, `record-t91`).
    Of several terms the last one decides (Firestore's rule, so the two agree); terms in mixed
    directions are in no index either way and sort as before.
    - Plans (2026-12-23, index `(state, n)`, `state = ?` ordered by `n DESC`, 4 000 rows, 380
      matching, `LIMIT 20 OFFSET 40`; before → after): PostgreSQL 16 `Incremental Sort`
      (presorted key `n`) over `Index Scan Backward` → `Index Scan Backward`, no sort;
      MySQL 8.4 `Sort ... DESC, d.key` over `Index lookup` of the 380 estimated rows →
      `Index lookup ... (reverse)`, no sort; SQLite `SEARCH ... USING INDEX` and `USE TEMP
B-TREE FOR LAST TERM OF ORDER BY` → the search alone. A find without a window: MySQL and
      SQLite the same gain; PostgreSQL sorts the 380 rows of a bitmap scan by choice, as it
      does ascending. SQL Server and Oracle get the same statement from the same code
      (`d.[key] DESC`; Oracle's index `(rank DESC, number, text, key)` read backward is `rank
ASC, number DESC, text DESC, key DESC`, the order written). SQL Server
      2025 was run on 2026-12-24 (20 000 rows, 1 900 matching): `Index Seek` with
      `ScanDirection="BACKWARD"` and a key lookup, no `Sort`, for the page (60 index rows read), the
      find without a window and the page by `after` (whose place is a bound of the seek,
      `ScanType="LE"`). Oracle was not run. `record-t87` asserts the plan on each server.
    - The stores on `@leyyo/document` (2026-12-24): the document layer took the same rule in
      its 2.0.48 (leyyo/document-mono, design section 13), so every store orders ties one way.
      The floors rose with it, because the shared suite and the README rely on it now:
      `@leyyo/document` ^2.0.48 (the order of a scan: CouchDB, DynamoDB), and
      `@leyyo/document-mongodb` ^2.0.33, `-couchbase` ^2.0.31 and `-cosmos` ^2.0.27, which write
      the order themselves. `-firestore` had the rule before, `-couchdb` and `-dynamodb` take it
      from the layer: their floors stay. `record-t61` asserts the one order, in both directions.
      Decided by proposal (2026-12-24).
  - A descending page by `after` has its bound. The rows after a value of a descending first
    term are two ranges of the index (at or below the value; then the rows without the field,
    whose keys are NULL and come last), so they are read in two statements
    (`SqlBuilder.isSplit`, `SqlAfterPart`): `valued`, with the bound `k <= ?` before the
    branches and no branch for the missing ones; and `missing` (`k IS NULL`, the conditions and
    the order of the query, what is left of the limit), sent only when the first came short of
    the limit or there is none. Weighed: a row-value comparison (`(n, key) < (?, ?)`: PostgreSQL
    reads it as a bound, but the terms have several keys on the other dialects and NULL keys
    fall out of it); one statement of a `UNION ALL` of the two ranges (a merge of two index
    scans on PostgreSQL, a temporary table and a filesort on MySQL, which is the sort that
    fails on big rows); two statements (taken: every dialect, one builder). The price: one more
    small statement on the last page of a descending read (always when the query has no limit),
    and the two are not one snapshot, as two pages are not.
    - Plans (2026-12-23, the page of 20 after the 40th record): PostgreSQL 16 before
      `Incremental Sort` over `Index Scan Backward`, index condition `state = ?` alone, every
      row before the place read and filtered → `Index Scan Backward`, index condition
      `state = ? AND n <= ?`, the ties before the place filtered, no sort. MySQL 8.4: index
      lookup by the state and a filesort → `Index range scan ... (reverse)` on the index, no sort. SQLite:
      `SEARCH ... USING INDEX (<expr>=? AND <expr>=? AND <expr><?)`, no temporary B-tree.
      `record-t87` (plan), `record-t88` (the statements, every dialect on the fake database),
      `record-t90` (26 records across page borders of 1 to 30: equal order values, the border
      of the valued and the missing records, two terms in every pair of directions).
  - A store that ignores `after` is refused. `StoreCollection.find` looks at a page asked
    `after` a place when it comes back: a record with the key of the place and its order values
    is the place itself, which a page of the records strictly after it never holds, so the find
    throws `DeveloperError` `leyyo.record.store.ignored-after` with the store, its driver and
    the collection. Asked for: the first record of the page compared with the place by the
    order (`storeMatcher`). Not done so, because the matcher's collation is not every store's
    (MongoDB keeps a missing field and `null` at one place, MySQL and SQL Server sort a string
    by its first 250 characters, values of several types sort the database's way, and the key
    runs one way or the other), and a store that is right must never be refused; the key and
    the values of the one record are exact everywhere. What it catches: a loop whose pages do
    not change always (the page of a deaf store holds the place whatever its limit, as long as
    the record is there). What it does not: a deaf store in a loop that removes the record of
    the place each round (it ends, reading the others again), and a `select` that leaves the
    order paths out (nothing to compare). A record written again behind its old place belongs
    to the page and is not refused (`record-t85`); the suite case is `record-t86`.
  - MySQL remembers the read whose sort failed. Measured on ly-mysql (MySQL 8.4.13, 40 records
    of a mebibyte, an order no index has, pages by `after`): every page paid the failed try,
    5 to 7 ms each (41 pages of one record: 40 failed statements, 255 to 274 ms of 850 to
    1040 ms; 5 pages of ten: 4 failed, 21 to 26 ms of 290 to 380 ms). With the index declared
    the pages by `after` did not fail (an index range scan), only a first page did at times.
    So `DeferredReads` (one per SQL store, `SqlRecordStore.deferring`; the collections of a
    store are made per call and hold nothing) keeps the shapes that failed: the table, the
    conditions and the order, without the place and the window, so every page of a loop is one
    shape. A shape in it is sent in two steps at once (after: 1 failed statement per loop, 2 to
    20 ms). Bounded three ways: 64 shapes per store, the oldest forgotten first; after 64 reads
    of a shape the plain statement is tried once more, and answered, the shape is dropped (the
    two steps read every matching row, so they must not outlive the reason: a table that got
    its statistics reads the index a page at a time again); `ensureIndex` on the table forgets
    its shapes. Per shape and not per collection, because one collection has reads an index
    answers and reads none does, and the first must keep their plan. `record-t89` (the fake
    database), `record-t92` (the servers).
  - Left: strings sorted by their first 250 characters (MySQL, SQL Server) or 1000 bytes
    (Oracle); Oracle's histograms and its drift check without paths; Firestore's window without
    an order; Cosmos DB not run; Oracle not run for the descending plans. (SQL Server passed
    `record-t87`, `record-t90` and `record-t92` on 2026-12-24.)

- Ordered reads of records with big values (decided 2026-12-23; decided by proposal, by the
  session that works the todo, not by the user yet). Found by file-mono on MySQL 8.4: the links
  of an upload of 40 chunk records of a mebibyte, `uploadId = ?` ordered by `startBytes` with the
  index `(uploadId, startBytes)` declared, ended with `ER_OUT_OF_SORTMEMORY` (1038).
  - The cause, by plan on ly-mysql (MySQL 8.4.13, `sort_buffer_size` 262144, the store's own
    statement; `R`, `N`, `T` stand for the rank, number and text key of a path):
    - The index does give the order, the key term and the `utf8mb4` literals included: with
      other uploads in the table, `Index lookup on d using upload (R(uploadId)=4,
N(uploadId)=0E0, T(uploadId)='u1')` under the filter of the exact condition, no `Sort`,
      40 records of a mebibyte in 200 ms; a page by `after` is `Index range scan on d using
upload over (...)`, no `Sort`.
    - The planner decides, though. With one upload in a new table (no `ANALYZE`; every record
      matches) it was `Sort: R(startBytes), N(startBytes), T(startBytes), d.key` over `Table
scan on d`, with the index declared and current, for the whole read, a `LIMIT` and a page
      by `after` alike. That is file-mono's case. A descending order sorts always (`Sort ... DESC
..., d.key` over the index lookup), an order without an index too.
    - A sort there fails on such rows. MySQL's release notes of 8.0.20: before, a `JSON` column
      in the payload made a sort hold row ids; since then it is packed into the sort buffer with
      the row, and "it is now possible for Out of memory errors to occur when trying to sort
      rows containing very large (multi-megabyte) JSON" values, "compensated for ... by
      increasing the value of the sort_buffer_size". What the sort holds is every column the
      query block reads of the table, not the ones it answers: `SELECT d.key ... ORDER BY` of
      the same conditions failed the same way, as did a `select` of two small fields, and a
      derived table that orders and limits the keys inside (the first shape tried here: "select
      the keys ordered and windowed, join back") failed in its own sort, because its conditions
      and order keys read `value`.
  - Weighed: (a) nothing can make the planner take the index (the store does not know the
    indexes when it writes a find, and a hint would be wrong where the index is missing);
    (b) always two steps: the keys of every match in a derived table without an order, sorted
    outside, joined back. It never fails, and never streams a page off the index: a page of 20 of
    100 000 matches would read them all, which gives up record-60's plans on MySQL
    (`record-t70`, `record-t77`); (c) the plain statement first, and the two steps when it fails
    with 1038. Taken: (c). The error means exactly "a row did not fit the sort", it comes in a
    few milliseconds (1 to 6 ms here), and every read that works today keeps its plan.
  - The statement of the second try (`SqlDialect.deferred`, MySQL only; `isSortOverflow` tells
    the error by its number in the cause chain): `SELECT columns FROM (SELECT d.key AS k, keys AS
o0.. FROM t d WHERE conditions LIMIT 18446744073709551615) s STRAIGHT_JOIN t d ON d.key = s.k
ORDER BY s.o0.., s.k ASC LIMIT .. OFFSET ..`. The inner `LIMIT` keeps MySQL from merging the
    derived table (merged, the sort is on the table again and failed); `STRAIGHT_JOIN` keeps `s`
    first. Its plan: `Limit` over `Nested loop inner join` of `Sort` over `Table scan on s`
    (`Materialize` of the index lookup or the table scan) and `Single-row index lookup on d
using PRIMARY`. The conditions, the keyset condition and the parameters are those of the
    plain statement, from the same builder (`_readStatement`).
  - Measured on ly-mysql, 40 records of a mebibyte of one group (average of four reads): the
    whole read off the index 202 ms plain; the same records descending, which failed before,
    208 ms (the failed try and the two steps); a page of 10 off the index 52 ms, descending
    57 ms, without an index 56 to 63 ms; a `select` of small fields 3 ms off the index, 6 to
    10 ms in two steps. The transfer of the values is the cost; the second read of the rows is
    not seen in it.
  - A claim (`claimable`: `ORDER BY due, key LIMIT n FOR UPDATE SKIP LOCKED`) sorts the same
    way. The two steps would have to lock every due row in the derived table, so a claim that
    fails with 1038 is rolled back and done by the CAS loop of `StoreCollection`, whose read is
    the find above (`record-t82`).
  - The other SQL stores, the same 40 records, the plain statement (`record-t79` to
    `record-t82` on each; no dialect but MySQL has `deferred`): PostgreSQL 16 sorts tuples that
    hold a TOAST pointer of the value and never failed (the three reads of `record-t80`,
    ascending and descending, whole, windows and pages: 1.6 s); SQLite never failed (1.0 s);
    SQL Server 2025 (emulated amd64) never failed (2.1 s) and Oracle 23 Free never failed (1.3 s); one run each, and only the outcome and the time were taken there, not the plan or what the sort holds. MySQL with the two steps: 1.1 s.
  - Tests: `record-t79` (declared index), `record-t80` (no index), `record-t81` (a `select` of
    small fields), `record-t82` (a claim), on the database of every SQL store, in the suite of
    the plan tests (`test/sql-plan.ts`), with no statistics gathered; `record-t83` on the fake
    database (`test/sql-setup.ts`): the second statement, when it is sent and when not. On the
    code before, the five failed on MySQL 8.4.
  - Left: file-mono reads an upload of fewer than 1000 chunk records without an order and sorts
    the links in the process, for this defect; it may read every upload in ordered pages now.
    `ANALYZE TABLE` would spare MySQL the failed try on a new table; the store runs none.

- Concurrent `ensureIndex` calls, `StoreCapabilities.hasConcurrentIndexes` (common-2070, decided by
  proposal (2026-12-24)). On DynamoDB each new index settles 65 s before its fill; the driver lets
  the waits of indexes asked at once overlap, so whoever makes a schema has to know that it may
  ask at once. Optional, and missing means `false`: a store outside this repository
  (`@leyyo/entity-clickhouse`) stays right without saying anything, and the caller goes one by one.
  Only `DynamoRecordStore` sets it: no other store has a wait to overlap, and none was measured.
  Tests: `record-t98`, `record-t99`. `RecordCollection` still makes its indexes one by one.

- The store's abort, `StoreAbortedError` (decided 2026-12-24, common-2070; decided by proposal, by
  the session that works the todo, not by the user yet). The database stopped the call for
  another write or transaction, nothing of the call was written, the same call may be tried
  again. Until now such an error came out as its driver made it (`SqlDeadlockError`,
  `DocumentConflictError`), and `@leyyo/entity`, which has no database dependency, told it by the
  name of its class.
  - A `ConflictError` (409) like `StoreChangedError` and `StoreExistsError`, named like them
    (`Store` + what happened); the driver's error is the cause (`StoreAbortedError.from`).
  - Mapped where the stores map errors, and nowhere else: `SqlRecordStore.mapError`
    (`SqlDeadlockError`; so for `@leyyo/record-postgres`, `-mysql`, `-mssql`, `-oracle`,
    `-sqlite`, none of which maps on its own) and `DocumentErrors.map` (`DocumentConflictError`;
    so for `@leyyo/record-mongodb`, `-couchbase`, `-firestore`, `-dynamodb`, `-cosmos`,
    `-couchdb`). The params stay as each place gives them: `connection`, `driver` and the call's
    (`collection`, `key`, `op`) on SQL; the call's and then the document error's on a document
    store, whose own win.
  - "Nothing was written" holds because a SQL statement runs alone or in a transaction the store
    rolls back (`SqlRecordStore.inTransaction`), also for MySQL's lock wait timeout (1205), which by itself
    rolls back only the statement; a document store answers `DocumentConflictError` for one
    document or for a transaction it cancelled. One case writes something: DynamoDB's index fill
    (`ensureIndex`) stopped by an item that keeps changing leaves the copies it made; the step is
    idempotent and runs again from the start.
  - MongoDB is not the same thing today. What it reports as "the record changed in the
    transaction" is a CAS the driver checks itself (`DocumentChangedError`, `StoreChangedError`):
    the record moved, the same call fails again, the caller reads first. The server's own write
    conflict (code 112, `TransientTransactionError`) never comes out: the driver's
    `withTransaction` runs the work again by itself; one that outlived it would be an unmapped
    `MongoServerError` (`StoreFailedError`). Mapping that one to `DocumentConflictError` belongs
    to `@leyyo/document-mongodb` (leyyo/document-mono), and it would then be a
    `StoreAbortedError` here with no change. Couchbase is the same (its transactions library
    runs again; a CAS is `StoreChangedError`).
  - `RecordCollection` tries again on `StoreAbortedError` only (`_isRace`); before, on every
    conflict that was not one of the store's own.
  - Tests: record-t93 (a driver's fake through `abort` of the suite's target: SQLite and the
    memory document store), record-t94 (a real deadlock through `isLocking`: PostgreSQL 16 after
    its deadlock timeout, MySQL 8.4 at once), entity-t744.
  - Left: `isLocking` is set for PostgreSQL and MySQL only; SQL Server and Oracle lock a read in
    a transaction too and were not run. Firestore, DynamoDB, Cosmos DB and CouchDB have no fake
    and no provoked abort; their mapping is the shared one of the memory document store.

- Creations at once (scheduler-375, decided by proposal (2026-12-24)). Two schedulers that opened
  together on SQL Server were rejected now and then. "Create unless it exists" is a check and a
  creation, and on two databases they are not one step:
  | Store      | The statement                                | What the later of two sessions got                                                                                                     |
  | ---------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
  | SQL Server | `IF ... IS NULL CREATE`                      | 2714 (table), 2759 after 2714 (schema), 2705 (computed column), 1913 (index), rarely 1205 (deadlock)                                   |
  | PostgreSQL | `CREATE ... IF NOT EXISTS`                   | 23505 on an index of `pg_catalog` (schema, row type of a table, index), which came out as `StoreExistsError`; 42710, 42P07             |
  | MySQL      | `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX` | nothing: a metadata lock makes them wait, and `ER_DUP_KEYNAME` was read as "made" already                                              |
  | SQLite     | `CREATE ... IF NOT EXISTS`                   | nothing with a busy timeout (4 processes on one file); without one every statement may fail with "database is locked", creation or not |
  | Oracle     | PL/SQL that ignores ORA-00955 and ORA-01408  | not run; the creation itself is the check                                                                                              |
  - Measured (rounds in which a store was rejected; every store on a connection of its own):
    SQL Server 2025, 2 stores, 100 rounds: tables 79, indexes 100, all of it 100; PostgreSQL 16,
    2 stores, 200 rounds: tables 2 to 8, indexes 195 to 198, all of it 200. After: 0 of 200 with
    2 stores and 0 of 100 with 6 on SQL Server, 0 of 400 and 0 of 200 on PostgreSQL. MySQL and
    SQLite: 0 of 200 before.
  - Why it showed on SQL Server alone: `RecordCollection.ensure` runs again as a whole, 3 times in
    all. A PostgreSQL index is one statement, a SQL Server index of two fields is seven, and two
    stores in step can lose one each time: 22 of 100 starts of 2 stores were still rejected, 33
    of 50 with 6.
  - The fix is per statement: `SqlStoreCollection._create` runs the same statement again when the
    dialect says that the error is a lost race (`SqlDialect.isCreateRace`) or the database
    stopped it as a deadlock, 5 times in all. Its own check then sees the winner's object.
    Weighed: (a) read the error as "made" and go on, which takes a view or a constraint of that
    name for the table; (b) `sp_getapplock`, which needs a transaction around the index build,
    guards only against stores that take the same lock (not a migration, not an older version)
    and helps no other database; (c) the statement again: taken. A name that something else holds
    still fails with its error (`record-t97`), and so does a unique index over records that break
    it (a 23505 outside `pg_catalog` is no race). Definitions are compared where they were:
    `inspect` after the creation names an index of another definition (`changed`).
  - Tests: `record-t95` (every dialect, the fake database), `record-t96` (`test/sql-race.ts`, 4
    stores on PostgreSQL, MySQL and SQL Server; it fails on the first two of the table above
    without the second run), `record-t97` (SQL Server).

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`. Every test name starts with its
  id, `[record-t12] ...`, taken with `leyyo id record N --kind t` (the org's `docs/ids.json`); a
  `describe` title carries none. Tests assert with `node:assert` and `testMatch` of
  `@leyyo/core/testing`.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).
- The record stores pass the shared tests of `@leyyo/record-testing` (`recordStoreSuite`, `recordCollectionSuite`): the
  memory store always, each adapter on a real server when its keys are set, in a place of its own
  that is removed at the end. The keys are those of the root drivers' configs (the leyyo `dsr.7.1`
  rule); a SQL server is `SQL_{DRIVER}_HOST` with `_PORT`, `_DATABASE`, `_USER` and `_PASSWORD`.
  The server tests of `workspaces/base` (`test/servers.test.ts`) run the record collections on every
  server whose keys are set (CouchDB's run in `workspaces/couchdb`, which keeps the driver out of
  the base's dev dependencies). SQLite needs no server: the tests of `workspaces/sqlite` run the
  shared suites every time, each on a database in memory of its own (`isSerialized` of the suite's
  target skips the one test of writes others make during a transaction, which one connection cannot
  have):

  | Keys                                                                | Store                  | Place of a run                                        |
  | ------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------- |
  | `DOCUMENT_COUCHBASE_URL`, `_USERNAME`, `_PASSWORD`                  | Couchbase              | a scope in `DOCUMENT_COUCHBASE_BUCKET` (`leyyo_test`) |
  | `DOCUMENT_MONGODB_URL` (a replica set), `DOCUMENT_MONGODB_DATABASE` | MongoDB                | a database `leyyo_test_…`                             |
  | `SQL_POSTGRES_HOST`, ...                                            | PostgreSQL             | a schema                                              |
  | `SQL_MYSQL_HOST`, ... (a user that may create databases)            | MySQL                  | a database                                            |
  | `SQL_MSSQL_HOST`, ...                                               | SQL Server 2025        | a schema                                              |
  | `SQL_ORACLE_HOST`, ... (a user that may create users, e.g. SYSTEM)  | Oracle 21c and later   | a schema (a user without a password)                  |
  | `FIRESTORE_EMULATOR_HOST`                                           | the Firestore emulator | a project id                                          |
  | `DOCUMENT_DYNAMODB_ENDPOINT`                                        | DynamoDB Local         | a table prefix                                        |
  | `DOCUMENT_COSMOS_ENDPOINT`, `_KEY`, `_DATABASE`                     | Cosmos DB              | a container in `leyyo_test`                           |
  | `DOCUMENT_COUCHDB_URL`, `_USERNAME`, `_PASSWORD`                    | CouchDB                | a database `leyyo_test_…`                             |

  The local servers are the containers of the leyyo catalog (`test-containers/README.md` of
  leyyo/docker-compose; start one with
  `docker compose -f ~/projects/leyyo/docker-compose/test-containers/compose.yaml --profile <name> up -d`),
  whose Env blocks give the variables: `ly-couchbase`, `ly-mongo`, `ly-postgres`, `ly-mysql` (as
  root: it creates databases), `ly-mssql` (SQL Server 2025, limited to 2 GB of memory, or Docker
  kills it), `ly-oracle` (as SYSTEM: it creates a user per run), `ly-firestore-emulator`,
  `ly-dynamodb`, `ly-cosmos` (it does not check the key) and `ly-couchdb`. SQL Server runs emulated on Apple
  silicon, so the server tests of `workspaces/base` need `--no-file-parallelism` on it.

- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.

- The local Couchbase is shared with other projects: only `leyyo_test`, never `infra` or
  `infra_test`. In `workspaces/base` the drivers are dev dependencies of the tests only; its
  `src` never imports them.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of
each package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves
the version of a package that did not change.
