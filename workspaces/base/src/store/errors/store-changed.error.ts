import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from '../../errors/internal-params.ts';

/** The record changed since it was read: its CAS does not match. */
@ErrorDef(FQN, {
  message: 'The {{collection}} record {{key}} changed since it was read',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class StoreChangedError extends ConflictError {}
