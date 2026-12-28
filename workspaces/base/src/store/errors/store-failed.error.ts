import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from '../../errors/internal-params.ts';

/** Any other failure of the store or its library. */
@ErrorDef(FQN, {
  message: 'Record store {{connection}} failed ({{op}})',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class StoreFailedError extends BaseError {}
