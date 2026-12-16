import type { StoreRecordCapabilities } from '@leyyo/record';
import { DocumentCouchdb } from '@leyyo/document-couchdb';
import {
  DocumentRecordStore,
  DocumentRecordStoreSetup,
  type DocumentRecordStoreOptions,
} from '@leyyo/record-document';

/** The setup of `CouchdbRecordStore`: `.store(...)`, `.attach()`. */
export class CouchdbRecordStoreSetup extends DocumentRecordStoreSetup<
  CouchdbRecordStore,
  DocumentCouchdb
> {}

/**
 * A record store on Apache CouchDB, over a store of `@leyyo/document-couchdb`:
 * `CouchdbRecordStore.create().store('main').attach()` keeps the records in the document store
 * `main`, also when `.store(...)` is left out.
 *
 * CouchDB writes one document atomically, never several: the store reports no transactions and no
 * unique indexes. Record collections run on it (writes by revision, queries, claims and TTL by
 * CAS); the repositories of `@leyyo/entity`, which write a record with its unique keys, trash
 * record and outbox event in one transaction, refuse it (`leyyo.entity.no-transactions`).
 */
export class CouchdbRecordStore extends DocumentRecordStore<DocumentCouchdb> {
  /** The setup of a CouchDB record store. */
  static create(name?: string): CouchdbRecordStoreSetup {
    return new CouchdbRecordStoreSetup(name, (o, n) => new CouchdbRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<DocumentRecordStoreOptions<DocumentCouchdb>>>,
  ) {
    super('couchdb', name, options.store, DocumentCouchdb, options.hasIsolationKeys);
  }

  /**
   * Claims by CAS and sweeps. CouchDB has no clock to read (its `Date` header counts whole
   * seconds, and a document keeps no time of its write), so the clock falls back to the process
   * clock: the pods need synchronized clocks (NTP), and a lease should be longer than their skew.
   */
  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'fallback', expire: 'fallback', clock: 'fallback' };
  }

  protected override readClock(): Promise<number> {
    return Promise.resolve(Date.now());
  }
}
