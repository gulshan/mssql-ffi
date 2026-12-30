// pool.ts - a pool of connections, each with its own worker thread.
import { Connection, connectionLease, connectionReset, connectionReusable } from './connection.ts';
import { lease } from './lease.ts';
import type { Lease } from './lease.ts';
import type { ProcCache } from './proc.ts';
import { Queryable } from './queryable.ts';
import { runTransaction, Transaction } from './transaction.ts';
import type { ConnectionOptions, TransactionOptions } from './types.ts';

export interface PoolOptions extends ConnectionOptions {
  connectionString: string;
  /** Connections kept open even when idle (default 0). */
  floor?: number | undefined;
  /** Maximum number of connections; further requests wait (default 4). */
  ceiling?: number | undefined;
  /** Idle connections above the floor are closed after this many seconds (default 30). */
  inactivityTimeoutSecs?: number | undefined;
}

export interface PoolStatus {
  /** Open (or opening) connections. */
  size: number;
  idle: number;
  busy: number;
  /** Requests waiting for a connection. */
  waiting: number;
}

/** A connection borrowed from the pool. Release it (or `using` it) when done. */
export interface PooledConnection extends Disposable {
  readonly connection: Connection;
  release(): void;
}

interface Idle {
  conn: Connection;
  since: number;
}

interface Waiter {
  resolve(conn: Connection): void;
  reject(reason: unknown): void;
  signal: AbortSignal | undefined;
}

export class PoolClosedError extends Error {
  override name = 'PoolClosedError';
}

