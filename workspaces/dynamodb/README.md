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

       ░██                                                              ░██░██
       ░██                                                              ░██░██
 ░████████░██    ░██░████████  ░██████  ░█████████████  ░███████  ░████████░████████
░██    ░██░██    ░██░██    ░██      ░██ ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██    ░██░██    ░██░██    ░██ ░███████ ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░███░██   ░███░██    ░██░██   ░██ ░██   ░██   ░██░██    ░██░██   ░███░███   ░██
 ░█████░██ ░█████░██░██    ░██ ░█████░██░██   ░██   ░██ ░███████  ░█████░██░██░█████
                 ░██
           ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 dynamodb
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/record-dynamodb

The record store of `@leyyo/record` on DynamoDB: the repositories keep their records in a store of
`@leyyo/document-dynamodb`.

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-dynamodb @leyyo/record @leyyo/record-document @leyyo/record-dynamodb
```

```ts
DocumentDynamodb.create('main') /* .configure(...) */
  .attach();
DynamoRecordStore.create().store('main').attach(); // the record store `main`
```

- `.store(...)` takes the document store by its name, a DI token or itself; `main` when left out.
- Collections (and their indexes) are created by a command, never on connect (entity-t753).
- `capabilities.hasConcurrentIndexes` is `true` (record-t98): a new index settles for 65 s by default
  before it is filled, and indexes asked at once settle side by side, so
  `await Promise.all(indexes.map((i) => collection.ensureIndex(i)))` takes about as long as one
  (record-t99); `entitySchema` of `@leyyo/entity` does it.
- Its tests run the shared tests of `@leyyo/record-testing` on a real server; see the workspace's
  `test/dynamodb.test.ts` for the variables.
