// leyyo-define:literal
const ITEMS = ['native', 'fallback', 'none'] as const;
/**
 * How a record store gives a capability of the record layer (`StoreRecordCapabilities`):
 * `native`, by the database itself (a row lock that skips locked rows, one delete statement, the
 * database's clock); `fallback`, by a generic way that is still correct (a compare-and-set loop, a
 * sweep, the server time of a write or the process clock); `none`, not at all, so a record
 * collection that needs it stops the start.
 */
export type StoreCapabilityMode = (typeof ITEMS)[number];
/** Every value of `StoreCapabilityMode`. */
export const StoreCapabilityModeItems: readonly [StoreCapabilityMode, ...StoreCapabilityMode[]] =
  ITEMS;
