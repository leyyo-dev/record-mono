import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/record-mssql', () => import('@leyyo/record-mssql'));
