import { appendFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { closeSync, existsSync, rmSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { PiRpcRecord } from './pi-rpc.ts';

/**
 * Read-only view of a running task.
 *
 * The controller renders typed Pi events into one append-only text file per task, outside every directory the worker or the
 * checks can reach. `hc-pi view` only reads that file. Nothing here talks to Pi, the control plane or the task store, and
 * nothing that goes wrong here may reach the task: every error is swallowed and logged once.
 */

export const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const END_MARKER = '--- end of view ---';
const HEARTBEAT_MS = 60_000, KEEP_LOGS = 50, MAX_LINE = 400, MAX_QUEUE = 500, MAX_FILE = 2 * 1024 * 1024;

export const viewDirectory = (stateRoot: string) => join(stateRoot, 'view');
export function viewPath(stateRoot: string, taskId: string) {
  if (!TASK_ID.test(taskId)) throw new Error('invalid task ID');
  return join(viewDirectory(stateRoot), `${taskId}.log`);
}

const TOKEN_PATTERNS: RegExp[] = [
  /\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+\/=-]{8,}/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /["']?\b(?:authorization|x-api-key|api[_-]?key|password|passwd|secret|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?(?:Bearer\s+|token\s+)?[^\s"',}]+/gi,
  /\/\/[^\s:\/@]+:[^\s@\/]+@/g,
  /(?<=\s)-u\s+\S+:\S+/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*\S+/g,
];

/** A known secret as it may appear in a log: plain, base64, base64url, hex and reversed. Short values are ignored so ordinary words are not masked. */
function forms(secret: string): string[] {
  if (secret.length < 6) return [];
  const bytes = Buffer.from(secret);
  return [...new Set([secret, bytes.toString('base64'), bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url'), bytes.toString('hex'), [...secret].reverse().join('')])];
}

/** Replaces known secret values and common token shapes. Short values are ignored so ordinary words are not masked. */
export function createRedactor(secrets: () => readonly string[] = () => []) {
  return (text: string): string => {
    let result = text;
    try {
      for (const secret of secrets()) for (const form of forms(secret)) result = result.split(form).join('[redacted]');
    } catch { /* a failing secret source must not leak the text unredacted; fall through to the patterns */ }
    for (const pattern of TOKEN_PATTERNS) result = result.replace(pattern, '[redacted]');
    // Per-lease tokens are 40-64 random base64url characters; ordinary hex hashes and words lack the mixed case and digits.
    return result.replace(/[A-Za-z0-9_-]{40,64}/g, word => /[a-z]/.test(word) && /[A-Z]/.test(word) && /[0-9]/.test(word) ? '[redacted]' : word);
  };
}

const clip = (text: string, limit = MAX_LINE) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
};
// Parts are joined without a separator so a secret split across two parts still matches.
const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') ? (part as { text: string }).text : '').join('');
};

/** One line per interesting Pi event; unknown events render nothing. */
/** Text is redacted in full before it is clipped, so a secret cut at the clip boundary cannot leave a readable prefix. */
export function renderEvent(record: PiRpcRecord, redact: (text: string) => string = text => text): string[] {
  const any = record as Record<string, any>;
  switch (record.type) {
    case 'agent_start': return ['worker started'];
    case 'agent_end': return ['worker finished its turn'];
    case 'tool_execution_start': return [`tool ${String(any.toolName ?? '?')}: ${clip(redact(JSON.stringify(any.args ?? {})))}`];
    case 'tool_execution_end': {
      const result = any.result;
      const body = textOf(result?.content ?? result);
      return [`tool ${String(any.toolName ?? '?')} ${any.isError ? 'FAILED' : 'ok'}${body ? `: ${clip(redact(body))}` : ''}`];
    }
    case 'message_end': {
      const message = any.message;
      if (message?.role !== 'assistant') return [];
      if (message.stopReason === 'error') return [`model error: ${clip(redact(String(message.errorMessage ?? 'unknown')), 200)}`];
      const body = textOf(message.content);
      return body ? [`model: ${clip(redact(body))}`] : [];
    }
    default: return [];
  }
}

export type ViewSink = {
  /** Add one line. Never throws and never waits. */
  line(text: string): void;
  event(record: PiRpcRecord): void;
  /** Write the end marker and flush. Resolves even when writing fails. */
  end(): Promise<void>;
};

export type ViewOptions = { stateRoot: string; taskId: string; redact: (text: string) => string; log?: (line: string) => void; heartbeatMs?: number; now?: () => Date };

/** A sink that writes redacted lines to the task's view file through a bounded queue. */
export function createViewSink(options: ViewOptions): ViewSink {
  const log = (line: string) => { try { options.log?.(line); } catch { /* logging is best effort too */ } };
  let queue: string[] = [], flushing: Promise<void> | null = null, written = 0, failed = false, capped = false, started = false, pruned = false, path: string | null = null;
  try { path = viewPath(options.stateRoot, options.taskId); rmSync(path, { force: true }); } catch (error) { failed = true; log(`view disabled: ${(error as Error).message}`); }
  // Keep the newest logs only; best effort.
  const prune = async () => {
    try {
      const directory = viewDirectory(options.stateRoot); await mkdir(directory, { recursive: true, mode: 0o700 });
      const files = (await readdir(directory)).filter(name => name.endsWith('.log'));
      const dated = await Promise.all(files.map(async name => ({ name, at: (await stat(join(directory, name))).mtimeMs })));
      for (const old of dated.sort((a, b) => b.at - a.at).slice(KEEP_LOGS)) await rm(join(directory, old.name), { force: true });
    } catch { /* retention is best effort */ }
  };
  const fail = (error: unknown) => { if (!failed) log(`view disabled for ${options.taskId}: ${error instanceof Error ? error.message : 'write failed'}`); failed = true; queue = []; };
  const flush = () => {
    if (flushing) return flushing;
    const run = (async () => {
      await Promise.resolve(); // never settle synchronously, so `flushing` is set before it is cleared
    try {
      if (failed || !path) return;
      await mkdir(viewDirectory(options.stateRoot), { recursive: true, mode: 0o700 });
      while (queue.length && !failed) {
        const batch = queue.join('\n') + '\n'; queue = [];
        if (written + batch.length > MAX_FILE) {
          if (!capped) { capped = true; await appendFile(path, '[view full: later lines are not shown]\n', { mode: 0o600 }); }
          if (!batch.includes(END_MARKER)) continue;
          await appendFile(path, `${END_MARKER}\n`, { mode: 0o600 }); continue;
        }
        // The first write of an attempt replaces the previous attempt's file, so a viewer never sees an old end marker.
        if (started) await appendFile(path, batch, { mode: 0o600 }); else { await writeFile(path, batch, { mode: 0o600 }); started = true; }
        written += batch.length;
      }
    } catch (error) { fail(error); }
    finally { flushing = null; if (queue.length && !failed) void flush(); }
    })();
    flushing = run; return run;
  };
  // An idle worker must not make the viewer give up, so say so once a minute until the end.
  const beat = setInterval(() => push('still working'), options.heartbeatMs ?? HEARTBEAT_MS); beat.unref();
  const push = (text: string) => {
    try {
      if (failed) return;
      const stamp = (options.now?.() ?? new Date()).toISOString().slice(11, 19);
      if (queue.length >= MAX_QUEUE) queue.shift();
      queue.push(`${stamp} ${clip(options.redact(text))}`);
      if (!pruned) { pruned = true; void prune(); }
      void flush();
    } catch (error) { log(`view line dropped: ${error instanceof Error ? error.message : 'error'}`); }
  };
  return {
    line: push,
    event: record => { try { for (const text of renderEvent(record, options.redact)) push(text); } catch { /* a malformed event is skipped */ } },
    end: async () => {
      clearInterval(beat);
      try { if (queue.length >= MAX_QUEUE) queue.shift(); queue.push(END_MARKER); void flush(); while (flushing) await flushing; } catch { /* best effort */ }
    },
  };
}

/** Run the configured opener without a shell and without waiting. Failure is logged, never thrown. */
export function openView(argv: readonly string[] | undefined, taskId: string, log: (line: string) => void = () => {}) {
  try {
    if (!argv?.length) return;
    if (!TASK_ID.test(taskId)) throw new Error('invalid task ID');
    const [executable, ...args] = argv.map(part => part.split('{task}').join(taskId));
    const child = spawn(executable!, args, { stdio: 'ignore', detached: true, shell: false });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
    child.once('exit', () => clearTimeout(timer));
    child.once('error', error => { clearTimeout(timer); log(`view opener failed: ${error.message}`); });
    child.unref();
  } catch (error) { log(`view opener failed: ${error instanceof Error ? error.message : 'error'}`); }
}

/**
 * The viewer. It opens the file for reading only, never reads stdin, and has no connection to the controller, the
 * task store or Pi. It follows the file until the end marker.
 */
export async function followView(stateRoot: string, taskId: string, write: (text: string) => void, options: { pollMs?: number; waitMs?: number; idleMs?: number } = {}): Promise<boolean> {
  const path = viewPath(stateRoot, taskId), poll = options.pollMs ?? 250, deadline = Date.now() + (options.waitMs ?? 60_000);
  while (!existsSync(path)) {
    if (Date.now() > deadline) return false;
    await new Promise(resolve => setTimeout(resolve, poll));
  }
  let offset = 0, partial = '', lastGrowth = Date.now();
  const idle = options.idleMs ?? 20 * 60_000;
  for (;;) {
    let size: number;
    try { size = statSync(path).size; } catch { return false; }
    // A new attempt replaces the file: start again from its beginning.
    if (size < offset) { offset = 0; partial = ''; }
    if (size > offset) {
      lastGrowth = Date.now();
      const fd = openSync(path, 'r');
      try {
        const buffer = Buffer.alloc(size - offset); const count = readSync(fd, buffer, 0, buffer.length, offset);
        offset += count; partial += buffer.toString('utf8', 0, count);
      } finally { closeSync(fd); }
      const lines = partial.split('\n'); partial = lines.pop()!;
      for (const line of lines) { write(`${line}\n`); if (line.includes(END_MARKER)) return true; }
    }
    // The controller may have died before it wrote the end marker.
    if (Date.now() - lastGrowth > idle) return false;
    await new Promise(resolve => setTimeout(resolve, poll));
  }
}
