// leyyo-define:literal
const ITEMS = ['process', 'request'] as const;
/**
 * How long the client of a record store's connection lives, as its connection says
 * (`connectionScope` of a `@leyyo/sql` connection or a `@leyyo/document` store): `process`, one
 * client shared by every call until shutdown (Node.js); `request`, one client per request, for a
 * runtime that forbids reusing a socket across requests (Cloudflare Workers).
 */
export type RecordConnectionScope = (typeof ITEMS)[number];
/** Every value of `RecordConnectionScope`. */
export const RecordConnectionScopeItems: readonly [
  RecordConnectionScope,
  ...RecordConnectionScope[],
] = ITEMS;
