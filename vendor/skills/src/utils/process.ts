import { SpanKind } from '@opentelemetry/api';
import { annotateSubprocess } from '../../../../src/subprocess.ts';
import { getTracer } from './telemetry.ts';

// Git errors may include authenticated URLs. Record only the process outcome.
export async function observeCommand<T>(
  command: 'git' | 'gh',
  run: (started: (pid?: number) => void) => PromiseLike<T>
): Promise<T> {
  const span = getTracer().startSpan(command, { kind: SpanKind.CLIENT });
  let pid: number | undefined;
  try {
    const value = await run((id) => {
      pid = id;
    });
    annotateSubprocess(span, command, [], { pid, status: 0, signal: null }, false);
    return value;
  } catch (error) {
    const failure = error as { code?: number | string; signal?: NodeJS.Signals };
    const code =
      typeof failure?.code === 'string' && /^E[A-Z]+$/.test(failure.code)
        ? failure.code
        : 'CommandFailed';
    annotateSubprocess(
      span,
      command,
      [],
      {
        pid,
        status: typeof failure?.code === 'number' ? failure.code : null,
        signal: failure?.signal ?? null,
        error: Object.assign(new Error(), { code }),
      },
      false
    );
    throw error;
  } finally {
    span.end();
  }
}
