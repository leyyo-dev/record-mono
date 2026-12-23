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

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/record-testing

The shared tests of the record stores, on Vitest: every package built on `@leyyo/record` runs
them from its own test file against its own connection, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/record-testing
```

```ts
import { recordStoreSuite, recordStoreUniqueSuite } from '@leyyo/record-testing';

recordStoreSuite(2, async (name) => ({ collection, dispose }));
recordStoreUniqueSuite(2, 5, create);
```

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/record/testing`.

## Exports

- `recordStoreSuite`: the behaviour every record driver must have, on a queryable collection; it closes the store at the end, after `dispose`. Its paging cases: pages by `offset` over equal order values (record-t61: the key ends the order, descending in the direction of the order or ascending, one of the two in every read), pages by `after` (record-t73, record-t74), and a page by `after` that never holds the record of its place (record-t86: a store whose `find` reads no `after` fails there with `leyyo.record.store.ignored-after`).
  An abort of the database (`StoreAbortedError`): a target with `abort(write)` runs the write while its driver is made to stop it (record-t93: the class, the driver's error as cause, the params, nothing written, the same write passes again); a target with `isLocking` (a read in a transaction locks its record) gets a real deadlock of two transactions that read two records in the opposite order (record-t94). Both are skipped without the field.
- `recordCollectionSuite`: the behaviour of `RecordCollection` on a store (writes by revision, `upsert` and `modify`, queries on indexes, TTL, claims, the clock); the store's own place, closed at the end.
- `recordStoreUniqueSuite`: unique indexes, after `recordStoreSuite` on a collection of its own: a store with `hasUniqueIndexes` enforces them, one without refuses them.

Types:

- `RecordCollectionSuiteFactory`, `RecordCollectionSuiteTarget`: the store of a `recordCollectionSuite` run and how to remove its place.
- `RecordStoreSuiteFactory`: opens the store and gives an empty collection whose name is unique per call.
- `RecordStoreSuiteTarget`: an empty, queryable collection, with how to remove it afterwards.
