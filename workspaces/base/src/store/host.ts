import {
  connections,
  healthChecks,
  Injectable,
  logger,
  OnBootstrap,
  OnReady,
  OnShutdown,
  OnVerify,
  timeLimits,
  type Connection,
  type ConnectionSpec,
  type HookCall,
} from '@leyyo/core';
import { StoreUnavailableError } from './errors/store-unavailable.error.ts';
import { storePool } from './pool.ts';
import type { RecordStore } from './store.ts';

const log = logger.named('leyyo.record.RecordStoreHost');
const DEFAULT_CLOSE_MS = 10_000;

/**
 * Puts the record stores into the lifecycle: they open at bootstrap and close at shutdown.
 * Every store gets a non-critical health check, `record-store-<name>`, in `healthChecks` of
 * `@leyyo/core`; it runs once the application plugs in a health package. A store attached after
 * `connect` ran (inside a bootstrap hook that runs after it, or while the application runs) is
 * opened as it is attached. Joins the application when the package is imported; never
 * call it yourself.
 */
@Injectable()
export class RecordStoreHost {
  /** The opens of the stores attached after `connect`, not waited for yet. */
  private _late: Promise<unknown>[] = [];
  /** Whether the start still waits for the late ones (`connectLate` at `verify` has not run). */
  private _isStarting = true;

  /**
   * Opens every attached store through `connections` of `@leyyo/core`; a store is always
   * required, so one that cannot open stops the start. Its state shows in `/infra/ready`.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    storePool.verify();
    const stores = storePool.list();
    // From here on a store is opened as it is attached (record-39).
    this._late = [];
    this._isStarting = true;
    storePool.watch((store) => {
      this._openLate(store);
    });
    await Promise.all(stores.map((c) => connections.open(this._specOf(c))));
    this._registerChecks(stores);
  }

  /**
   * Waits for the stores attached after `connect` (inside a bootstrap or a ready hook), whose open
   * began as they were attached: one that cannot open stops the start here, as in `connect`. Runs
   * at `ready` and again at `verify`, after every ready hook. A hook that uses such a store before
   * waits for the same open (`RecordStore.ensureOpen`); one attached while the application runs is
   * opened at once, its failure logged as an error, and its next use tries again.
   * @throws {Error} what the open of a store throws.
   */
  @OnReady()
  @OnVerify()
  async connectLate(call?: HookCall): Promise<void> {
    try {
      while (this._late.length > 0) {
        const batch = this._late;
        this._late = [];
        const failed = (await Promise.allSettled(batch)).find((r) => r.status === 'rejected');
        if (failed !== undefined) {
          throw failed.reason;
        }
      }
    } finally {
      if (call?.stage !== 'ready') {
        this._isStarting = false;
      }
    }
  }

  /**
   * Opens a store attached after `connect`, through `connections` like the others: known there at
   * once, so a use before the open ended waits for it. `connectLate` waits for it during the
   * start; after it a failure is logged as an error.
   */
  private _openLate(store: RecordStore): void {
    const spec = this._specOf(store);
    connections.register(spec);
    this._registerChecks([store]);
    const opening = connections.open(spec);
    if (this._isStarting) {
      // `connectLate` reads the error; this copy keeps one nobody waits for from being unhandled.
      opening.catch(() => undefined);
      this._late.push(opening);
      return;
    }
    opening.catch((e: unknown) => {
      log.error('a record store attached after the start failed to open', e, {
        store: store.name,
      });
    });
  }

  /** How `connections` opens a store. */
  private _specOf(store: RecordStore): ConnectionSpec {
    return {
      area: 'record-store',
      name: store.name,
      open: () => store.connect(),
      probe: () => connections.probe(store),
      unavailable: () =>
        new StoreUnavailableError({ connection: store.name, driver: store.tech, op: 'down' }),
    };
  }

  /** Closes every connection concurrently, reporting failures and closing work past the deadline. */
  @OnShutdown()
  async close(call?: HookCall): Promise<void> {
    storePool.unwatch();
    this._late = [];
    connections.stop('record-store');
    const budget = call?.timeoutMs ?? DEFAULT_CLOSE_MS;
    const timeoutMs = Math.max(0, budget - Math.min(budget / 10, 1000));
    await Promise.all(
      storePool.list().map(async (store) => {
        const fields = { store: store.name };
        const closing = Promise.resolve()
          .then(() => store.close())
          .catch((e: unknown) => {
            log.warn('a record store failed to close', e, fields);
          });
        if (await timeLimits.outlasts(closing, timeoutMs)) {
          log.warn('a record store did not close in time', { ...fields, timeoutMs });
        }
      }),
    );
  }

  /** A check per store in `healthChecks` of `@leyyo/core`, once per process. */
  private _registerChecks(stores: readonly RecordStore[]): void {
    for (const connection of stores) {
      const name = `record-store-${connection.name}`;
      if (!healthChecks.has(name)) {
        healthChecks.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
      }
    }
  }

  /** The state of a store for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('record-store', name);
    return connection === undefined ? {} : { connection };
  }
}
