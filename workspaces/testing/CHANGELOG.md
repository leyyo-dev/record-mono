# Changelog

## 0.1.17 (2026-12-28)

StoreDurability is a defined literal with texts; leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.16 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.15 (2026-12-25)

record: transactions, locks, counters and queued writes hold in every driver

## 0.1.14 (2026-12-24)

oracle: a regular expression decides on an empty text, and the empty expression matches every text (record-t102)

## 0.1.13 (2026-12-24)

a table or index another store makes at the same moment is tried again per statement (scheduler-375); the key runs with the last order term in every store (record-60)

## 0.1.12 (2026-12-24)

ranges raised

## 0.1.11 (2026-12-24)

a store's own abort is StoreAbortedError, mapped in the SQL and document bases (common-2070)

## 0.1.10 (2026-12-24)

a descending page reads the index backward and has its keyset bound; a store that ignores after is refused; MySQL remembers a read whose sort failed (record-60)

## 0.1.9 (2026-12-23)

ranges raised

## 0.1.8 (2026-12-23)

keyset pages (after), index drift by field list, group order on every ordered or windowed group read (record-60)

## 0.1.7 (2026-12-23)

group pages end their order with the group keys; Firestore writes its implicit order out; the record key ends every ordered find (record-60)

## 0.1.6 (2026-12-23)

an ordered find with a window ends its order with the record key, so pages never skip or repeat a record (record-60)

## 0.1.5 (2026-12-18)

record: SQLite store (entity-551), regex limits on SQL Server, Oracle and Cosmos; Oracle matches over 4000 characters (entity-730)

## 0.1.4 (2026-12-14)

Mark the Node.js-only packages: the node-only keyword and the runtime line of the README (key.1.8)

## 0.1.3 (2026-12-10)

Record: store durability, insertMany on collections and transaction views

## 0.1.2 (2026-12-10)

Record: a partial CAS claim clears only its own leases; memory transactions keep concurrent writes

## 0.1.1 (2026-12-07)

Add the transaction view of RecordCollection (join, transaction) and the RECORD config prefix

## 0.1.0 (2026-12-07)

record-mono: the record stores, RecordCollection and their drivers, moved from entity-mono
