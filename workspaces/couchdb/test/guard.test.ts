import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-couchdb', () => import('@leyyo/record-couchdb'));
