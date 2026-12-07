import { Config, Field } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** The names of the system tables and collections (`LEYYO_*`). */
@Config(FQN, { prefix: 'LEYYO', onDemand: true })
export class RecordsConfig {
  /**
   * `LEYYO_TABLE_PREFIX`: the start of every system table and collection of the record layer,
   * before the namespace and the name of a feature (`leyyo_delayed_jobs`); `leyyo_` by default.
   * snake_case and ending with `_`, or empty for no prefix.
   */
  @Field('string')
  tablePrefix = 'leyyo_';
}
