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

                                        ░██       ░██
                                        ░██       ░██
 ░███████  ░███████ ░██    ░██ ░███████ ░████████ ░████████  ░██████  ░███████  ░███████
░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██      ░██░██       ░██    ░██
░██       ░██    ░██░██    ░██░██       ░██    ░██░██    ░██ ░███████ ░███████ ░█████████
░██    ░██░██    ░██░██   ░███░██    ░██░██    ░██░███   ░██░██   ░██       ░██░██
 ░███████  ░███████  ░█████░██ ░███████ ░██    ░██░██░█████  ░█████░██░███████  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 couchbase
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@leyyo/document-couchbase).

# @leyyo/record-couchbase

The record store of `@leyyo/record` on Couchbase: the repositories keep their records in a store of
`@leyyo/document-couchbase`.

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-couchbase @leyyo/record @leyyo/record-document @leyyo/record-couchbase
```

```ts
DocumentCouchbase.create('main') /* .configure(...) */
  .attach();
CouchbaseRecordStore.create().store('main').attach(); // the record store `main`
```

- `.store(...)` takes the document store by its name, a DI token or itself; `main` when left out.
- Collections (and their indexes) are created by a command, never on connect (entity-t753).
- A regular expression runs over `REGEXP_CONTAINS` (RE2), in a time linear in the text: the worst
  expression a filter accepts runs over 200 000 characters, and over 5 000 000 in seconds, with no
  limit to reach (entity-730).
- Its tests run the shared tests of `@leyyo/record-testing` on a real server; see the workspace's
  `test/couchbase.test.ts` for the variables.
