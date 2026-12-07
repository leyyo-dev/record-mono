import { schemaSteps, type SchemaStep } from '@leyyo/core';
import type { RecordCollection } from './record-collection.ts';

/**
 * The schema steps of the record collections: every collection joins the step of its namespace and
 * record store when it is defined, so `leyyo run core.schema` makes its table and indexes without
 * code of its own in the feature.
 */
interface RecordSchema {
  /**
   * The step a collection joins: `records.{namespace}.{store}`, the namespace in kebab-case
   * (`records.delayed.main`, `records.caller-session.audit`).
   */
  stepName(namespace: string, store: string): string;
  /**
   * Adds a collection to the step of its namespace and store, adding the step the first time. A
   * collection of the same namespace, name and store replaces the one there, so two features (or
   * two copies of one) that define a table on one record store add it once.
   */
  add(collection: RecordCollection, store: string): void;
}

/** The step of one namespace on one record store, and its collections by name. */
interface Group {
  readonly step: SchemaStep;
  readonly collections: Map<string, RecordCollection>;
}

class RecordSchemaImpl implements RecordSchema {
  private readonly _groups = new Map<string, Group>();

  stepName(namespace: string, store: string): string {
    return `records.${namespace.replaceAll('_', '-')}.${store}`;
  }

  add(collection: RecordCollection, store: string): void {
    const name = this.stepName(collection.options.namespace, store);
    let group = this._groups.get(name);
    if (group === undefined) {
      const collections = new Map<string, RecordCollection>();
      group = {
        collections,
        step: {
          name,
          // Read when the plan runs: the table carries the prefix of the loaded config.
          plan: () => [...collections.values()].map((c) => c.plan()),
          apply: async () => {
            // `ensure` runs again itself after a race of pods on the catalog.
            for (const each of collections.values()) {
              await each.ensure();
            }
          },
        },
      };
      this._groups.set(name, group);
    }
    group.collections.set(collection.options.name, collection);
    // Added again after `schemaSteps.$testReset()` of a test, which forgets every step.
    if (!schemaSteps.list().includes(group.step)) {
      schemaSteps.add(group.step);
    }
  }
}

/** The schema steps of the record collections; internal to the package. */
export const recordSchema: RecordSchema = new RecordSchemaImpl();
