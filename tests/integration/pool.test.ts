import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { Channel } from '../../src/channel.ts';
import { Connection, open, Pool, PoolClosedError } from '../../src/index.ts';
import { connectionString, skip } from './helpers.ts';

// Nothing listens on the discard port, so every open fails after the login timeout.
const unreachable = connectionString.replace(/Server=[^;]*/i, 'Server=tcp:127.0.0.1,9');

/** Fails instead of hanging when `promise` never settles. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not settled after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(skip)('Pool', () => {
  it('opens the floor and runs queries', async () => {
    await using pool = await Pool.open({ connectionString, floor: 2, ceiling: 3 });
    expect(pool.status).toMatchObject({ size: 2, idle: 2, busy: 0 });
    const r = await pool.query('SELECT ? AS v', [1]);
    expect(r.first).toEqual([{ v: 1 }]);
    expect(pool.status.idle).toBe(2);
  });

  it('never exceeds the ceiling; extra work waits', async () => {
    await using pool = new Pool({ connectionString, ceiling: 2 });
    const spids = await Promise.all(
      Array.from({ length: 6 }, () =>
        pool.query<{ spid: number }>("WAITFOR DELAY '00:00:00.100'; SELECT @@SPID AS spid"),
      ),
    );
    expect(new Set(spids.map((r) => r.first[0]!.spid)).size).toBeLessThanOrEqual(2);
    expect(pool.status.size).toBeLessThanOrEqual(2);
  });

  it('acquire() lends a connection until released', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    {
      using lease = await pool.acquire();
      expect(pool.status.busy).toBe(1);
      await lease.connection.query('SELECT 1');
    }
    expect(pool.status).toMatchObject({ busy: 0, idle: 1 });
  });

  it('a waiting acquire can be aborted', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    using held = await pool.acquire();
    const waiting = pool.acquire(AbortSignal.timeout(100));
    await expect(waiting).rejects.toThrow(/timeout/);
    expect(pool.status.waiting).toBe(0);
    held.release();
  });

  it('transactions and streams hold a pooled connection until they end', async () => {
    await using pool = new Pool({ connectionString, ceiling: 2 });
    const v = await pool.transaction(async (tx) => {
      expect(pool.status.busy).toBe(1);
      return (await tx.query('SELECT 5 AS v')).first[0]!['v'];
    });
    expect(v).toBe(5);
    expect(pool.status.busy).toBe(0);
    expect(await pool.stream('SELECT 1 AS a UNION ALL SELECT 2').toArray()).toHaveLength(2);
    expect(pool.status.busy).toBe(0);
  });

  it('callProc caches metadata per pool', async () => {
    await using pool = new Pool({ connectionString });
    const r = await pool.callProc('sp_server_info', { attribute_id: 1 });
    expect(r.first.length).toBe(1);
    expect(r.returns).toBe(0);
  });

  it('closes idle connections after the inactivity timeout, keeping the floor', async () => {
    await using pool = await Pool.open({
      connectionString,
      floor: 1,
      ceiling: 3,
      inactivityTimeoutSecs: 0.2,
    });
    await Promise.all([pool.query('SELECT 1'), pool.query('SELECT 2'), pool.query('SELECT 3')]);
    expect(pool.status.size).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 600));
    expect(pool.status.size).toBe(1);
  });

  it('rejects use after close', async () => {
    const pool = new Pool({ connectionString });
    await pool.query('SELECT 1');
    await pool.close();
    await expect(pool.query('SELECT 1')).rejects.toBeInstanceOf(PoolClosedError);
  });

  it('rejects every waiter when connections cannot be opened', async () => {
    await using pool = new Pool({
      connectionString: unreachable,
      ceiling: 1,
      loginTimeoutSecs: 1,
    });
    const queries = [1, 2, 3].map(() => pool.query('SELECT 1'));
    const settled = await within(15_000, Promise.allSettled(queries));
    expect(settled.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(pool.status).toEqual({ size: 0, idle: 0, busy: 0, waiting: 0 });
  });

  it('open() serves waiters when the floor cannot be opened', async () => {
    await using pool = new Pool({
      connectionString: unreachable,
      floor: 1,
      ceiling: 1,
      loginTimeoutSecs: 1,
    });
    const work = [pool.open(), pool.query('SELECT 1')];
    const settled = await within(15_000, Promise.allSettled(work));
    expect(settled.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  });

  it('closes a connection released with a transaction still open', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const borrowed = await pool.acquire();
    await borrowed.connection.beginTransaction();
    borrowed.release();
    const r = await within(5_000, pool.query<{ n: number }>('SELECT @@TRANCOUNT AS n'));
    expect(r.first).toEqual([{ n: 0 }]);
    expect(borrowed.connection.isClosed()).toBe(true);
    expect(pool.status.size).toBe(1);
  });

  it('discards a connection whose session was lost', async () => {
    await using killer = await open(connectionString);
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const { spid } = (await pool.query<{ spid: number }>('SELECT @@SPID AS spid')).first[0]!;
    const running = pool.query("WAITFOR DELAY '00:00:10'").then(
      () => 'completed',
      () => 'failed',
    );
    await new Promise((r) => setTimeout(r, 500));
    await killer.query(`KILL ${Number(spid)}`);
    expect(await within(5_000, running)).toBe('failed');
    // The first error may not identify the loss (HY000); one more failure at most may.
    await within(5_000, pool.query('SELECT 1')).catch(() => {});
    const r = await within(5_000, pool.query<{ v: number }>('SELECT 1 AS v'));
    expect(r.first).toEqual([{ v: 1 }]);
  });

  it('does not run later work inside a transaction a timed out batch left open', async () => {
    await using other = await open(connectionString);
    await other.query('CREATE TABLE ##mssql_ffi_reset (n int)');
    const pool = new Pool({ connectionString, ceiling: 1 });
    await expect(
      pool.query(
        "BEGIN TRAN; INSERT ##mssql_ffi_reset VALUES (1); WAITFOR DELAY '00:00:10'; COMMIT",
        [],
        { timeoutMs: 500 },
      ),
    ).rejects.toThrow(/timeout/);
    const r = await pool.query<{ n: number }>(
      'SELECT @@TRANCOUNT AS n; INSERT ##mssql_ffi_reset VALUES (2)',
    );
    expect(r.first).toEqual([{ n: 0 }]);
    await pool.close();
    const rows = await within(5_000, other.query('SELECT n FROM ##mssql_ffi_reset'));
    expect(rows.first).toEqual([{ n: 2 }]);
  });

  it('does not keep the locks of a timed out batch while idle', async () => {
    await using other = await open(connectionString);
    await other.query('CREATE TABLE ##mssql_ffi_locks (n int)');
    await using pool = new Pool({ connectionString, ceiling: 1 });
    await expect(
      pool.query("BEGIN TRAN; INSERT ##mssql_ffi_locks VALUES (1); WAITFOR DELAY '00:00:10'", [], {
        timeoutMs: 500,
      }),
    ).rejects.toThrow(/timeout/);
    const rows = await other.query('SET LOCK_TIMEOUT 2000; SELECT n FROM ##mssql_ffi_locks');
    expect(rows.results.flat()).toEqual([]);
  });

  it('discards a connection after a timed out blocking call', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const borrowed = await pool.acquire();
    expect(() =>
      borrowed.connection.querySync("WAITFOR DELAY '00:00:10'", [], { timeoutMs: 200 }),
    ).toThrow(/timeout/);
    borrowed.release();
    expect(pool.status).toMatchObject({ size: 0, idle: 0 });
    await within(5_000, pool.query('SELECT 1'));
  });

  it('resets session state before a connection is used again', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    await pool.query('CREATE TABLE #leak (n int); SET ROWCOUNT 1');
    const r = await pool.query<{ leaked: number | null }>(
      "SELECT OBJECT_ID('tempdb..#leak') AS leaked FROM (VALUES (1), (2)) v(n)",
    );
    expect(r.first).toEqual([{ leaked: null }, { leaked: null }]);
  });

  it('rolls back a transaction left open by a completed batch on the next use', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    await pool.query('BEGIN TRAN');
    const r = await pool.query<{ n: number }>('SELECT @@TRANCOUNT AS n');
    expect(r.first).toEqual([{ n: 0 }]);
    // The reset must not undo what starting a transaction sets up on the same round trip.
    await pool.query('CREATE TABLE ##mssql_ffi_tx (n int)');
    await using tx = await pool.beginTransaction({ isolationLevel: 'SERIALIZABLE' });
    await tx.query('CREATE TABLE #t (n int)');
    const inside = await tx.query<{ n: number; level: number }>(
      'SELECT @@TRANCOUNT AS n, transaction_isolation_level AS level ' +
        'FROM sys.dm_exec_sessions WHERE session_id = @@SPID',
    );
    expect(inside.first).toEqual([{ n: 1, level: 4 }]);
  });

  it('keeps using one connection, freeing statements its last user prepared', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const first = await pool.acquire();
    const ps = await first.connection.prepare('SELECT 1 AS v');
    first.release();
    await pool.query('SELECT 1');
    using second = await pool.acquire();
    expect(second.connection).toBe(first.connection);
    expect(pool.status.size).toBe(1);
    expect(ps.freed).toBe(true);
  });

  it('replaces a connection that cannot be reset', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const first = await pool.acquire();
    first.release();
    const call = Channel.prototype.call;
    const spy = vi.spyOn(Channel.prototype, 'call').mockImplementation(function (
      this: Channel,
      ...args: Parameters<Channel['call']>
    ) {
      if (args[0] !== 'reset') return call.apply(this, args);
      spy.mockRestore();
      return Promise.reject(new Error('reset failed'));
    });
    using second = await within(5_000, pool.acquire());
    expect(second.connection).not.toBe(first.connection);
    expect(first.connection.isClosed()).toBe(true);
    expect(pool.status.size).toBe(1);
  });

  it('leaves no abort listeners behind on a shared signal', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const { signal } = new AbortController();
    for (let round = 0; round < 3; round++) {
      // oxlint-disable-next-line no-await-in-loop -- rounds run one after another
      await Promise.all([1, 2, 3, 4].map(() => pool.query('SELECT 1', [], { signal })));
    }
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('honours timeoutMs while a connection is being opened', async () => {
    await using pool = new Pool({
      connectionString: unreachable,
      ceiling: 1,
      loginTimeoutSecs: 4,
    });
    const query = pool.query('SELECT 1', [], { timeoutMs: 300 });
    await expect(within(2_000, query)).rejects.toMatchObject({ name: 'TimeoutError' });
    // The abandoned open still fails later: its slot is freed and nothing is left unhandled.
    await expect.poll(() => pool.status.size, { timeout: 20_000 }).toBe(0);
  });

  it('keeps a connection whose opening request was aborted', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const abandoned = pool.acquire(AbortSignal.timeout(1));
    await expect(within(2_000, abandoned)).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect.poll(() => pool.status, { timeout: 10_000 }).toMatchObject({ size: 1, idle: 1 });
  });

  it('gives a waiter the connection an aborted request was opening', async () => {
    await using pool = new Pool({ connectionString, ceiling: 1 });
    const abort = new AbortController();
    const abandoned = pool.acquire(abort.signal);
    const waiting = pool.acquire();
    abort.abort();
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
    using lease = await within(5_000, waiting);
    expect(lease.connection.isClosed()).toBe(false);
    expect(pool.status).toMatchObject({ size: 1, busy: 1, waiting: 0 });
  });

  it('closes a connection that opens after the pool was closed', async () => {
    const pool = new Pool({ connectionString, ceiling: 1 });
    const abort = new AbortController();
    const abandoned = pool.acquire(abort.signal);
    abort.abort();
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
    await pool.close();
    await expect.poll(() => pool.status.size, { timeout: 10_000 }).toBe(0);
    expect(pool.status.idle).toBe(0);
  });

  it('Pool.open() closes what it opened when part of the floor fails', async () => {
    const real = Connection.open.bind(Connection);
    let opened: Connection | undefined;
    const spy = vi
      .spyOn(Connection, 'open')
      .mockImplementationOnce(async (...args) => (opened = await real(...args)))
      .mockImplementationOnce(() => new Promise((_, reject) => setTimeout(reject, 500, 'no')));
    try {
      await expect(within(5_000, Pool.open({ connectionString, floor: 2 }))).rejects.toBe('no');
      expect(opened?.isClosed()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not take back a connection that reported its session lost', async () => {
    await using killer = await open(connectionString);
    // Without ConnectRetryCount=0 the driver can reconnect an idle session, hiding the KILL.
    await using pool = new Pool({
      connectionString: `${connectionString};ConnectRetryCount=0`,
      ceiling: 1,
    });
    // Held throughout: no reset on borrow, which lets the driver reconnect, can hide the loss.
    const borrowed = await pool.acquire();
    const db = borrowed.connection;
    const { spid } = (await db.query<{ spid: number }>('SELECT @@SPID AS spid')).first[0]!;
    await killer.query(`KILL ${Number(spid)}`);
    await expect(within(5_000, db.query('SELECT 1'))).rejects.toMatchObject({ sqlstate: '08S01' });
    borrowed.release();
    expect(pool.status).toMatchObject({ size: 0, idle: 0 });
  });
});
