import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from '../../errors/internal-params.ts';

/** `replace`, `patch` or `remove` found no record with the key. */
@ErrorDef(FQN, {
  message: 'The {{collection}} record {{key}} does not exist',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class StoreMissingError extends NotFoundError {}
