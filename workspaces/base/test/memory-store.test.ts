import { describe } from 'vitest';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { recordStoreSuite, recordStoreUniqueSuite } from '@leyyo/record-testing';
import { recordStores } from '@leyyo/record';

describe('memory store', () => {
  const create = async (name: string) => {
    recordStores.$testReset();
    const store = MemoryRecordStore.create(name.replaceAll('_', '-')).attach();
    await store.connect();
    return { collection: store.collection(name) };
  };
  recordStoreSuite(14, create);
  recordStoreUniqueSuite(14, 5, create);
});
