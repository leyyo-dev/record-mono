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
░█████████████ ░██    ░██ ░███████  ░████████░██
░██   ░██   ░██░██    ░██░██       ░██    ░██░██
░██   ░██   ░██░██    ░██ ░███████ ░██    ░██░██
░██   ░██   ░██░██   ░███       ░██░██   ░███░██
░██   ░██   ░██ ░█████░██ ░███████  ░█████░██░██
                      ░██                 ░██
                ░███████                  ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 mysql
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/record-mysql

The record store of `@leyyo/record` on MySQL (8.0.17 and later), over a database of
`@leyyo/sql-mysql`: one table per collection, `(key VARCHAR(250) PRIMARY KEY, value JSON, cas)`.

```bash
npm install @leyyo/core @leyyo/sql @leyyo/sql-mysql @leyyo/record @leyyo/record-sql @leyyo/record-mysql
```

```ts
SqlMysql.create('main').configure({ host, database, user, password }).attach();
MysqlRecordStore.create().database('main').attach(); // the record store `main`
```

- Conditions use `JSON_EXTRACT` paths, `JSON_TYPE` guards, `JSON_TABLE` for `any`, `JSON_CONTAINS` /
  `JSON_OVERLAPS` for arrays and `utf8mb4_bin` for strings.
- MySQL has no partial indexes: a unique index is a functional index whose fields are NULL outside
  its conditions, and a field is indexed by three key parts: the rank of its JSON type, its number
  (`DOUBLE`) and the first 250 characters of its string. The finds write the same expressions,
  so an index without conditions answers `eq`, `in`, the ranges and the order of its fields; a
  string is sorted by its first 250 characters.
- Records with big values: MySQL packs the `JSON` value into the rows of a sort (since 8.0.20),
  and a sort of records of about a mebibyte fails with `ER_OUT_OF_SORTMEMORY` (1038). An
  ordered find that fails so is sent again as one statement of two steps (the keys of the
  matching records sorted in a derived table, the records joined to it), and a claim that fails
  so is done by compare-and-set; the find never fails for the size of a record (the README of
  the repository, "Indexes"; record-t79 to record-t83). The store remembers the shape of a read
  that failed so and sends its next pages in two steps at once, so a loop pays the failed try
  once; the plain statement is tried again after 64 reads, and `ensureIndex` forgets the shapes
  of its table (record-t89, record-t92).
- A descending order ends with the key descending, so the index of the condition and the order
  is read backward (`Index lookup ... (reverse)`, no filesort), a page by `after` as an index
  range scan from its place on (record-t87).
- `.schema(...)` names another database of the server for the tables.
- Its tests run the shared tests of `@leyyo/record-testing` when `SQL_MYSQL_HOST` is set, with
  the other `SQL_MYSQL_*` keys of `@leyyo/sql-mysql`'s config (a user that may create databases).

A match of a regular expression that passes the limits of MySQL (`regexp_time_limit`,
`regexp_stack_limit`; a very long text) is `StoreRegexLimitError`, a client error the repository
answers as `InvalidFilterError`, not a 500.
