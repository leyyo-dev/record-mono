import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-dynamodb', () => import('@leyyo/record-dynamodb'));
