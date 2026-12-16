import {
  connections,
  healthChecks,
  Injectable,
  logger,
  OnBootstrap,
  OnShutdown,
  timeLimits,
  type Connection,
  type HookCall,
} from '@leyyo/core';
import { StoreUnavailableError } from './errors/store-unavailable.error.ts';
import { storePool } from './pool.ts';

const log = logger.named('leyyo.record.RecordStoreHost');
const DEFAULT_CLOSE_MS = 10_000;

/**
 * Puts the record stores into the lifecycle: they open at bootstrap and close at shutdown.
 * Every store gets a non-critical health check, `record-store-<name>`, in `healthChecks` of
 * `@leyyo/core`; it runs once the application plugs in a health package. Joins the application when the package is imported; never
 * call it yourself.
 */
@Injectable()
export class RecordStoreHost {
  /**
   * Opens every attached store through `connections` of `@leyyo/core`; a store is always
   * required, so one that cannot open stops the start. Its state shows in `/infra/ready`.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    storePool.verify();
    await Promise.all(
      storePool.list().map((c) =>
        connections.open({
          area: 'record-store',
          name: c.name,
          open: () => c.connect(),
          probe: () => connections.probe(c),
          unavailable: () =>
            new StoreUnavailableError({ connection: c.name, driver: c.tech, op: 'down' }),
        }),
      ),
    );
    this._registerChecks();
  }

  /** Closes every connection concurrently, reporting failures and closing work past the deadline. */
  @OnShutdown()
  async close(call?: HookCall): Promise<void> {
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
  private _registerChecks(): void {
    for (const connection of storePool.list()) {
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
