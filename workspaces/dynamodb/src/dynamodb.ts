import type { StoreCapabilities, StoreRecordCapabilities } from '@leyyo/record';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import {
  DocumentRecordStore,
  DocumentRecordStoreSetup,
  type DocumentRecordStoreOptions,
} from '@leyyo/record-document';

/** The setup of `DynamoRecordStore`: `.store(...)`, `.attach()`. */
export class DynamoRecordStoreSetup extends DocumentRecordStoreSetup<
  DynamoRecordStore,
  DocumentDynamodb
> {}

/**
 * A record store on DynamoDB, over a store of `@leyyo/document-dynamodb`:
 * `DynamoRecordStore.create().store('main').attach()` keeps the records of the repositories in the
 * document store `main`, also when `.store(...)` is left out.
 */
export class DynamoRecordStore extends DocumentRecordStore<DocumentDynamodb> {
  /** The setup of a DynamoDB record store. */
  static create(name?: string): DynamoRecordStoreSetup {
    return new DynamoRecordStoreSetup(name, (o, n) => new DynamoRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<DocumentRecordStoreOptions<DocumentDynamodb>>>,
  ) {
    super('dynamodb', name, options.store, DocumentDynamodb, options.hasIsolationKeys);
  }

  /**
   * What the document store supports, and concurrent `ensureIndex` calls: a new index settles for
   * `indexRefreshMs` and up to 5 s before it is filled, and the waits of indexes asked at once
   * overlap (`@leyyo/document-dynamodb` creates them in turn by itself).
   */
  override get capabilities(): StoreCapabilities {
    return { ...super.capabilities, hasConcurrentIndexes: true };
  }

  /**
   * Claims by CAS and sweeps. DynamoDB gives no server time, not even of a write, so the clock
   * falls back to the process clock: the pods need synchronized clocks (NTP, as on AWS), and a
   * lease should be longer than their skew.
   */
  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'fallback', expire: 'fallback', clock: 'fallback' };
  }

  protected override readClock(): Promise<number> {
    return Promise.resolve(Date.now());
  }
}
