import type { StoreRecordCapabilities } from '@leyyo/record';
import { DocumentFirestore } from '@leyyo/document-firestore';
import {
  DocumentRecordStore,
  DocumentRecordStoreSetup,
  type DocumentRecordStoreOptions,
} from '@leyyo/record-document';

/** The setup of `FirestoreRecordStore`: `.store(...)`, `.attach()`. */
export class FirestoreRecordStoreSetup extends DocumentRecordStoreSetup<
  FirestoreRecordStore,
  DocumentFirestore
> {}

/**
 * A record store on Firestore, over a store of `@leyyo/document-firestore`:
 * `FirestoreRecordStore.create().store('main').attach()` keeps the records of the repositories in the
 * document store `main`, also when `.store(...)` is left out.
 */
export class FirestoreRecordStore extends DocumentRecordStore<DocumentFirestore> {
  /** The setup of a Firestore record store. */
  static create(name?: string): FirestoreRecordStoreSetup {
    return new FirestoreRecordStoreSetup(name, (o, n) => new FirestoreRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<DocumentRecordStoreOptions<DocumentFirestore>>>,
  ) {
    super('firestore', name, options.store, DocumentFirestore, options.hasIsolationKeys);
  }

  /**
   * Claims by CAS and sweeps. Firestore has no clock to read, so the clock falls back to the
   * server time of a write: the `writeTime` of a write to `leyyo_clock/clock` (a write per read).
   */
  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'fallback', expire: 'fallback', clock: 'fallback' };
  }

  protected override async readClock(): Promise<number> {
    const result = await this.native.native.collection('leyyo_clock').doc('clock').set({ at: 0 });
    return result.writeTime.toMillis();
  }
}
