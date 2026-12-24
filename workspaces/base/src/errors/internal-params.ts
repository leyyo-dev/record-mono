/**
 * The params of the package's errors that tell the inside of the service: the code that catches
 * an error reads them and the log writes them, but no caller gets them (`internalParams` of
 * `@ErrorDef`), so an answer names no connection, driver, collection, table, unique index or key
 * fields of the store. The `key` of the record stays: the caller gave it. The driver packages map
 * the errors of `@leyyo/document` and `@leyyo/sql` into these classes with their params, so the
 * names those errors carry are here too. A service that wants one in its answer turns the error
 * into its own.
 */
export const RECORD_INTERNAL_PARAMS: readonly string[] = [
  'connection',
  'driver',
  'database',
  'collection',
  'table',
  'index',
  'constraint',
  'fields',
];
