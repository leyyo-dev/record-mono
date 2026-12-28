import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';
import { RECORD_INTERNAL_PARAMS } from '../../errors/internal-params.ts';

/**
 * The store stopped a regular expression of a `matches` condition at a limit of its engine (the
 * match limit of MongoDB's PCRE): an expression of the linear subset against a very long text. A
 * client error, not a failure of the store; `list` and `report` answer it as `InvalidFilterError`.
 */
@ErrorDef(FQN, {
  message: 'Record store {{connection}} stopped a regular expression at its limit ({{op}})',
  internalParams: RECORD_INTERNAL_PARAMS,
})
export class StoreRegexLimitError extends UnprocessableContentError {}
