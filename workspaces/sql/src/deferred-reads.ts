// How many shapes of reads a store remembers; the oldest goes first.
const SHAPES = 64;
// How many reads of a shape go in two steps before the plain statement is tried again.
const READS = 64;

/**
 * What a SQL record store remembers of the ordered reads whose sort failed on a row too big for
 * it (`SqlDialect.isSortOverflow`), so the next reads of the same shape are sent in two steps at
 * once (`SqlDialect.deferred`) and only the first one pays the failed try. A shape is the table,
 * the conditions and the order of a read, without its place and its window: one for every page of
 * a loop. The memory is of the process, bounded (64 shapes, the oldest forgotten first), and
 * never final: after 64 reads of a shape the plain statement is tried once more, because the
 * planner takes the index, without a sort, once the table has statistics; an index made on the
 * table forgets its shapes.
 */
export class DeferredReads {
  /** The reads left in two steps, by shape; the newest shape last. */
  private readonly _left = new Map<string, number>();

  /**
   * Whether the next read of the shape is sent in two steps at once, counting it; false for a
   * shape that never failed, and for the one read that tries the plain statement again.
   */
  take(table: string, shape: string): boolean {
    const id = this._id(table, shape);
    const left = this._left.get(id);
    if (left === undefined || left <= 0) {
      return false;
    }
    this._left.set(id, left - 1);
    return true;
  }

  /** Remembers a shape whose plain statement failed in its sort. */
  add(table: string, shape: string): void {
    const id = this._id(table, shape);
    this._left.delete(id);
    this._left.set(id, READS);
    for (const oldest of this._left.keys()) {
      if (this._left.size <= SHAPES) {
        break;
      }
      this._left.delete(oldest);
    }
  }

  /** Forgets a shape whose plain statement was answered. */
  drop(table: string, shape: string): void {
    this._left.delete(this._id(table, shape));
  }

  /** Forgets every shape of a table: its indexes changed, so its plans may have. */
  clear(table: string): void {
    for (const id of [...this._left.keys()]) {
      if (id.startsWith(`${table}\n`)) {
        this._left.delete(id);
      }
    }
  }

  private _id(table: string, shape: string): string {
    return `${table}\n${shape}`;
  }
}
