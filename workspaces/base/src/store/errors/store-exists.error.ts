import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from '../../errors/internal-params.ts';

/**
 * `insert` found a record with the key already, or a write broke a unique index: then the
 * index is in its params (`index`).
 */
@ErrorDef(FQN, {
  message: 'The {{collection}} record {{key}} already exists',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class StoreExistsError extends ConflictError {}
