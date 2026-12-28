// The shared tests of the record stores. They need Vitest, so they live in this test-only package
// (a dev dependency); the memory store, which needs no Vitest, is in `@leyyo/record/testing`.
import './leyyo/guard.ts';

export {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
  type RecordStoreSuiteTarget,
} from './suite.ts';
export {
  recordCollectionSuite,
  type RecordCollectionSuiteFactory,
  type RecordCollectionSuiteTarget,
} from './collection-suite.ts';
