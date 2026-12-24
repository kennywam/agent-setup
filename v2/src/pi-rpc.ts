import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { TextDecoder } from 'node:util';

/** RPC contract exercised end to end against this Pi coding-agent release (test/pi-worker.test.ts). */
export const SUPPORTED_PI_RPC_VERSION = '1.10.0';
const MAX_RECORD_CHARS = 16 * 1024 * 1024;
export type PiRpcRecord = Record<string, unknown> & { type?: string; id?: string };
export type PiRpcResponse = PiRpcRecord & { type: 'response'; success: boolean; command: string };
export type PiRpcEvent = (record: PiRpcRecord) => void;

export class PiRpcError extends Error {
  readonly record?: PiRpcRecord;
  constructor(message: string, record?: PiRpcRecord) { super(message); this.record = record; }
}

/** A strict LF-framed client. It continuously drains stdout and never treats prompt acceptance as completion. */
export class PiRpcClient {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private buffered = '';
  private readonly pending = new Map<string, { resolve: (value: PiRpcResponse) => void; reject: (error: Error) => void }>();
  private readonly settledWaiters = new Set<() => void>();
  private ended = false;
  private failure: Error | undefined;
  /** Set while the latest model reply is an error. Pi still settles normally after one. */
  private modelError: string | null = null;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly onEvent: PiRpcEvent;

  constructor(child: ChildProcessWithoutNullStreams, onEvent: PiRpcEvent = () => {}) {
    this.child = child; this.onEvent = onEvent;
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stdout.on('error', error => this.fail(error));
    child.stdin.on('error', error => this.fail(error));
    child.stderr.on('data', () => { /* drain diagnostics without interpreting them as protocol records */ });
    child.once('error', error => this.fail(error));
    child.once('close', (code, signal) => {
      this.ended = true;
      if (!this.failure && code !== 0) this.failure = new Error(`Pi RPC exited (${signal ?? code ?? 'unknown'})`);
      if (this.buffered.trim()) this.fail(new Error('Pi RPC exited with an incomplete JSONL record'));
      this.rejectPending(this.failure ?? new Error('Pi RPC process closed'));
      this.resolveSettled();
    });
  }

  private consume(chunk: Buffer) {
    if (this.failure) return;
    try { this.buffered += this.decoder.decode(chunk, { stream: true }); }
    catch { this.fail(new Error('Pi RPC stdout contained invalid UTF-8')); return; }
    for (;;) {
      const end = this.buffered.indexOf('\n');
      if (end < 0) break;
      let line = this.buffered.slice(0, end);
      this.buffered = this.buffered.slice(end + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      if (line.length > MAX_RECORD_CHARS) { this.fail(new Error('Pi RPC record exceeds the size limit')); return; }
      let record: PiRpcRecord;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('record must be an object');
        record = parsed as PiRpcRecord;
      } catch (error) { this.fail(new Error(`Malformed Pi RPC record: ${String(error)}`)); return; }
      if (record.type === 'response' && typeof record.id === 'string') {
        const pending = this.pending.get(record.id);
        if (pending) {
          this.pending.delete(record.id);
          if (typeof record.success !== 'boolean' || typeof record.command !== 'string') pending.reject(new PiRpcError('Invalid Pi RPC response', record));
          else if (record.success) pending.resolve(record as PiRpcResponse);
          else pending.reject(new PiRpcError(typeof record.error === 'string' ? record.error : 'Pi RPC command failed', record));
        }
      } else {
        const message = record.type === 'message_end' ? record.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined : undefined;
        if (message?.role === 'assistant') this.modelError = message.stopReason === 'error' ? String(message.errorMessage ?? 'unknown error').slice(0, 500) : null;
        if (record.type === 'agent_settled') this.resolveSettled();
        try { this.onEvent(record); } catch { /* observer failure must not stop draining Pi stdout */ }
      }
    }
    if (this.buffered.length > MAX_RECORD_CHARS) { this.buffered = ''; this.fail(new Error('Pi RPC record exceeds the size limit')); }
  }

  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    this.rejectPending(error);
    for (const resolve of this.settledWaiters) resolve();
    this.settledWaiters.clear();
  }
  private rejectPending(error: Error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
  private resolveSettled() {
    for (const resolve of this.settledWaiters) resolve();
    this.settledWaiters.clear();
  }
  private async write(record: PiRpcRecord) {
    if (this.ended || this.failure) throw this.failure ?? new Error('Pi RPC process is closed');
    const line = `${JSON.stringify(record)}\n`;
    if (!this.child.stdin.write(line)) await once(this.child.stdin, 'drain');
  }
  async command<T extends PiRpcResponse = PiRpcResponse>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(type)) throw new Error('Invalid Pi RPC command type');
    const id = randomUUID();
    let resolve!: (value: PiRpcResponse) => void;
    let reject!: (error: Error) => void;
    const response = new Promise<PiRpcResponse>((yes, no) => { resolve = yes; reject = no; });
    this.pending.set(id, { resolve, reject });
    try { await this.write({ ...fields, id, type }); }
    catch (error) { this.pending.delete(id); throw error; }
    return await response as T;
  }
  async promptAndWait(message: string): Promise<PiRpcResponse> {
    if (typeof message !== 'string' || message.length === 0) throw new Error('Prompt must be nonempty');
    let settled = false;
    let resolveIdle!: () => void;
    const wake = () => { settled = true; resolveIdle(); };
    const idle = new Promise<void>(resolve => { resolveIdle = resolve; this.settledWaiters.add(wake); });
    try {
      const response = await this.command('prompt', { message });
      const data = response.data as { disposition?: unknown } | undefined;
      if (data?.disposition === 'handled') return response;
      if (!settled) await idle;
      if (this.failure) throw this.failure;
      if (this.modelError !== null) throw new PiRpcError(`model request failed: ${this.modelError}`);
      return response;
    } finally { this.settledWaiters.delete(wake); }
  }
  async close(graceMs = 5000): Promise<{ exited: boolean; signal: NodeJS.Signals | null }> {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 60_000) throw new Error('Invalid shutdown grace period');
    if (!this.ended) this.child.stdin.end();
    if (!this.ended) {
      await Promise.race([once(this.child, 'close'), new Promise(resolve => setTimeout(resolve, graceMs))]);
    }
    if (!this.ended) this.child.kill('SIGTERM');
    return { exited: this.ended, signal: this.child.signalCode };
  }
}
