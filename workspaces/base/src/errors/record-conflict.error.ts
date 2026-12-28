import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A write by revision found the record at another revision, or gone: someone else wrote or
 * removed it since it was read. Read it again and decide again.
 */
@ErrorDef(FQN, {
  message: 'The {{collection}} record {{key}} is not at the revision the write was based on',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class RecordConflictError extends ConflictError {}
