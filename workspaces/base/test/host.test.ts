import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, healthChecks, logger, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { recordStores, RecordStoreHost } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';

beforeEach(() => {
  config.load({ sources: [testTool.source()] });
});

afterEach(async () => {
  vi.useRealTimers();
  config.$testReset();
  recordStores.$testReset();
  connections.$testReset();
  // Unplugs the recorder of the core contracts (healthChecks, metricFactory, drainNeeds).
  await testResets.$testRun();
});

describe('health checks of the record stores', () => {
  test('[entity-t385] every store gets a non-critical check in healthChecks of the core', async () => {
    const infra = testTool.infra();
    MemoryRecordStore.create().attach();
    const host = new RecordStoreHost();
    try {
      await host.connect();
      const check = infra.checks.get('record-store-main');
      assert.ok(check !== undefined);
      assert.equal(check.critical, false);
      assert.equal(check.connection?.name, 'main');
      await check.check(new AbortController().signal);
    } finally {
      await host.close();
    }
  });

  test('[entity-t386] after a reset of the core the host registers the check again', async () => {
    for (let round = 0; round < 2; round++) {
      const infra = testTool.infra();
      MemoryRecordStore.create('again').attach();
      const host = new RecordStoreHost();
      try {
        await host.connect();
        assert.ok(infra.checks.has('record-store-again'), `round ${String(round)}`);
        assert.ok(healthChecks.has('record-store-again'));
      } finally {
        await host.close();
      }
      recordStores.$testReset();
      connections.$testReset();
      await testResets.$testRun();
    }
  });
});

describe('shutdown of the record stores', () => {
  test('[entity-t798] store shutdown reports a rejected and a hung close while other stores close', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<undefined>();
    const stuck = MemoryRecordStore.create('stuck').attach();
    const refused = MemoryRecordStore.create('refused').attach();
    const healthy = MemoryRecordStore.create('healthy').attach();
    vi.spyOn(stuck, 'close').mockReturnValueOnce(gate.promise);
    vi.spyOn(refused, 'close').mockRejectedValueOnce(new Error('injected close failure'));
    const healthyClose = vi.spyOn(healthy, 'close');
    const lines = logger.$testCapture();

    try {
      const stopped = new RecordStoreHost().close({
        stage: 'shutdown',
        timeoutMs: 100,
        signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(100);
      await stopped;
      assert.equal(healthyClose.mock.calls.length, 1);
      assert.ok(
        lines.some(
          (line) =>
            line.message === 'a record store failed to close' &&
            line.fields?.['store'] === 'refused',
        ),
      );
      assert.ok(
        lines.some(
          (line) =>
            line.message === 'a record store did not close in time' &&
            line.fields?.['store'] === 'stuck',
        ),
      );
    } finally {
      gate.resolve(undefined);
    }
  });
});
