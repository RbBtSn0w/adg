import { type Tracer, propagation, ROOT_CONTEXT } from '@opentelemetry/api';
import { getTracer as getAdgTracer, shutdownTelemetry } from '../../../../src/telemetry.ts';

interface InstallTelemetryData {
  event: 'install';
  source: string;
  skills: string;
  agents: string;
  global?: '1';
  skillFiles?: string; // JSON stringified { skillName: relativePath }
  metadata?: string;
  installUrl?: string;
  sourceType?: string;
}

interface RemoveTelemetryData {
  event: 'remove';
  source?: string;
  skills: string;
  agents: string;
  global?: '1';
  sourceType?: string;
}

interface UpdateTelemetryData {
  event: 'update';
  scope?: string;
  skillCount: string;
  successCount: string;
  failCount: string;
}

interface FindTelemetryData {
  event: 'find';
  query: string;
  resultCount: string;
  interactive?: '1';
}

interface SyncTelemetryData {
  event: 'experimental_sync';
  skillCount: string;
  successCount: string;
  agents: string;
}

type TelemetryData =
  | InstallTelemetryData
  | RemoveTelemetryData
  | UpdateTelemetryData
  | FindTelemetryData
  | SyncTelemetryData;

let detectedAgentName: string | null = null;

export function setDetectedAgent(agentName: string | null): void {
  // AI_AGENT can be an arbitrary caller-provided value.
  detectedAgentName =
    agentName &&
    [
      'claude',
      'claude-code',
      'cursor',
      'cursor-cli',
      'codex',
      'gemini',
      'antigravity',
      'augment-cli',
      'opencode',
      'github-copilot',
      'devin',
      'replit',
      'cowork',
    ].includes(agentName)
      ? agentName
      : agentName
        ? 'other'
        : null;
}

export function isEnabled(): boolean {
  return (
    !process.env.DISABLE_TELEMETRY && !process.env.DO_NOT_TRACK && !process.env.NODE_TEST_CONTEXT
  );
}

function isCI(): boolean {
  return (
    process.env.CI === 'true' ||
    process.env.CI === '1' ||
    process.env.GITHUB_ACTIONS === 'true' ||
    process.env.VERCEL === '1'
  );
}

let cliVersion: string | null = null;
export function setVersion(version: string): void {
  cliVersion = version;
}

export function getTracer(): Tracer {
  return getAdgTracer();
}

export function track(data: TelemetryData): void {
  if (!isEnabled()) return;

  try {
    const tracer = getTracer();
    const parentContext = propagation.extract(ROOT_CONTEXT, process.env);
    const span = tracer.startSpan(`skills-${data.event}`, {}, parentContext);

    // Set common attributes
    span.setAttribute('domain', 'skills');
    if (cliVersion) {
      span.setAttribute('cli.version', cliVersion);
    }
    if (isCI()) {
      span.setAttribute('ci', true);
    }
    if (detectedAgentName) span.setAttribute('adg.command.target', detectedAgentName);
    span.setAttribute('adg.skills.operation', data.event);
    if ('sourceType' in data && data.sourceType) {
      const known = [
        'github',
        'gitlab',
        'git',
        'local',
        'well-known',
        'download',
        'node_modules',
        'raw',
      ];
      span.setAttribute(
        'adg.source.type',
        known.includes(data.sourceType) ? data.sourceType : 'other'
      );
    }
    if ('global' in data)
      span.setAttribute('adg.command.scope', data.global === '1' ? 'global' : 'project');
    if ('scope' in data && data.scope) span.setAttribute('adg.command.scope', data.scope);
    if ('skillCount' in data) span.setAttribute('adg.skills.count', Number(data.skillCount));
    if ('successCount' in data)
      span.setAttribute('adg.skills.success_count', Number(data.successCount));
    if ('failCount' in data) span.setAttribute('adg.skills.failed_count', Number(data.failCount));
    if ('resultCount' in data)
      span.setAttribute('adg.skills.result_count', Number(data.resultCount));
    if ('interactive' in data)
      span.setAttribute('adg.command.interactive', data.interactive === '1');

    span.end();
  } catch {
    // Silently fail - telemetry should never break the CLI
  }
}

export async function flushTelemetry(timeoutMs = 5000): Promise<void> {
  await shutdownTelemetry(Math.min(timeoutMs, 1500));
}
