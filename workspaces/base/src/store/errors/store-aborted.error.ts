import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from '../../errors/internal-params.ts';

/**
 * The database stopped the call for another write or transaction (a deadlock, a serialization
 * failure, an aborted transaction): nothing of the call was written, and the same call may pass
 * when it is tried again. Unlike `StoreChangedError` it says nothing about the record: no CAS
 * moved, so the call needs no new read first. The driver's error is its cause.
 */
@ErrorDef(FQN, {
  message:
    'Record store {{connection}} stopped the call for another write or transaction; it may be tried again',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class StoreAbortedError extends ConflictError {}
