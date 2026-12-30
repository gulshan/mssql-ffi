import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { CANCEL_BYTES, CancelSlot } from '../../src/cancel.ts';

const SQLCancel = vi.hoisted(() => vi.fn<(handle: bigint) => number>());
vi.mock('../../src/odbc/ffi.ts', () => ({ odbc: () => ({ SQLCancel }) }));

describe('CancelSlot', () => {
  it('leaves a freshly published statement alone and cancels an older one', async () => {
    const slot = new CancelSlot(new SharedArrayBuffer(CANCEL_BYTES));
    const now = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(0n);
    slot.publish(42n, 1);
    expect(slot.cancel(1)).toBe(false);
    expect(SQLCancel).not.toHaveBeenCalled();
    now.mockRestore();

    await sleep(5);
    expect(slot.cancel(2)).toBe(false);
    expect(slot.cancel(1)).toBe(true);
    expect(SQLCancel).toHaveBeenCalledExactlyOnceWith(42n);
  });
});
