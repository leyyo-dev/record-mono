# Changelog

## 0.1.11 (2026-12-28)

StoreDurability is a defined literal with texts; leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.10 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.9 (2026-12-25)

record: the drivers ask for the record-sql and record-document they are built on

## 0.1.8 (2026-12-25)

record: transactions, locks, counters and queued writes hold in every driver

## 0.1.7 (2026-12-24)

a store can say that its indexes may be made at once (hasConcurrentIndexes, DynamoDB); the SQL drivers ask for the record-sql they use (common-2070)

## 0.1.6 (2026-12-24)

a table or index another store makes at the same moment is tried again per statement (scheduler-375); the key runs with the last order term in every store (record-60)

## 0.1.5 (2026-12-24)

a store's own abort is StoreAbortedError, mapped in the SQL and document bases (common-2070)

## 0.1.4 (2026-12-24)

a descending page reads the index backward and has its keyset bound; a store that ignores after is refused; MySQL remembers a read whose sort failed (record-60)

## 0.1.3 (2026-12-23)

keyset pages (after), index drift by field list, group order on every ordered or windowed group read (record-60)

## 0.1.2 (2026-12-23)

SQL record stores: one writer for a path's keys, so a declared index serves the condition and the order; a changed index definition is reported (record-60)

## 0.1.1 (2026-12-23)

an ordered find with a window ends its order with the record key, so pages never skip or repeat a record (record-60)

## 0.1.0 (2026-12-18)

The record store on SQLite, over @leyyo/sql-sqlite (entity-551)
