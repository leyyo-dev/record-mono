import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../../namespace.ts';

/** `replace`, `patch` or `remove` found no record with the key. */
@ErrorDef(FQN, {
  message: 'Record {{key}} does not exist in {{collection}}',
})
export class StoreMissingError extends NotFoundError {}
