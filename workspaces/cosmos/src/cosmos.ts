import type { BaseError } from '@leyyo/core';
import type { StoreRecordCapabilities } from '@leyyo/record';
import {
  COSMOS_DEFAULT_PARTITION,
  DocumentCosmos,
  type CosmosPartitioner,
} from '@leyyo/document-cosmos';
import {
  DocumentRecordStore,
  DocumentRecordStoreSetup,
  type DocumentRecordStoreOptions,
} from '@leyyo/record-document';

/** The setup of `CosmosRecordStore`: `.store(...)`, `.isolationKeys(...)`, `.attach()`. */
export class CosmosRecordStoreSetup extends DocumentRecordStoreSetup<
  CosmosRecordStore,
  DocumentCosmos
> {}

/**
 * A record store on Azure Cosmos DB (NoSQL API), over a store of `@leyyo/document-cosmos`:
 * `CosmosRecordStore.create().store('main').attach()` keeps the records of the repositories in the
 * document store `main`, also when `.store(...)` is left out.
 *
 * A transaction of Cosmos DB stays inside one partition key value, and a repository writes a
 * record with its unique keys, its trash record and its outbox event in one transaction. By
 * default not all of those keys name the record's isolation, so every document of the store lives
 * in one logical partition: the document store has no partitioner (its default `_`), at most 20 GB.
 * With `.isolationKeys(true)` every key starts with the isolation, and the document store takes
 * `cosmosRecordPartitions.partitioner`: one logical partition per first isolation value (a tenant),
 * `_` for global entities.
 */
export class CosmosRecordStore extends DocumentRecordStore<DocumentCosmos> {
  /** The setup of a Cosmos DB record store. */
  static create(name?: string): CosmosRecordStoreSetup {
    return new CosmosRecordStoreSetup(name, (o, n) => new CosmosRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<DocumentRecordStoreOptions<DocumentCosmos>>>,
  ) {
    super('cosmos', name, options.store, DocumentCosmos, options.hasIsolationKeys);
  }

  /** Claims by CAS and sweeps; the clock is the account's (`GetCurrentTimestamp()`). */
  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'fallback', expire: 'fallback', clock: 'native' };
  }

  /**
   * Status 400 with error 4003 ("the query is too complex") in its body, the cause of the store's
   * error: Cosmos DB answers a regular expression over a long text (about 100 000 characters on the
   * emulator) with it (entity-730). Another query reaches it only with far more conditions than a
   * filter has.
   */
  protected override isRegexLimit(error: BaseError): boolean {
    return error.$causes.some((cause) => {
      const { code, body } = cause as { code?: unknown; body?: unknown };
      const errors = (body as { errors?: unknown } | undefined)?.errors;
      return (
        code === 400 &&
        Array.isArray(errors) &&
        errors.some((i) => (i as { code?: unknown } | null)?.code === 4003)
      );
    });
  }

  protected override async readClock(): Promise<number> {
    const { resources } = await this.native.connected.container.items
      .query<number>('SELECT VALUE GetCurrentTimestamp()')
      .fetchAll();
    return Number(resources[0]);
  }
}

/**
 * The partition key values of a record store with `.isolationKeys(true)`, for the document
 * store: `DocumentCosmos.create('main').native({ partitioner: cosmosRecordPartitions.partitioner })`.
 */
export interface CosmosRecordPartitions {
  /**
   * The partitioner of `DocumentCosmos`: the first segment of the key (`t1` of `t1::42`,
   * `t1::unique::code::foo`, `t1::counter`), which is the first isolation value, `_` for a global
   * entity; the whole key when it has no `::`.
   */
  readonly partitioner: CosmosPartitioner;
  /** The partition key value of a key, as `partitioner` gives it. */
  of(key: string): string;
}

class CosmosRecordPartitionsImpl implements CosmosRecordPartitions {
  readonly partitioner: CosmosPartitioner = (_collection, key) => this.of(key);

  of(key: string): string {
    const first = key.split('::')[0] ?? '';
    return first === '' ? COSMOS_DEFAULT_PARTITION : first;
  }
}

/** The partition key values of a record store with `.isolationKeys(true)`. */
export const cosmosRecordPartitions: CosmosRecordPartitions = new CosmosRecordPartitionsImpl();
