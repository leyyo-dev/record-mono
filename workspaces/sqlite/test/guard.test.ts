import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-sqlite', () => import('@leyyo/record-sqlite'));
