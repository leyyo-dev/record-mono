# Changelog

## 0.1.19 (2026-12-28)

StoreDurability is a defined literal with texts; leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.18 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.17 (2026-12-26)

record: a counter in many transactions at once needs no larger pool with the new @leyyo/sql; its tests and docs say so

## 0.1.16 (2026-12-25)

record: the drivers ask for the record-sql and record-document they are built on

## 0.1.15 (2026-12-25)

record: transactions, locks, counters and queued writes hold in every driver

## 0.1.14 (2026-12-24)

mysql: measured the sort buffer and concurrent claimers on big records

## 0.1.13 (2026-12-24)

a store can say that its indexes may be made at once (hasConcurrentIndexes, DynamoDB); the SQL drivers ask for the record-sql they use (common-2070)

## 0.1.12 (2026-12-24)

a table or index another store makes at the same moment is tried again per statement (scheduler-375); the key runs with the last order term in every store (record-60)

## 0.1.11 (2026-12-24)

a store's own abort is StoreAbortedError, mapped in the SQL and document bases (common-2070)

## 0.1.10 (2026-12-24)

a descending page reads the index backward and has its keyset bound; a store that ignores after is refused; MySQL remembers a read whose sort failed (record-60)

## 0.1.9 (2026-12-23)

ranges raised

## 0.1.8 (2026-12-23)

MySQL: an ordered find of big records is resent in two steps on a sort overflow; document stores seek by after natively (record-60)

## 0.1.7 (2026-12-23)

keyset pages (after), index drift by field list, group order on every ordered or windowed group read (record-60)

## 0.1.6 (2026-12-23)

ranges raised

## 0.1.5 (2026-12-23)

SQL record stores: one writer for a path's keys, so a declared index serves the condition and the order; a changed index definition is reported (record-60)

## 0.1.4 (2026-12-23)

an ordered find with a window ends its order with the record key, so pages never skip or repeat a record (record-60)

## 0.1.3 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 0.1.2 (2026-12-16)

MySQL's regexp limits are StoreRegexLimitError (entity-730); modify waits with jitter between tries

## 0.1.1 (2026-12-14)

Name the external standards the code follows with @see tags (common-155)

## 0.1.0 (2026-12-07)

record-mono: the record stores, RecordCollection and their drivers, moved from entity-mono
