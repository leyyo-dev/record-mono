import type { StorePatch, StoreValue } from './collection.ts';
import { storeCheck } from './query.ts';

/**
 * Applies a patch to a record in memory, for the record stores whose database cannot patch a
 * document itself (a SQL row, a ClickHouse copy, the memory store).
 */
export interface StorePatcher {
  /**
   * The record after `patch`, as a copy: the paths of `set` are created, a parent that is not an
   * object is replaced; the paths of `unset` are removed where they exist.
   * @throws {DeveloperError} `leyyo.record.store.invalid-path` for a path that is not valid
   * (`storeCheck.path`), so `__proto__` never walks into a prototype.
   */
  apply(value: StoreValue, patch: StorePatch): StoreValue;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

class StorePatcherImpl implements StorePatcher {
  apply(value: StoreValue, patch: StorePatch): StoreValue {
    const next = structuredClone(value);
    for (const [path, v] of Object.entries(patch.set ?? {})) {
      const segments = storeCheck.path(path);
      const last = segments.pop() ?? path;
      let target: Record<string, unknown> = next;
      for (const segment of segments) {
        const child = target[segment];
        target = isObject(child) ? child : (target[segment] = {});
      }
      target[last] = structuredClone(v);
    }
    for (const path of patch.unset ?? []) {
      const segments = storeCheck.path(path);
      const last = segments.pop() ?? path;
      let parent: unknown = next;
      for (const segment of segments) {
        parent = isObject(parent) ? parent[segment] : undefined;
      }
      if (isObject(parent)) {
        Reflect.deleteProperty(parent, last);
      }
    }
    return next;
  }
}

/** Applies patches to records in memory. */
export const storePatcher: StorePatcher = new StorePatcherImpl();
