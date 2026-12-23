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

       ░██                                                                   ░██
       ░██                                                                   ░██
 ░████████ ░███████  ░███████ ░██    ░██░█████████████  ░███████ ░████████░████████
░██    ░██░██    ░██░██    ░██░██    ░██░██   ░██   ░██░██    ░██░██    ░██  ░██
░██    ░██░██    ░██░██       ░██    ░██░██   ░██   ░██░█████████░██    ░██  ░██
░██   ░███░██    ░██░██    ░██░██   ░███░██   ░██   ░██░██       ░██    ░██  ░██
 ░█████░██ ░███████  ░███████  ░█████░██░██   ░██   ░██ ░███████ ░██    ░██   ░████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 document
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/record-document

The shared part of the record stores on document databases: `DocumentRecordStore` keeps the
records of `@leyyo/record`'s repositories in a document store of `@leyyo/document`. Applications use
the adapter of their database, not this package:

| Database  | Adapter                   | Document store              |
| --------- | ------------------------- | --------------------------- |
| Couchbase | `@leyyo/record-couchbase` | `@leyyo/document-couchbase` |
| MongoDB   | `@leyyo/record-mongodb`   | `@leyyo/document-mongodb`   |
| Firestore | `@leyyo/record-firestore` | `@leyyo/document-firestore` |
| DynamoDB  | `@leyyo/record-dynamodb`  | `@leyyo/document-dynamodb`  |

- Every call goes to the document store, whose queries, transactions and indexes mean the same; its
  errors come out as the errors of `@leyyo/record` (`StoreExistsError`, `StoreChangedError`, ...;
  `DocumentConflictError`, a call stopped for another write or transaction, as `StoreAbortedError`).
  An adapter whose database answers the limit of a regular expression with a general error
  overrides `isRegexLimit(error)`, so it comes out as `StoreRegexLimitError` (Cosmos DB).
- `.store(...)` takes the document store by its name, a DI token or itself; `main` when left out.
  A store of another kind stops the start (`leyyo.record.store.wrong-connection`).
- The adapter connects the document store when it is not connected and never closes it (entity-t436).
- The adapter runs on a store whose client lives for the process only: a document store with
  `connectionScope: 'request'` stops the start with `leyyo.record.store.unsupported-scope` (see
  "Connection scope" in `@leyyo/record`).
