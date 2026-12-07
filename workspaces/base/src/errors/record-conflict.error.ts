import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A write by revision found the record at another revision, or gone: someone else wrote or
 * removed it since it was read. Read it again and decide again.
 */
@ErrorDef(FQN, {
  message: 'Record {{key}} in {{collection}} is not at the revision the write was based on',
})
export class RecordConflictError extends ConflictError {}
