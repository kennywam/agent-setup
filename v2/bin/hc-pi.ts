#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/controller-config.ts';
import { startController } from '../src/controller.ts';
import { GitHub } from '../src/github.ts';
import { JobStore } from '../src/job-store.ts';
import { followView, TASK_ID } from '../src/view.ts';

const USAGE = `hc-pi - run coding tasks with sandboxed Pi workers

  hc-pi serve                         run the controller in this terminal
  hc-pi submit <id> --project P --model M --title T (--prompt TEXT | --prompt-file F)
  hc-pi status [--json]               controller and task state
  hc-pi show <id>                     one task, with its last error
  hc-pi cancel <id>                   stop a task; its worker is killed within seconds
  hc-pi view <id>                     follow what a task's worker is doing (read-only; Ctrl+C to leave)
  hc-pi pause | resume                stop or start handing out new tasks; running tasks continue

Every command needs --config FILE or HC_PI_CONFIG.`;

async function main() {
  const { values, positionals: [command, id] } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, project: { type: 'string' }, model: { type: 'string' }, title: { type: 'string' }, prompt: { type: 'string' }, 'prompt-file': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (!command || values.help) return console.log(USAGE);
  const path = values.config ?? process.env.HC_PI_CONFIG;
  if (!path) throw new Error('set --config or HC_PI_CONFIG');
  const config = loadConfig(path);

  if (command === 'serve') {
    const secret = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`environment variable ${name} is not set`); return value; };
    const gatewayKey = secret(config.gatewayKeyEnv), token = config.githubTokenEnv ? secret(config.githubTokenEnv) : null;
    const controller = await startController(config, { gatewayKey: () => gatewayKey, github: token ? new GitHub({ token: () => token }) : null, redact: () => token ? [token] : [] }, line => console.log(`${new Date().toISOString()} ${line}`));
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { console.log('stopping workers'); void controller.stop(); });
    return controller.done;
  }
  if (command === 'view') {
    if (!id || !TASK_ID.test(id)) throw new Error('view needs a task ID');
    if (!await followView(config.stateRoot, id, text => process.stdout.write(text))) throw new Error(`no view for ${id}, or it stopped without finishing`);
    return;
  }
  const jobs = new JobStore(config.stateRoot);
  try {
    if (command === 'submit') {
      const prompt = values['prompt-file'] ? readFileSync(values['prompt-file'], 'utf8') : values.prompt;
      if (!id || !values.project || !values.model || !values.title || !prompt) throw new Error('submit needs an ID, --project, --model, --title and a prompt');
      if (!Object.hasOwn(config.projects, values.project)) throw new Error(`unknown project ${values.project}`);
      if (!Object.hasOwn(config.models, values.model)) throw new Error(`unknown model ${values.model}`);
      jobs.submit({ taskId: id, project: values.project, model: values.model, title: values.title, prompt });
      console.log(`${id} queued`);
    } else if (command === 'status') {
      const status = jobs.status();
      if (values.json) return console.log(JSON.stringify(status));
      console.log(`controller ${status.controller}${status.paused ? ', paused' : ''}`);
      for (const task of status.tasks) console.log([task.taskId, task.status, `${task.attempts}/${task.maxAttempts}`, task.project, task.model, task.pullRequest ? `PR ${task.pullRequest}` : task.error?.split('\n')[0] ?? ''].join('  '));
    } else if (command === 'show' && id) console.log(JSON.stringify({ ...jobs.job(id), ...jobs.status().tasks.find(task => task.taskId === id) }, null, 2));
    else if (command === 'cancel' && id) { jobs.job(id); console.log(`${id} ${jobs.control.cancel(id)}`); }
    else if (command === 'pause' || command === 'resume') { jobs.set('paused', command === 'pause' ? '1' : '0'); console.log(`${command}d`); }
    else throw new Error(USAGE);
  } finally { jobs.close(); }
}
main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
