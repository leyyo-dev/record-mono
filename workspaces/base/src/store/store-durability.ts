// leyyo-define:literal
const ITEMS = ['durable', 'ephemeral'] as const;
/**
 * Whether a record store keeps what it is given: `durable`, it survives a restart of the database
 * (every SQL and document store); `ephemeral`, it may lose everything (a cache without disk, as
 * Redis is kept: `cas.1.3`). An area whose records must survive (the outbox, flow runs, delayed
 * jobs, scheduler runs, webhook deliveries) refuses an `ephemeral` store; one whose state may be
 * lost (locks, idempotency keys, rate counters, sessions) takes either.
 */
export type StoreDurability = (typeof ITEMS)[number];
/** Every value of `StoreDurability`. */
export const StoreDurabilityItems: readonly [StoreDurability, ...StoreDurability[]] = ITEMS;
