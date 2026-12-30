// channel.ts - request/response RPC with the connection's worker thread.
import { receiveMessageOnPort } from 'node:worker_threads';
import type { MessagePort, Worker } from 'node:worker_threads';
import type { CancelSlot } from './cancel.ts';
import { deserializeError, SqlError, timeoutError } from './errors.ts';
import type { SerializedError } from './errors.ts';
import type { Flow } from './flow.ts';
import type { ArgsOf, Op, Partial, Response, ResultOf } from './protocol.ts';
import type { SyncSignal } from './syncsignal.ts';
import { park, retire, take } from './workers.ts';
import type { Thread } from './workers.ts';

/**
 * Longest single block in `callSync`, so worker death and deadlines are noticed, and the
 * interval at which a cancel is repeated.
 */
const WAIT_SLICE_MS = 50;

export interface CallSyncOptions {
  /** SQLCancels the request once this many milliseconds have passed. */
  timeoutMs?: number | undefined;
  onPartial?: ((p: Partial) => void) | undefined;
}

interface Pending {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  /** SQLCancels the request, repeating until it settles. */
  cancel(): void;
  /** Stack of the call site, so errors point at user code rather than the message handler. */
  site: { stack?: string };
  onPartial: ((p: Partial) => void) | undefined;
}

// Dev and tests run the TypeScript sources; the published build ships worker.mjs.
const WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.mjs',
  import.meta.url,
);

export class ConnectionClosedError extends Error {
  override name = 'ConnectionClosedError';
}

/** A blocking call was made while the connection is in use by an async operation. */
export class ConnectionBusyError extends Error {
  override name = 'ConnectionBusyError';

  constructor(
    message = 'Connection is busy with an async operation; a blocking call cannot wait for it',
  ) {
    super(message);
  }
}

export class Channel {
  readonly #url: URL;
  readonly #thread: Thread;
  readonly #worker: Worker;
  readonly #cancel: CancelSlot;
  readonly #flow: Flow;
  readonly #pending = new Map<number, Pending>();
  /** Main thread end of the sync port; read only with `receiveMessageOnPort`. */
  readonly #port: MessagePort;
  readonly #signal: SyncSignal;
  #dead: Error | undefined;
  #tainted = false;
  #closing: Promise<void> | undefined;
  readonly #onMessage = (res: Response): void => this.#settle(res);
  readonly #onError = (e: Error): void => this.#fail(e);
  readonly #onExit = (code: number): void =>
    this.#fail(new ConnectionClosedError(`Connection worker exited (code ${code})`));

  /** @param workerUrl tests substitute a fake worker that speaks the same protocol. */
  constructor(workerUrl: URL = WORKER_URL) {
    this.#url = workerUrl;
    // Usually a worker parked by a closed connection: starting a thread is the slow part.
    this.#thread = take(workerUrl);
    ({
      worker: this.#worker,
      cancel: this.#cancel,
      flow: this.#flow,
      port: this.#port,
      signal: this.#signal,
    } = this.#thread);
    this.#worker.on('message', this.#onMessage);
    this.#worker.on('error', this.#onError);
    this.#worker.on('messageerror', this.#onError);
    this.#worker.on('exit', this.#onExit);
  }

  /**
   * Gives the worker up once the channel is closed: parked for the next connection when its
   * ODBC connection closed cleanly and nothing is left in flight, terminated otherwise.
   */
  #release(clean: boolean): Promise<void> {
    this.#worker.off('message', this.#onMessage);
    this.#worker.off('error', this.#onError);
    this.#worker.off('messageerror', this.#onError);
    this.#worker.off('exit', this.#onExit);
    return clean ? park(this.#url, this.#thread) : retire(this.#thread);
  }

  get closed(): boolean {
    return this.#dead !== undefined;
  }

  /** True once the ODBC connection should not be handed to another user. */
  get tainted(): boolean {
    return this.#tainted;
  }

  /** `remoteError`, noting failures that mean the database connection is gone. */
  #error(error: SerializedError, site: { stack?: string }): Error {
    const err = remoteError(error, site);
    // 08xxx: connection exception. HY117: the driver suspended it after an unknown state.
    if (err instanceof SqlError && (err.sqlstate.startsWith('08') || err.sqlstate === 'HY117')) {
      this.#tainted = true;
    }
    return err;
  }

