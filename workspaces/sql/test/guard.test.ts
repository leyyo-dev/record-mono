import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-sql', () => import('@leyyo/record-sql'));
