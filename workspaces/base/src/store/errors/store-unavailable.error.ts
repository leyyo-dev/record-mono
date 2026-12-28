import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from '../../errors/internal-params.ts';

/** The store could not be reached or did not answer in time; retrying later may help. */
@ErrorDef(FQN, {
  message: 'Record store {{connection}} is unavailable ({{op}})',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class StoreUnavailableError extends ServiceUnavailableError {}
