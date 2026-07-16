import { Worker } from 'worker_threads';
import * as os from 'os';

// デフォルト並列数: CPUコア数 - 1（最低1）
export const DEFAULT_CONCURRENCY = Math.max(1, os.cpus().length - 1);

interface Pending<R> {
  resolve: (v: R) => void;
  reject: (e: Error) => void;
}

/**
 * 再利用可能な worker_threads プール。
 * ワーカーは起動後 parentPort.on('message') で順次タスクを受け取る。
 * - タスク送信: pool.submit(data) → Promise<R>
 * - 終了:       await pool.close()
 */
export class WorkerPool<T, R> {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly queue: Array<{ data: T } & Pending<R>> = [];
  private readonly pending = new Map<Worker, Pending<R>>();
  private closed = false;

  constructor(
    private readonly file: string,
    concurrency: number = DEFAULT_CONCURRENCY,
  ) {
    for (let i = 0; i < concurrency; i++) this.spawn();
  }

  private spawn(): void {
    // Node.js 22 では process.execArgv に tsx フックが含まれないため明示的に指定する
    const w = new Worker(this.file, {
      execArgv: ['--require', require.resolve('tsx/cjs')],
      workerData: { _workerFile: this.file },
    });

    w.on('message', (result: R) => {
      const cb = this.pending.get(w);
      if (cb) { this.pending.delete(w); cb.resolve(result); }
      this.idle.push(w);
      this.drain();
    });

    w.on('error', (err: Error) => {
      process.stderr.write(`[POOL-WORKER-ERROR] ${err.stack ?? err.message}\n`);
      const cb = this.pending.get(w);
      if (cb) { this.pending.delete(w); cb.reject(err); }
      this.remove(w);
      if (!this.closed) this.spawn();
      this.drain();
    });

    w.on('exit', (code) => {
      if (this.pending.has(w)) {
        const cb = this.pending.get(w)!;
        this.pending.delete(w);
        process.stderr.write(`[POOL-WORKER-EXIT] pending task rejected (exit code ${code})\n`);
        cb.reject(new Error(`Worker が予期せず終了 (exit code ${code})`));
      }
      this.remove(w);
      if (!this.closed) this.spawn();
      this.drain();
    });

    this.workers.push(w);
    this.idle.push(w);
    this.drain();
  }

  private remove(w: Worker): void {
    const wi = this.workers.indexOf(w);
    if (wi !== -1) this.workers.splice(wi, 1);
    const ii = this.idle.indexOf(w);
    if (ii !== -1) this.idle.splice(ii, 1);
  }

  private drain(): void {
    while (!this.closed && this.queue.length > 0 && this.idle.length > 0) {
      const { data, resolve, reject } = this.queue.shift()!;
      const w = this.idle.pop()!;
      this.pending.set(w, { resolve, reject });
      w.postMessage(data);
    }
  }

  submit(data: T): Promise<R> {
    if (this.closed) return Promise.reject(new Error('WorkerPool はすでにクローズ済みです'));
    return new Promise((resolve, reject) => {
      this.queue.push({ data, resolve, reject });
      this.drain();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}