  #settle(res: Response): void {
    if ('partial' in res) {
      try {
        this.#pending.get(res.id)?.onPartial?.(res.partial);
      } finally {
        this.#flow.release();
      }
      return;
    }
    const p = this.#pending.get(res.id);
    if (!p) return;
    this.#pending.delete(res.id);
    if (this.#pending.size === 0) this.#worker.unref();
    if (res.ok) {
      p.resolve(res.value);
      return;
    }
    p.reject(this.#error(res.error, p.site));
  }

  #fail(e: Error): void {
    this.#dead ??= e;
    for (const p of this.#pending.values()) p.reject(e);
    this.#pending.clear();
  }

  /**
   * Sends one request and blocks the calling thread until the worker replies. Partials are
   * decoded in between, so decoding still overlaps the worker's fetch. The caller must hold
   * the connection: nothing else may be in flight on this channel.
   */
  callSync<K extends Op>(op: K, args: ArgsOf<K>, options: CallSyncOptions = {}): ResultOf<K> {
    if (this.#dead) throw this.#dead;
    // Waiting here while async replies are due would deadlock: they need the event loop.
    if (this.#pending.size) throw new ConnectionBusyError();
    const { timeoutMs, onPartial } = options;
    const id = ++this.#thread.seq;
    const site = {};
    Error.captureStackTrace(site, Channel.prototype.callSync);
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
    let timedOut = false;
    let failure: { error: unknown } | undefined;
    this.#port.postMessage({ id, op, args });
    for (;;) {
      const seen = this.#signal.count;
      for (let m = receiveMessageOnPort(this.#port); m; m = receiveMessageOnPort(this.#port)) {
        const res = m.message as Response;
        if ('partial' in res) {
          try {
            // A failed decode keeps draining: the worker must finish before we can return.
            if (res.id === id && !failure) onPartial?.(res.partial);
          } catch (e) {
            failure = { error: e };
          } finally {
            this.#flow.release();
          }
          continue;
        }
        if (res.id !== id) continue;
        if (failure) throw failure.error;
        if (res.ok) return res.value as ResultOf<K>;
        const err = this.#error(res.error, site);
        if (!timedOut) throw err;
        // A cancelled batch can leave its transaction, and so its locks, behind.
        this.#tainted = true;
        throw timeoutError(err);
      }
      if (this.#signal.dead) {
        this.#fail(new ConnectionClosedError('Connection worker exited'));
        throw this.#dead;
      }
      const left = deadline - performance.now();
      if (left <= 0) {
        // Repeated each slice: the statement may not have started executing yet.
        timedOut = true;
        this.#cancel.cancel(id);
      }
      this.#signal.wait(seen, left > 0 ? Math.min(WAIT_SLICE_MS, left) : WAIT_SLICE_MS);
    }
  }

  /** Closes the ODBC connection and releases the worker, blocking until the connection is closed. */
  closeSync(): void {
    if (this.#dead) return;
    // Checked before anything is torn down, so a busy connection stays usable.
    if (this.#pending.size) throw new ConnectionBusyError();
    let clean = false;
    try {
      this.callSync('close', undefined);
      clean = true;
    } finally {
      this.#fail(new ConnectionClosedError('Connection is closed'));
      void this.#release(clean);
    }
  }

  /** Sends one request. Aborting the signal SQLCancels it; the promise still waits for the worker. */
  call<K extends Op>(
    op: K,
    args: ArgsOf<K>,
    signal?: AbortSignal,
    onPartial?: (p: Partial) => void,
  ): Promise<ResultOf<K>> {
    if (this.#dead) return Promise.reject(this.#dead);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.#thread.seq;
    const site = {};
    Error.captureStackTrace(site, Channel.prototype.call);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    // Posted before anything is registered: a throwing post must leave nothing behind.
    this.#worker.postMessage({ id, op, args });
    let timer: NodeJS.Timeout | undefined;
    const cancel = (): void => {
      this.#cancel.cancel(id);
      // Repeated: the statement may not have started executing yet.
      timer ??= setInterval(() => this.#cancel.cancel(id), WAIT_SLICE_MS);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    this.#pending.set(id, {
      resolve: (value) => {
        clearInterval(timer);
        resolve(value);
      },
      // An aborted request rejects with the abort reason, keeping the driver error as cause.
      reject: (e) => {
        clearInterval(timer);
        if (!signal?.aborted) return reject(e);
        this.#tainted = true;
        reject(withCause(signal.reason, e));
      },
      cancel,
      site,
      onPartial,
    });
    if (this.#pending.size === 1) this.#worker.ref();
    if (!signal) return promise as Promise<ResultOf<K>>;
    return promise.finally(() => signal.removeEventListener('abort', cancel)) as Promise<
      ResultOf<K>
    >;
  }

  /** SQLCancels whatever is in flight, without aborting a signal (that would taint the channel). */
  cancelPending(): void {
    for (const p of this.#pending.values()) p.cancel();
  }

  /** Closes the ODBC connection and releases the worker. Every call gets the first one's outcome. */
  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    if (this.#dead) return;
    let clean = false;
    try {
      await this.call('close', undefined);
      // A request sent after the close is still answered by the worker: do not reuse it then.
      clean = this.#pending.size === 0;
    } finally {
      this.#fail(new ConnectionClosedError('Connection is closed'));
      await this.#release(clean);
    }
  }
}

/** Rebuilds a worker error with the stack of the call site, so it points at user code. */
function remoteError(error: SerializedError, site: { stack?: string }): Error {
  const err = deserializeError(error);
  const stack = site.stack?.split('\n').slice(1).join('\n');
  if (stack) err.stack = `${err.name}: ${err.message}\n${stack}`;
  return err;
}

function withCause(reason: unknown, cause: unknown): unknown {
  if (Error.isError(reason) && reason.cause === undefined) {
    try {
      Object.defineProperty(reason, 'cause', { value: cause, configurable: true, writable: true });
    } catch {
      // frozen reason: keep it as is
    }
  }
  return reason;
}
