import type { StoreRecordCapabilities } from '@leyyo/record';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import {
  DocumentRecordStore,
  DocumentRecordStoreSetup,
  type DocumentRecordStoreOptions,
} from '@leyyo/record-document';

/** The setup of `CouchbaseRecordStore`: `.store(...)`, `.attach()`. */
export class CouchbaseRecordStoreSetup extends DocumentRecordStoreSetup<
  CouchbaseRecordStore,
  DocumentCouchbase
> {}

/**
 * A record store on Couchbase, over a store of `@leyyo/document-couchbase`:
 * `CouchbaseRecordStore.create().store('main').attach()` keeps the records of the repositories in the
 * document store `main`, also when `.store(...)` is left out.
 */
export class CouchbaseRecordStore extends DocumentRecordStore<DocumentCouchbase> {
  /** The setup of a Couchbase record store. */
  static create(name?: string): CouchbaseRecordStoreSetup {
    return new CouchbaseRecordStoreSetup(name, (o, n) => new CouchbaseRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<DocumentRecordStoreOptions<DocumentCouchbase>>>,
  ) {
    super('couchbase', name, options.store, DocumentCouchbase, options.hasIsolationKeys);
  }

  /** Claims by CAS and sweeps; the clock is the query service's (`NOW_MILLIS()`). */
  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'fallback', expire: 'fallback', clock: 'native' };
  }

  protected override async readClock(): Promise<number> {
    const result = await this.native.native.query('SELECT RAW NOW_MILLIS()');
    return Number(result.rows[0]);
  }
}
