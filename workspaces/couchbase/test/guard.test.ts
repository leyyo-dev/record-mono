import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-couchbase', () => import('@leyyo/record-couchbase'));
