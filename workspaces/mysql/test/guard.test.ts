import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-mysql', () => import('@leyyo/record-mysql'));
