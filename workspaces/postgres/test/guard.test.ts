import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-postgres', () => import('@leyyo/record-postgres'));
