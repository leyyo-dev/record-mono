import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import { dynamodb } from '@leyyo/document-dynamodb/sdk';
import { recordStoreSuite, type RecordStoreSuiteFactory } from '@leyyo/record-testing';
import { DynamoRecordStore } from '@leyyo/record-dynamodb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against DynamoDB Local when DOCUMENT_DYNAMODB_ENDPOINT is set; skipped otherwise. Each run
// uses a table prefix of its own and deletes its table at the end.
const endpoint = testTool.envOf('DOCUMENT_DYNAMODB')['endpoint'];

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const store = DocumentDynamodb.create(`${prefix}-doc`)
    .configure({ endpoint: endpoint ?? '', region: 'local', tablePrefix: `leyyo_test_${name}_` })
    .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  const adapter = DynamoRecordStore.create(prefix).store(store).attach();
  await adapter.connect();
  return {
    collection: adapter.collection(name),
    dispose: async () => {
      await store.connected.raw.send(
        new dynamodb.DeleteTableCommand({ TableName: collection.table }),
      );
      await store.close();
    },
  };
};

describe.skipIf(endpoint === undefined)(
  'dynamodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record-dynamodb',
      target: 'DynamoDB Local (amazon/dynamodb-local:latest)',
      kind: 'emulator',
    });
    recordStoreSuite(2, create);
  },
  120_000,
);
