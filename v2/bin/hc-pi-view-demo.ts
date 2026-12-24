#!/usr/bin/env node
// Replays a scripted worker session through the real view code (redaction, file, viewer). No Pi, no model, no network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedactor, createViewSink, followView } from '../src/view.ts';

const speed = Number(process.argv[2] ?? 1000);
const root = mkdtempSync(join(tmpdir(), 'hc-pi-view-demo-'));
const FAKE = 'demo-fake-secret-123456';
const sink = createViewSink({ stateRoot: root, taskId: 'demo', redact: createRedactor(() => [FAKE]) });
const text = (value: string) => ({ content: [{ type: 'text', text: value }] });
const script: [() => void, string?][] = [
  [() => sink.line('attempt 1 started with deepseek/deepseek-v4.1-flash: demo task')],
  [() => sink.event({ type: 'agent_start' })],
  [() => sink.event({ type: 'tool_execution_start', toolName: 'read', args: { path: 'v2/src/view.ts' } })],
  [() => sink.event({ type: 'tool_execution_end', toolName: 'read', result: text('export const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;') })],
  [() => sink.event({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'env | grep KEY' } })],
  [() => sink.event({ type: 'tool_execution_end', toolName: 'bash', result: text(`HC_PI_GATEWAY_KEY=${FAKE} (this fake secret is hidden by the redactor)`) })],
  [() => sink.event({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'I will add the change and commit it.' }] } })],
  [() => sink.event({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'git commit -qam "feat: demo"' } })],
  [() => sink.event({ type: 'tool_execution_end', toolName: 'bash', result: text('[main 1a2b3c4] feat: demo') })],
  [() => sink.event({ type: 'agent_end' })],
  [() => sink.line('check types: passed')],
  [() => sink.line('check tests: passed')],
  [() => sink.line('pull request 99')],
  [() => sink.line('task done')],
];
console.log('hc-pi view demo: scripted events, nothing real runs. This terminal cannot send anything to a worker.\n');
const viewer = followView(root, 'demo', line => process.stdout.write(line));
for (const [step] of script) { step(); await sleep(speed); }
await sink.end(); await viewer;
rmSync(root, { recursive: true, force: true });
