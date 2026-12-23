import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import { DocumentFirestore } from '@leyyo/document-firestore';
import { recordStoreSuite, type RecordStoreSuiteFactory } from '@leyyo/record-testing';
import { FirestoreRecordStore } from '@leyyo/record-firestore';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against the emulator when FIRESTORE_EMULATOR_HOST is set; skipped otherwise. Each run uses a
// project id of its own.
const host = testTool.envOf('FIRESTORE_EMULATOR')['host'];

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const store = DocumentFirestore.create(`${prefix}-doc`)
    .configure({ projectId: `leyyo-test-${prefix}`, emulatorHost: host ?? '' })
    .attach();
  await store.connect();
  const adapter = FirestoreRecordStore.create(prefix).store(store).attach();
  await adapter.connect();
  return {
    collection: adapter.collection(name),
    dispose: async () => {
      await store.native.recursiveDelete(store.collection(name).native);
      await store.close();
    },
  };
};

describe.skipIf(host === undefined)(
  'firestore',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record-firestore',
      target: 'Firestore emulator (gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators)',
      kind: 'emulator',
    });
    recordStoreSuite(2, create);
  },
  120_000,
);
