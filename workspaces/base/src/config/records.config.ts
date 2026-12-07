import { Config, Field } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * The names of the system tables and collections (`RECORD_*`). Its own prefix: a `LEYYO` one would
 * make every other `LEYYO_*` key of the platform (`LEYYO_TASK_ARGS`) an unmatched key.
 */
@Config(FQN.of('RecordsConfig'), { prefix: 'RECORD', onDemand: true })
export class RecordsConfig {
  /**
   * `RECORD_TABLE_PREFIX`: the start of every system table and collection of the record layer,
   * before the namespace and the name of a feature (`leyyo_delayed_jobs`); `leyyo_` by default.
   * snake_case and ending with `_`, or empty for no prefix.
   */
  @Field('string')
  tablePrefix = 'leyyo_';
}
