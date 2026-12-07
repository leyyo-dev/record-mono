import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../../namespace.ts';

/** The record changed since it was read: its CAS does not match. */
@ErrorDef(FQN, {
  message: 'Record {{key}} in {{collection}} changed since it was read',
})
export class StoreChangedError extends ConflictError {}
