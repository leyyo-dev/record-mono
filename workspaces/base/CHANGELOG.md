# Changelog

## 0.1.30 (2026-12-28)

StoreDurability is a defined literal with texts; leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.29 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.28 (2026-12-26)

record: a counter in many transactions at once needs no larger pool with the new @leyyo/sql; its tests and docs say so

## 0.1.27 (2026-12-25)

record: transactions, locks, counters and queued writes hold in every driver

## 0.1.25 (2026-12-24)

ensureCollection takes the indexes made next, for a store that makes them with the collection (record-t103)

## 0.1.24 (2026-12-24)

indexes: StoreIndex.isDescending, passed on to the document stores

## 0.1.23 (2026-12-24)

the indexes of a record collection are made at once where the store takes that (StoreCollection.ensureIndexes)

## 0.1.22 (2026-12-24)

a store can say that its indexes may be made at once (hasConcurrentIndexes, DynamoDB); the SQL drivers ask for the record-sql they use (common-2070)

## 0.1.21 (2026-12-24)

a table or index another store makes at the same moment is tried again per statement (scheduler-375); the key runs with the last order term in every store (record-60)

## 0.1.20 (2026-12-24)

a store's own abort is StoreAbortedError, mapped in the SQL and document bases (common-2070)

## 0.1.19 (2026-12-24)

a descending page reads the index backward and has its keyset bound; a store that ignores after is refused; MySQL remembers a read whose sort failed (record-60)

## 0.1.18 (2026-12-23)

MySQL: an ordered find of big records is resent in two steps on a sort overflow; document stores seek by after natively (record-60)

## 0.1.17 (2026-12-23)

keyset pages (after), index drift by field list, group order on every ordered or windowed group read (record-60)

## 0.1.16 (2026-12-23)

group pages end their order with the group keys; Firestore writes its implicit order out; the record key ends every ordered find (record-60)

## 0.1.15 (2026-12-23)

SQL record stores: one writer for a path's keys, so a declared index serves the condition and the order; a changed index definition is reported (record-60)

## 0.1.14 (2026-12-23)

an ordered find with a window ends its order with the record key, so pages never skip or repeat a record (record-60)

## 0.1.13 (2026-12-23)

the host uses the core's attach watch; a leftover source attached at the end of the start is awaited and fails the start (record-39)

## 0.1.12 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 0.1.11 (2026-12-23)

record: a store or database attached after the host's bootstrap is opened, checked and closed by the host (record-39)

## 0.1.10 (2026-12-17)

CouchDB record store: @leyyo/record-couchdb over @leyyo/document-couchdb, without transactions (record-15)

## 0.1.9 (2026-12-16)

Postgres: the commit error carries connection and driver (dsr.10.4)

## 0.1.8 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4)

## 0.1.7 (2026-12-16)

MySQL's regexp limits are StoreRegexLimitError (entity-730); modify waits with jitter between tries

## 0.1.6 (2026-12-15)

MemoryRecordStore is open without connect() (entity-759)

## 0.1.5 (2026-12-11)

record: the missing-collection fix names SCHEMA_ON_START, not an option every store lacks

## 0.1.4 (2026-12-10)

Record: store durability, insertMany on collections and transaction views

## 0.1.3 (2026-12-10)

Record: a partial CAS claim clears only its own leases; memory transactions keep concurrent writes

## 0.1.2 (2026-12-07)

Add the transaction view of RecordCollection (join, transaction) and the RECORD config prefix

## 0.1.1 (2026-12-07)

Add RecordStoreHost (store lifecycle and health checks) and export storeMatcher

## 0.1.0 (2026-12-07)

record-mono: the record stores, RecordCollection and their drivers, moved from entity-mono
