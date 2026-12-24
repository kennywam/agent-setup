import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { PiProxyModel } from './pi-proxy-config.ts';
import { DEFAULT_LIMITS, validLimits, type ResourceLimits } from './resource-limits.ts';
import type { Check } from './verify.ts';

export type Project = {
  /** Trusted repository owned by the controller. Never a checkout that people or agents work in. */
  repository: string;
  baseBranch: string;
  /** owner/name. Without it, verified commits stay in `repository`. */
  github?: string;
  checks: Check[];
};
export type ModelRoute = PiProxyModel & { maxRequests: number; maxOutputTokens: number; maxOutputTokensPerRequest: number };
export type ControllerConfig = {
  stateRoot: string;
  piCommand: [string, ...string[]];
  /** Everything workers and checks may read besides the system: Pi, Node, toolchains, offline package stores. */
  readOnly: string[];
  path: string;
  author: { name: string; email: string };
  gatewayUrl: string;
  /** Names of environment variables. The values never go in this file. */
  gatewayKeyEnv: string;
  githubTokenEnv?: string;
  maxWorkers: number;
  maxRuntimeMinutes: number;
  /** How long a crashed controller's tasks stay reserved. Default 30 seconds. */
  leaseMs?: number;
  limits: ResourceLimits;
  /** Optional command (no shell) that opens a read-only terminal for a task. "{task}" is replaced by the task ID. */
  viewCommand?: string[];
  projects: Record<string, Project>;
  models: Record<string, ModelRoute>;
};

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function loadConfig(path: string): ControllerConfig {
  const value = JSON.parse(readFileSync(path, 'utf8')) as ControllerConfig;
  const need = (ok: unknown, what: string) => { if (!ok) throw new Error(`invalid controller config: ${what}`); };
  const text = (item: unknown) => typeof item === 'string' && item.length > 0;
  need(isAbsolute(value.stateRoot ?? ''), 'stateRoot must be an absolute path');
  need(Array.isArray(value.piCommand) && value.piCommand.length > 0 && value.piCommand.every(text), 'piCommand');
  need(Array.isArray(value.readOnly) && value.readOnly.every(item => text(item) && isAbsolute(item)), 'readOnly');
  need(text(value.path) && text(value.gatewayUrl) && text(value.gatewayKeyEnv), 'path, gatewayUrl and gatewayKeyEnv are required');
  need(text(value.author?.name) && text(value.author?.email), 'author');
  need(Number.isInteger(value.maxWorkers) && value.maxWorkers >= 1 && value.maxWorkers <= 16, 'maxWorkers must be 1 to 16');
  need(Number.isInteger(value.maxRuntimeMinutes) && value.maxRuntimeMinutes >= 1 && value.maxRuntimeMinutes <= 1440, 'maxRuntimeMinutes');
  need(value.leaseMs === undefined || (Number.isInteger(value.leaseMs) && value.leaseMs >= 1000 && value.leaseMs <= 600_000), 'leaseMs');
  need(value.viewCommand === undefined || (Array.isArray(value.viewCommand) && value.viewCommand.length > 0 && value.viewCommand.every(text)), 'viewCommand');
  need(value.viewCommand === undefined || !/[\s'"\\$`;&|<>()*?!]/.test(path), 'viewCommand needs a config path without spaces, quotes or shell characters');
  for (const [name, project] of Object.entries(value.projects ?? {})) {
    need(NAME.test(name) && isAbsolute(project.repository ?? '') && text(project.baseBranch), `project ${name}`);
    need(Array.isArray(project.checks) && project.checks.length > 0 && project.checks.every(check => text(check.name) && Array.isArray(check.command) && check.command.length > 0 && check.command.every(text)), `project ${name} needs checks`);
    need(!project.github || value.githubTokenEnv, `project ${name} publishes to GitHub, so githubTokenEnv is required`);
  }
  need(Object.keys(value.projects ?? {}).length && Object.keys(value.models ?? {}).length, 'at least one project and one model');
  for (const [name, model] of Object.entries(value.models)) need(NAME.test(name) && text(model.id), `model ${name}`);
  return { ...value, limits: validLimits({ ...DEFAULT_LIMITS, ...value.limits }) };
}