export class Pool extends Queryable implements AsyncDisposable {
  readonly #options: PoolOptions;
  readonly #floor: number;
  readonly #ceiling: number;
  readonly #idleMs: number;
  readonly #idle: Idle[] = [];
  readonly #busy = new Set<Connection>();
  readonly #waiters: Waiter[] = [];
  readonly #procs: ProcCache = new Map();
  #opening = 0;
  #closed = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: PoolOptions) {
    super();
    this.#options = options;
    this.#floor = options.floor ?? 0;
    this.#ceiling = Math.max(options.ceiling ?? 4, 1, this.#floor);
    this.#idleMs = (options.inactivityTimeoutSecs ?? 30) * 1000;
  }

  /** Creates a pool and opens its `floor` connections. */
  static async open(options: PoolOptions): Promise<Pool> {
    const pool = new Pool(options);
    try {
      await pool.open();
    } catch (e) {
      // The caller never gets the pool, so nobody else could close what did open.
      await pool.close();
      throw e;
    }
    return pool;
  }

  /** Opens the `floor` connections (also done lazily on demand). */
  async open(): Promise<this> {
    this.#assertOpen();
    const missing = this.#floor - this.#size();
    await Promise.all(
      Array.from({ length: Math.max(missing, 0) }, async () => {
        this.#release(await this.#createFor());
      }),
    );
    this.#schedule();
    return this;
  }

  get status(): PoolStatus {
    return {
      size: this.#size(),
      idle: this.#idle.length,
      busy: this.#busy.size,
      waiting: this.#waiters.length,
    };
  }

  #size(): number {
    return this.#idle.length + this.#busy.size + this.#opening;
  }

  #assertOpen(): void {
    if (this.#closed) throw new PoolClosedError('Pool is closed');
  }

  async #create(): Promise<Connection> {
    this.#opening++;
    try {
      const { connectionString, ...options } = this.#options;
      const conn = await Connection.open(connectionString, options);
      // Busy at once: no gap in which its slot looks free.
      this.#busy.add(conn);
      return conn;
    } finally {
      this.#opening--;
    }
  }

  /**
   * `#create` for a caller. Aborting stops the wait, not the login: that connection goes to the
   * pool once open. When the open fails, the slot it held goes to a waiter.
   */
  #createFor(signal?: AbortSignal): Promise<Connection> {
    const { promise, resolve, reject } = Promise.withResolvers<Connection>();
    const onAbort = (): void => reject(signal!.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    this.#create().then(
      (conn) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) this.#release(conn);
        else resolve(conn);
      },
      (e: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        this.#refill();
        reject(e);
      },
    );
    return promise;
  }

  /** Borrows a connection, opening one if below the ceiling, else waiting for one. */
  async acquire(signal?: AbortSignal): Promise<PooledConnection> {
    const conn = await this.#borrow(signal);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.#release(conn);
    };
    return { connection: conn, release, [Symbol.dispose]: release };
  }

  async #borrow(signal?: AbortSignal): Promise<Connection> {
    /* oxlint-disable no-await-in-loop -- one candidate is tried at a time */
    for (;;) {
      this.#assertOpen();
      signal?.throwIfAborted();
      let conn = this.#idle.pop()?.conn;
      if (conn) {
        if (conn.isClosed()) continue;
        this.#busy.add(conn);
      } else if (this.#size() < this.#ceiling) {
        const fresh = await this.#createFor(signal);
        if (this.#closed) {
          this.#busy.delete(fresh);
          await fresh.close();
          this.#assertOpen();
        }
        return fresh;
      } else {
        conn = await this.#wait(signal);
      }
      try {
        await connectionReset(conn);
      } catch {
        this.#busy.delete(conn);
        void conn.close().catch(() => {});
        // Aborted: this request will not use the freed slot, so a waiter gets it.
        if (signal?.aborted) this.#refill();
        continue;
      }
      if (!this.#closed && !signal?.aborted) return conn;
      this.#release(conn);
    }
    /* oxlint-enable no-await-in-loop */
  }

  /** Queues until a connection is released to this request. */
  #wait(signal?: AbortSignal): Promise<Connection> {
    return new Promise<Connection>((resolve, reject) => {
      const onAbort = (): void => {
        const i = this.#waiters.indexOf(waiter);
        if (i !== -1) this.#waiters.splice(i, 1);
        reject(signal!.reason);
      };
      const waiter: Waiter = {
        resolve: (conn) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(conn);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
        signal,
      };
      this.#waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  #release(conn: Connection): void {
    this.#busy.delete(conn);
    if (this.#closed || !connectionReusable(conn)) {
      if (!conn.isClosed()) void conn.close().catch(() => {});
      this.#refill();
      return;
    }
    const waiter = this.#nextWaiter();
    if (waiter) {
      this.#busy.add(conn);
      waiter.resolve(conn);
      return;
    }
    this.#idle.push({ conn, since: performance.now() });
  }

  #nextWaiter(): Waiter | undefined {
    let w: Waiter | undefined;
    while ((w = this.#waiters.shift()) && w.signal?.aborted);
    return w;
  }

  /** A connection was discarded: open a replacement for a waiter, if any. */
  #refill(): void {
    if (this.#closed || !this.#waiters.length || this.#size() >= this.#ceiling) return;
    this.#create().then(
      (conn) => this.#release(conn),
      (e: unknown) => {
        this.#nextWaiter()?.reject(e);
        this.#refill();
      },
    );
  }

  #schedule(): void {
    if (this.#timer || this.#closed) return;
    this.#timer = setInterval(
      () => this.#reap(),
      Math.max(Math.min(this.#idleMs / 2, 10_000), 100),
    );
    this.#timer.unref();
  }

  #reap(): void {
    const now = performance.now();
    // Oldest idle connections are at the front.
    while (this.#idle.length && this.#size() > this.#floor) {
      const oldest = this.#idle[0]!;
      if (now - oldest.since < this.#idleMs && !oldest.conn.isClosed()) break;
      this.#idle.shift();
      void oldest.conn.close().catch(() => {});
    }
  }

  protected async lease(signal?: AbortSignal): Promise<Lease> {
    const conn = await this.#borrow(signal);
    this.#schedule();
    let inner: Lease;
    try {
      inner = await connectionLease(conn, signal);
    } catch (e) {
      this.#release(conn);
      throw e;
    }
    return lease(inner.channel, inner.decode, this.#procs, () => {
      inner.release();
      this.#release(conn);
    });
  }

  /** Starts a transaction on a borrowed connection, returned to the pool when it ends. */
  async beginTransaction(options?: TransactionOptions): Promise<Transaction> {
    const l = await this.lease();
    return Transaction.begin(l, options);
  }

  /** Runs `fn` in a transaction on a borrowed connection. */
  async transaction<R>(
    fn: (tx: Transaction) => Promise<R>,
    options?: TransactionOptions,
  ): Promise<R> {
    return runTransaction(await this.beginTransaction(options), fn);
  }

  /** Closes idle connections now and busy ones as they are released. Waiters are rejected. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    const err = new PoolClosedError('Pool is closed');
    for (const w of this.#waiters.splice(0)) w.reject(err);
    const idle = this.#idle.splice(0);
    await Promise.allSettled(idle.map(({ conn }) => conn.close()));
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
