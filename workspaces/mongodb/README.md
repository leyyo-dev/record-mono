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

                                                              ░██░██
                                                              ░██░██
░█████████████  ░███████ ░████████  ░████████ ░███████  ░████████░████████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██   ░███░██    ░██░██   ░███░███   ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░█████░██ ░███████  ░█████░██░██░█████
                                          ░██
                                    ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 mongodb
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@leyyo/document-mongodb).

# @leyyo/record-mongodb

The record store of `@leyyo/record` on MongoDB: the repositories keep their records in a store of
`@leyyo/document-mongodb`.

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-mongodb @leyyo/record @leyyo/record-document @leyyo/record-mongodb
```

```ts
DocumentMongodb.create('main') /* .configure(...) */
  .attach();
MongoRecordStore.create().store('main').attach(); // the record store `main`
```

- `.store(...)` takes the document store by its name, a DI token or itself; `main` when left out.
- Collections (and their indexes) are created by a command, never on connect (entity-t753).
- Its tests run the shared tests of `@leyyo/record-testing` on a real server; see the workspace's
  `test/mongodb.test.ts` for the variables.
