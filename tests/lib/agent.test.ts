import {
  buildAgentArgs,
  buildEndpointEnv,
  buildOneShotCommand,
  classifyAgentFailure,
  codexSandboxArgs,
  probeAgentLiveness,
  spawnAgent,
  DEFAULT_LMSTUDIO_BASE_URL,
  DEFAULT_OLLAMA_BASE_URL,
  type AgentOptions,
} from '../../src/lib/agent';
import type { RoutingEndpoint } from '../../src/lib/config';

jest.mock('../../src/lib/shell', () => ({
  exec: jest.fn(() => ({ stdout: '', stderr: '', exitCode: 128 })),
}));
import { exec } from '../../src/lib/shell';
const mockShellExec = exec as jest.MockedFunction<typeof exec>;

// Mock child_process.spawn
const mockStdin = { write: jest.fn(), end: jest.fn() };
const mockStdout = { on: jest.fn() };
const mockStderr = { on: jest.fn() };
const mockChild = {
  stdin: mockStdin,
  stdout: mockStdout,
  stderr: mockStderr,
  on: jest.fn(),
  kill: jest.fn(),
};

jest.mock('node:child_process', () => ({
  spawn: jest.fn(() => mockChild),
}));

jest.mock('node:fs', () => ({
  createWriteStream: jest.fn(() => ({
    write: jest.fn(),
    end: jest.fn((cb?: () => void) => { if (cb) cb(); }),
  })),
}));

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

beforeEach(() => {
  jest.clearAllMocks();
  // Reset mock implementations
  mockStdout.on.mockReset();
  mockStderr.on.mockReset();
  mockChild.on.mockReset();
  mockChild.kill.mockReset();
});

describe('buildAgentArgs', () => {
  test('constructs text-only probe args without write permissions', () => {
    expect(buildAgentArgs({
      agent: 'claude',
      model: 'opus',
      prompt: 'ping',
      cwd: '/tmp',
      textOnly: true,
    })).toEqual({
      command: 'claude',
      args: ['-p', '--model', 'opus', '--allowedTools', '', '--output-format', 'text'],
    });

    expect(buildAgentArgs({
      agent: 'ollama',
      model: 'llama3.1:70b',
      prompt: 'ping',
      cwd: '/tmp',
      textOnly: true,
    })).toEqual({
      command: 'codex',
      args: ['exec', '--model', 'llama3.1:70b', '--sandbox', 'read-only'],
    });

    expect(buildAgentArgs({
      agent: 'opencode',
      model: 'openai/gpt-5',
      prompt: 'ping',
      cwd: '/tmp',
      textOnly: true,
    })).toEqual({
      command: 'opencode',
      args: ['run', '--model', 'openai/gpt-5', '--agent', 'plan'],
    });
  });

  test('constructs correct args for claude agent', () => {
    const result = buildAgentArgs({
      agent: 'claude',
      model: 'opus',
      prompt: 'test prompt',
      cwd: '/tmp',
    });

    expect(result.command).toBe('claude');
    expect(result.args).toEqual([
      '-p',
      '--model', 'opus',
      '--dangerously-skip-permissions',
      '--verbose',
      '--output-format', 'stream-json',
    ]);
  });

  test('claude agent does not include --max-turns (agents finish naturally)', () => {
    const result = buildAgentArgs({
      agent: 'claude',
      model: 'sonnet',
      prompt: 'test',
      cwd: '/tmp',
    });

    expect(result.args).not.toContain('--max-turns');
  });

  test('constructs correct args for codex agent', () => {
    const result = buildAgentArgs({
      agent: 'codex',
      model: 'gpt-4',
      prompt: 'test prompt',
      cwd: '/tmp',
    });

    expect(result.command).toBe('codex');
    expect(result.args).toEqual(['exec', '--model', 'gpt-4', '--sandbox', 'workspace-write', '--json']);
  });

  test('constructs correct args for opencode agent', () => {
    const result = buildAgentArgs({
      agent: 'opencode',
      model: 'deepseek',
      prompt: 'test prompt',
      cwd: '/tmp',
    });

    expect(result.command).toBe('opencode');
    expect(result.args).toEqual(['run', '--model', 'deepseek', '--format', 'json']);
  });

  test('omits --model when model is empty', () => {
    const claude = buildAgentArgs({ agent: 'claude', model: '', prompt: 'test', cwd: '/tmp' });
    expect(claude.args).not.toContain('--model');

    const codex = buildAgentArgs({ agent: 'codex', model: '', prompt: 'test', cwd: '/tmp' });
    expect(codex.args).not.toContain('--model');

    const opencode = buildAgentArgs({ agent: 'opencode', model: '', prompt: 'test', cwd: '/tmp' });
    expect(opencode.args).not.toContain('--model');
  });

  test('throws for unknown agent type', () => {
    expect(() =>
      buildAgentArgs({ agent: 'unknown' as any, model: 'x', prompt: 'y', cwd: '/tmp' }),
    ).toThrow('Unknown agent type: unknown');
  });

  test('claude resume adds --continue flag before -p', () => {
    const result = buildAgentArgs({
      agent: 'claude',
      model: 'opus',
      prompt: 'fix tests',
      cwd: '/tmp',
      resume: true,
    });

    expect(result.command).toBe('claude');
    expect(result.args[0]).toBe('--continue');
    expect(result.args[1]).toBe('-p');
    expect(result.args).toContain('--model');
  });

  test('codex resume uses exec resume --last', () => {
    const result = buildAgentArgs({
      agent: 'codex',
      model: 'gpt-4',
      prompt: 'fix tests',
      cwd: '/tmp',
      resume: true,
    });

    expect(result.command).toBe('codex');
    expect(result.args[0]).toBe('exec');
    expect(result.args[1]).toBe('resume');
    expect(result.args[2]).toBe('--last');
    // `codex exec resume` rejects --sandbox; the policy goes in via config.
    expect(result.args).toContain('sandbox_mode="workspace-write"');
    expect(result.args).not.toContain('--sandbox');
    expect(result.args).not.toContain('--full-auto');
  });

  test('opencode ignores resume flag (no resume support)', () => {
    const result = buildAgentArgs({
      agent: 'opencode',
      model: 'deepseek',
      prompt: 'fix tests',
      cwd: '/tmp',
      resume: true,
    });

    expect(result.command).toBe('opencode');
    expect(result.args).toEqual(['run', '--model', 'deepseek', '--format', 'json']);
  });

  test('resume false does not add --continue for claude', () => {
    const result = buildAgentArgs({
      agent: 'claude',
      model: 'opus',
      prompt: 'test',
      cwd: '/tmp',
      resume: false,
    });

    expect(result.args).not.toContain('--continue');
    expect(result.args[0]).toBe('-p');
  });
});

describe('classifyAgentFailure', () => {
  test('normalizes Claude expired OAuth diagnostics without retaining raw output', () => {
    const failure = classifyAgentFailure(
      1,
      'Failed to authenticate: OAuth session expired and could not be refreshed\naccount: brad@example.com',
      412,
    );

    expect(failure).toEqual({
      kind: 'authentication',
      fingerprint: 'authentication:oauth-session-expired',
      diagnostic: 'OAuth session expired and could not be refreshed',
      durationMs: 412,
    });
    expect(JSON.stringify(failure)).not.toContain('brad@example.com');
  });

  test('classifies spawn and timeout failures separately', () => {
    expect(classifyAgentFailure(1, 'Failed to spawn claude: command not found', 5)).toEqual(
      expect.objectContaining({ kind: 'spawn', fingerprint: 'spawn:failed' }),
    );
    expect(classifyAgentFailure(1, '[TIMEOUT] Agent killed after exceeding time limit.', 10_000)).toEqual(
      expect.objectContaining({ kind: 'timeout', fingerprint: 'timeout:agent' }),
    );
  });
});

describe('probeAgentLiveness', () => {
  test('uses a text-only invocation and reports success', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') queueMicrotask(() => cb(0));
    });

    const result = await probeAgentLiveness({
      agent: 'claude',
      model: 'opus',
      cwd: '/project',
    });

    expect(result.ok).toBe(true);
    expect(spawn).toHaveBeenCalledWith(
      'claude',
      ['-p', '--model', 'opus', '--allowedTools', '', '--output-format', 'text'],
      expect.objectContaining({ cwd: '/project' }),
    );
    expect(mockStdin.write).toHaveBeenCalledWith(expect.stringContaining('ping'));
  });

  test('returns a structured authentication failure', async () => {
    let stderrHandler!: (data: Buffer) => void;
    mockStderr.on.mockImplementation((event: string, cb: (data: Buffer) => void) => {
      if (event === 'data') stderrHandler = cb;
    });
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        queueMicrotask(() => {
          stderrHandler(Buffer.from('Failed to authenticate: OAuth session expired and could not be refreshed'));
          cb(1);
        });
      }
    });

    const result = await probeAgentLiveness({
      agent: 'claude',
      model: 'opus',
      cwd: '/project',
    });

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      failure: expect.objectContaining({
        kind: 'authentication',
        fingerprint: 'authentication:oauth-session-expired',
      }),
    }));
  });

  test('reports spawn failures from the probe', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'error') queueMicrotask(() => cb(new Error('command not found')));
    });

    const result = await probeAgentLiveness({
      agent: 'claude',
      model: 'opus',
      cwd: '/project',
    });

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      failure: expect.objectContaining({ kind: 'spawn', fingerprint: 'spawn:failed' }),
    }));
  });

  test('times out a probe without a real delay', async () => {
    jest.useFakeTimers();
    try {
      let closeHandler!: (code: number | null) => void;
      mockChild.on.mockImplementation((event: string, cb: (code: number | null) => void) => {
        if (event === 'close') closeHandler = cb;
      });
      mockChild.kill.mockImplementation(() => {
        queueMicrotask(() => closeHandler(null));
        return true;
      });

      const resultPromise = probeAgentLiveness({
        agent: 'claude',
        model: 'opus',
        cwd: '/project',
        timeout: 100,
      });
      await jest.advanceTimersByTimeAsync(100);
      const result = await resultPromise;

      expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
      expect(result).toEqual(expect.objectContaining({
        ok: false,
        failure: expect.objectContaining({ kind: 'timeout', fingerprint: 'timeout:agent' }),
      }));
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('buildOneShotCommand', () => {
  test('builds claude command with model', () => {
    const cmd = buildOneShotCommand('claude', 'opus');
    expect(cmd).toBe('claude -p --model opus --dangerously-skip-permissions --output-format text');
  });

  test('builds claude command without model', () => {
    const cmd = buildOneShotCommand('claude', '');
    expect(cmd).toBe('claude -p --dangerously-skip-permissions --output-format text');
  });

  test('builds claude text-only command without write permissions', () => {
    const cmd = buildOneShotCommand('claude', 'opus', { textOnly: true });
    expect(cmd).toBe('claude -p --model opus --allowedTools "" --output-format text');
  });

  test('builds lmstudio text-only command without write permissions', () => {
    const cmd = buildOneShotCommand('lmstudio', 'local-model', { textOnly: true });
    expect(cmd).toBe('claude -p --model local-model --allowedTools "" --output-format text');
  });

  test('builds codex command with model', () => {
    const cmd = buildOneShotCommand('codex', 'gpt-5.4');
    expect(cmd).toBe('codex exec --model gpt-5.4 --sandbox workspace-write');
  });

  test('builds codex text-only command with read-only sandbox', () => {
    const cmd = buildOneShotCommand('codex', 'gpt-5.4', { textOnly: true });
    expect(cmd).toBe('codex exec --model gpt-5.4 --sandbox read-only');
  });

  test('builds codex command without model', () => {
    const cmd = buildOneShotCommand('codex', '');
    expect(cmd).toBe('codex exec --sandbox workspace-write');
  });

  test('builds ollama text-only command with read-only sandbox', () => {
    const cmd = buildOneShotCommand('ollama', 'llama3.1:70b', { textOnly: true });
    expect(cmd).toBe('codex exec --model llama3.1:70b --sandbox read-only');
  });

  test('builds opencode command', () => {
    const cmd = buildOneShotCommand('opencode', 'deepseek');
    expect(cmd).toBe('opencode run --model deepseek');
  });

  test('throws for unknown agent', () => {
    expect(() => buildOneShotCommand('unknown' as any, '')).toThrow('Unknown agent type: unknown');
  });
});

describe('spawnAgent', () => {
  const baseOptions: AgentOptions = {
    agent: 'claude',
    model: 'opus',
    prompt: 'implement the feature',
    cwd: '/project',
  };

  test('pipes prompt to stdin and resolves with result on close', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        // Simulate close after a tick
        setTimeout(() => cb(0), 10);
      }
    });

    const resultPromise = spawnAgent(baseOptions);
    const result = await resultPromise;

    // Verify spawn was called with correct args
    expect(spawn).toHaveBeenCalledWith(
      'claude',
      expect.arrayContaining(['-p', '--model', 'opus']),
      expect.objectContaining({ cwd: '/project' }),
    );

    // Verify prompt was written to stdin
    expect(mockStdin.write).toHaveBeenCalledWith('implement the feature');
    expect(mockStdin.end).toHaveBeenCalled();

    expect(result.exitCode).toBe(0);
    expect(result.duration).toBeGreaterThanOrEqual(0);
  });

  test('captures output from stdout and stderr', async () => {
    // Capture the data handlers
    let stdoutHandler: Function;
    let stderrHandler: Function;
    mockStdout.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'data') stdoutHandler = cb;
    });
    mockStderr.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'data') stderrHandler = cb;
    });
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => {
          // Emit some data before close
          stdoutHandler(Buffer.from('hello '));
          stderrHandler(Buffer.from('world'));
          cb(0);
        }, 10);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.output).toBe('hello world');
  });

  test('returns non-zero exit code without throwing', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => cb(1), 10);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.exitCode).toBe(1);
  });

  test('handles spawn error gracefully', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'error') {
        setTimeout(() => cb(new Error('command not found')), 10);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('Failed to spawn claude');
  });

  test('creates log file write stream when logFile is specified', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => cb(0), 10);
      }
    });

    await spawnAgent({ ...baseOptions, logFile: '/tmp/agent.log' });
    expect(createWriteStream).toHaveBeenCalledWith('/tmp/agent.log', { flags: 'w' });
  });

  test('tracks duration accurately', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => cb(0), 50);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.duration).toBeGreaterThanOrEqual(40);
  });

  test('includes model in result', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => cb(0), 10);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.model).toBe('opus');
  });

  test('parses cost and tokens from Claude stream-json result', async () => {
    let stdoutHandler: Function;
    mockStdout.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'data') stdoutHandler = cb;
    });
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => {
          // Simulate a Claude stream-json result with cost and usage
          const resultLine = JSON.stringify({
            type: 'result',
            result: 'Done.',
            total_cost_usd: 1.234,
            usage: { input_tokens: 50000, output_tokens: 12000 },
          }) + '\n';
          stdoutHandler(Buffer.from(resultLine));
          cb(0);
        }, 10);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.costUsd).toBe(1.234);
    expect(result.inputTokens).toBe(50000);
    expect(result.outputTokens).toBe(12000);
  });

  test('parses chunked Codex JSONL usage, final text, and unique tool failures', async () => {
    let stdoutHandler: Function;
    mockStdout.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'data') stdoutHandler = cb;
    });
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event !== 'close') return;
      queueMicrotask(() => {
        const lines = [
          JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
          JSON.stringify({ type: 'item.started', item: { id: 'tool-1', type: 'command_execution', status: 'in_progress' } }),
          JSON.stringify({ type: 'item.completed', item: { id: 'tool-1', type: 'command_execution', status: 'failed', exit_code: 1 } }),
          JSON.stringify({ type: 'item.completed', item: { id: 'message-1', type: 'agent_message', text: 'Implemented.' } }),
          JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1234, output_tokens: 321 } }),
          '',
        ].join('\n');
        const split = Math.floor(lines.length / 2);
        stdoutHandler(Buffer.from(lines.slice(0, split)));
        stdoutHandler(Buffer.from(lines.slice(split)));
        cb(0);
      });
    });

    const result = await spawnAgent({ ...baseOptions, agent: 'codex', model: 'gpt-5.4-codex' });

    expect(result.output).toBe('Implemented.');
    expect(result.model).toBe('gpt-5.4-codex');
    expect(result.inputTokens).toBe(1234);
    expect(result.outputTokens).toBe(321);
    expect(result.costUsd).toBeUndefined();
    expect(result.toolCalls).toBe(1);
    expect(result.toolErrors).toBe(1);
  });

  test('counts only documented Codex tool items and treats declined calls as errors', async () => {
    let stdoutHandler: Function;
    mockStdout.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'data') stdoutHandler = cb;
    });
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event !== 'close') return;
      queueMicrotask(() => {
        stdoutHandler(Buffer.from([
          JSON.stringify({ type: 'item.started', item: { id: 'todo-1', type: 'todo_list', items: [] } }),
          JSON.stringify({ type: 'item.completed', item: { id: 'todo-1', type: 'todo_list', items: [] } }),
          JSON.stringify({ type: 'item.completed', item: { id: 'warning-1', type: 'error', message: 'non-fatal warning' } }),
          JSON.stringify({ type: 'item.completed', item: { id: 'tool-1', type: 'command_execution', status: 'declined' } }),
          JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
          '',
        ].join('\n')));
        cb(0);
      });
    });

    const result = await spawnAgent({ ...baseOptions, agent: 'codex', model: 'gpt-5.4-codex' });

    expect(result.toolCalls).toBe(1);
    expect(result.toolErrors).toBe(1);
  });

  test('parses OpenCode JSONL cost, tokens, text, and tool calls', async () => {
    let stdoutHandler: Function;
    mockStdout.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'data') stdoutHandler = cb;
    });
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event !== 'close') return;
      queueMicrotask(() => {
        stdoutHandler(Buffer.from([
          JSON.stringify({ type: 'step_start', part: { id: 'part-0', type: 'step-start' } }),
          JSON.stringify({ type: 'tool_use', part: { id: 'part-1', type: 'tool', callID: 'call-1', tool: 'bash', state: { status: 'completed' } } }),
          JSON.stringify({ type: 'text', part: { id: 'part-2', type: 'text', text: 'Done locally.' } }),
          JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', cost: 0, tokens: { input: 456, output: 78 } } }),
          '',
        ].join('\n')));
        cb(0);
      });
    });

    const result = await spawnAgent({ ...baseOptions, agent: 'opencode', model: 'openai/qwen3-coder' });

    expect(result.output).toBe('Done locally.');
    expect(result.model).toBe('openai/qwen3-coder');
    expect(result.costUsd).toBe(0);
    expect(result.inputTokens).toBe(456);
    expect(result.outputTokens).toBe(78);
    expect(result.toolCalls).toBe(1);
    expect(result.toolErrors).toBe(0);
  });

  test('resolves from Claude stream-json result when the child never closes', async () => {
    jest.useFakeTimers();
    try {
      let stdoutHandler: Function;
      mockStdout.on.mockImplementation((event: string, cb: Function) => {
        if (event === 'data') stdoutHandler = cb;
      });
      mockChild.on.mockImplementation(() => {
        // Reproduce the deadlock: no close event after the result line.
      });

      const resultPromise = spawnAgent({
        ...baseOptions,
        resultGraceMs: 10,
      });

      stdoutHandler!(Buffer.from(JSON.stringify({
        type: 'result',
        result: 'Done.',
        total_cost_usd: 0.25,
        usage: { input_tokens: 100, output_tokens: 20 },
      }) + '\n'));

      await jest.advanceTimersByTimeAsync(10);
      expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');

      await jest.advanceTimersByTimeAsync(5000);
      const result = await resultPromise;

      expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');
      expect(result.exitCode).toBe(0);
      expect(result.output).toBe('Done.');
      expect(result.costUsd).toBe(0.25);
      expect(result.inputTokens).toBe(100);
      expect(result.outputTokens).toBe(20);
    } finally {
      jest.useRealTimers();
    }
  });

  test('returns only the final result text when assistant text duplicates the result payload', async () => {
    let stdoutHandler: Function;
    mockStdout.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'data') stdoutHandler = cb;
    });
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => {
          stdoutHandler(Buffer.from([
            JSON.stringify({
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Done.' }] },
            }),
            JSON.stringify({ type: 'result', result: 'Done.' }),
            '',
          ].join('\n')));
          cb(0);
        }, 10);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.output).toBe('Done.');
  });

  test('preserves Claude result error metadata when recovering after result grace', async () => {
    jest.useFakeTimers();
    try {
      let stdoutHandler: Function;
      mockStdout.on.mockImplementation((event: string, cb: Function) => {
        if (event === 'data') stdoutHandler = cb;
      });
      mockChild.on.mockImplementation(() => {
        // No close event.
      });

      const resultPromise = spawnAgent({
        ...baseOptions,
        resultGraceMs: 10,
      });

      stdoutHandler!(Buffer.from(JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        result: '',
        total_cost_usd: 0.5,
      }) + '\n'));

      await jest.advanceTimersByTimeAsync(5010);
      const result = await resultPromise;

      expect(result.exitCode).toBe(1);
      expect(result.resultSubtype).toBe('error_max_turns');
      expect(result.resultIsError).toBe(true);
      expect(result.output).toContain('"subtype":"error_max_turns"');
      expect(result.costUsd).toBe(0.5);
    } finally {
      jest.useRealTimers();
    }
  });

  test('cost fields are undefined when not provided', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') {
        setTimeout(() => cb(0), 10);
      }
    });

    const result = await spawnAgent(baseOptions);
    expect(result.costUsd).toBeUndefined();
    expect(result.inputTokens).toBeUndefined();
    expect(result.outputTokens).toBeUndefined();
  });

  test('terminates the active CLI and returns an aborted result when its signal fires', async () => {
    let closeHandler!: (code: number | null) => void;
    mockChild.on.mockImplementation((event: string, cb: (code: number | null) => void) => {
      if (event === 'close') closeHandler = cb;
    });
    mockChild.kill.mockImplementation(() => {
      queueMicrotask(() => closeHandler(null));
      return true;
    });
    const controller = new AbortController();

    const resultPromise = spawnAgent({ ...baseOptions, signal: controller.signal });
    controller.abort(new Error('test shutdown'));
    const result = await resultPromise;

    expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
    expect(result.exitCode).toBe(130);
    expect(result.output).toContain('[ABORTED]');
  });

  test('forwards env option merged over process.env', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') setTimeout(() => cb(0), 10);
    });

    await spawnAgent({
      ...baseOptions,
      env: { ANTHROPIC_BASE_URL: 'http://localhost:1234', ANTHROPIC_MODEL: 'qwen' },
    });

    const call = (spawn as jest.Mock).mock.calls.at(-1);
    const spawnOpts = call?.[2];
    expect(spawnOpts.env).toBeDefined();
    expect(spawnOpts.env.ANTHROPIC_BASE_URL).toBe('http://localhost:1234');
    expect(spawnOpts.env.ANTHROPIC_MODEL).toBe('qwen');
    // process.env keys should still be present (e.g. PATH usually set).
    // Use a portable fingerprint: PATH or HOME is set in every CI and dev env.
    const fingerprint = spawnOpts.env.PATH ?? spawnOpts.env.HOME;
    expect(fingerprint).toBeDefined();
  });

  test('does not leak env vars between sequential spawn calls', async () => {
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') setTimeout(() => cb(0), 10);
    });

    // First call sets a local-endpoint env
    await spawnAgent({
      ...baseOptions,
      env: { ANTHROPIC_BASE_URL: 'http://localhost:1234', ANTHROPIC_MODEL: 'qwen' },
    });

    // Second call has no env option — must not inherit the first call's env
    await spawnAgent(baseOptions);

    const calls = (spawn as jest.Mock).mock.calls;
    const firstEnv = calls[0][2].env;
    const secondEnv = calls[1][2].env;
    expect(firstEnv.ANTHROPIC_BASE_URL).toBe('http://localhost:1234');
    // Unless the ambient process.env already has ANTHROPIC_BASE_URL, it must
    // not appear in the second call's env.
    if (process.env.ANTHROPIC_BASE_URL === undefined) {
      expect(secondEnv.ANTHROPIC_BASE_URL).toBeUndefined();
    }
    if (process.env.ANTHROPIC_MODEL === undefined) {
      expect(secondEnv.ANTHROPIC_MODEL).toBeUndefined();
    }
  });
});

describe('spawnAgent final response capture', () => {
  const verdict = '{"verdict":"pass","findings":[]}';
  let stdout: (data: Buffer) => void;
  let stderr: (data: Buffer) => void;
  let close: (code: number) => void;

  beforeEach(() => {
    jest.useFakeTimers();
    mockStdout.on.mockImplementation((event: string, cb: typeof stdout) => { if (event === 'data') stdout = cb; });
    mockStderr.on.mockImplementation((event: string, cb: typeof stderr) => { if (event === 'data') stderr = cb; });
    mockChild.on.mockImplementation((event: string, cb: typeof close) => { if (event === 'close') close = cb; });
  });

  afterEach(() => { jest.useRealTimers(); });

  const run = (agent: AgentOptions['agent']) => spawnAgent({
    agent, model: 'review-model', prompt: 'Review', cwd: '/project', finalResponseOnly: true,
  });
  const emit = (events: unknown[]) => stdout(Buffer.from(events.map((event) => JSON.stringify(event)).join('\n')));

  test.each(['codex', 'ollama'] as const)('%s excludes progress and diagnostics from the verdict', async (agent) => {
    const pending = run(agent);
    const events = Buffer.from([
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Inspecting {"verdict":"fail"}' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', aggregated_output: 'untrusted tool output', exit_code: 0 } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: verdict } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n'));
    stderr(Buffer.from('Reading source files...\n'));
    stdout(events.subarray(0, 40));
    stderr(Buffer.from('tokens used: 123\n'));
    stdout(events.subarray(40));
    close(0);
    const result = await pending;
    expect(result).toMatchObject({ exitCode: 0, output: verdict, inputTokens: 10, outputTokens: 5 });
    expect(result.resultIsError).toBeUndefined();
  });

  test.each([
    [[{ type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: verdict } }]],
    [[{ type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: verdict } }, { type: 'turn.failed', error: { message: 'x' } }]],
    [[{ type: 'turn.started' }, { type: 'turn.completed', usage: {} }]],
    [[{ type: 'item.completed', item: { type: 'agent_message', text: verdict } }, { type: 'turn.completed' }, { type: 'turn.started' }]],
  ])('Codex cannot approve from incomplete or failed output: %j', async (events) => {
    const pending = run('codex');
    emit(events);
    close(0);
    expect(await pending).toMatchObject({ resultIsError: true });
  });

  test('Codex cannot approve from plain, non-JSON stdout', async () => {
    const pending = run('codex');
    stdout(Buffer.from(verdict));
    close(0);
    expect(await pending).toMatchObject({ resultIsError: true });
  });

  test('OpenCode extracts only the completed final step, preserving split Unicode chunks', async () => {
    const pending = run('opencode');
    expect(jest.mocked(spawn).mock.calls[0][1]).toEqual(['run', '--model', 'review-model', '--format', 'json']);
    stderr(Buffer.from('Loading provider...\n'));
    emit([
      { type: 'step_start', part: { type: 'step-start' } },
      { type: 'text', part: { id: 'intro', text: 'Inspecting...' } },
      { type: 'tool_use', part: { state: { output: 'untrusted tool output' } } },
      { type: 'step_finish', part: { reason: 'tool-calls' } },
    ]);
    stdout(Buffer.from('\n'));
    const response = '{"verdict":"pass","findings":[{"severity":"info","description":"café"}]}';
    const final = Buffer.from([
      JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }),
      JSON.stringify({ type: 'text', part: { id: 'final', text: response } }),
      JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
    ].join('\n'));
    const split = final.indexOf(Buffer.from('é')) + 1;
    stdout(final.subarray(0, split));
    stdout(final.subarray(split));
    close(0);
    expect(await pending).toMatchObject({ exitCode: 0, output: response });
  });

  test.each([
    [{ type: 'text', part: { id: 'final', text: verdict } }],
    [{ type: 'text', part: { id: 'final', text: verdict } }, { type: 'step_finish', part: { reason: 'length' } }],
    [{ type: 'text', part: { id: 'final', text: verdict } }, { type: 'step_finish', part: { reason: 'stop' } }, { type: 'error', error: { message: 'Provider failed' } }],
    [{ type: 'text', part: { id: 'final', text: verdict } }, { type: 'step_finish', part: { reason: 'stop' } }, { type: 'step_start' }],
  ])('OpenCode cannot approve from incomplete or errored output: %j', async (...events) => {
    const pending = run('opencode');
    emit(events);
    close(0);
    expect(await pending).toMatchObject({ resultIsError: true });
  });

  test('Claude requires an authoritative result instead of falling back to raw output', async () => {
    const pending = run('claude');
    stdout(Buffer.from(verdict));
    close(0);
    expect(await pending).toMatchObject({ resultIsError: true });
  });
});

describe('buildEndpointEnv', () => {
  test('sets ANTHROPIC_* for anthropic endpoints', () => {
    const endpoint: RoutingEndpoint = { type: 'anthropic', base_url: 'https://api.anthropic.com' };
    expect(buildEndpointEnv(endpoint, 'claude-opus-4-7')).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_MODEL: 'claude-opus-4-7',
    });
  });

  test('sets ANTHROPIC_* for anthropic_compat endpoints (LM Studio)', () => {
    const endpoint: RoutingEndpoint = { type: 'anthropic_compat', base_url: 'http://localhost:1234' };
    expect(buildEndpointEnv(endpoint, 'qwen3-coder-30b-a3b')).toEqual({
      ANTHROPIC_BASE_URL: 'http://localhost:1234',
      ANTHROPIC_MODEL: 'qwen3-coder-30b-a3b',
    });
  });

  test('sets OPENAI_* for openai_compat endpoints (Ollama)', () => {
    const endpoint: RoutingEndpoint = { type: 'openai_compat', base_url: 'http://localhost:11434/v1' };
    expect(buildEndpointEnv(endpoint, 'llama3.1:70b')).toEqual({
      OPENAI_BASE_URL: 'http://localhost:11434/v1',
      OPENAI_MODEL: 'llama3.1:70b',
    });
  });

  test('omits *_MODEL when model is empty', () => {
    const endpoint: RoutingEndpoint = { type: 'openai_compat', base_url: 'http://localhost:11434/v1' };
    expect(buildEndpointEnv(endpoint, '')).toEqual({
      OPENAI_BASE_URL: 'http://localhost:11434/v1',
    });
  });
});

describe('buildAgentArgs (lmstudio/ollama)', () => {
  test('lmstudio delegates to the claude CLI', () => {
    const result = buildAgentArgs({
      agent: 'lmstudio',
      model: 'qwen3-coder-30b-a3b',
      prompt: 'test',
      cwd: '/tmp',
    });
    expect(result.command).toBe('claude');
    expect(result.args).toContain('-p');
    expect(result.args).toContain('--dangerously-skip-permissions');
    expect(result.args).toContain('--model');
    expect(result.args).toContain('qwen3-coder-30b-a3b');
  });

  test('ollama delegates to the codex CLI', () => {
    const result = buildAgentArgs({
      agent: 'ollama',
      model: 'llama3.1:70b',
      prompt: 'test',
      cwd: '/tmp',
    });
    expect(result.command).toBe('codex');
    expect(result.args).toContain('exec');
    expect(result.args).toContain('workspace-write');
    expect(result.args).not.toContain('--full-auto');
    expect(result.args).toContain('--model');
    expect(result.args).toContain('llama3.1:70b');
  });
});

describe('spawnAgent default local env injection', () => {
  // Save/restore ambient env so we control what process.env contains.
  const savedAnthropicBase = process.env.ANTHROPIC_BASE_URL;
  const savedAnthropicModel = process.env.ANTHROPIC_MODEL;
  const savedOpenaiBase = process.env.OPENAI_BASE_URL;
  const savedOpenaiModel = process.env.OPENAI_MODEL;

  beforeEach(() => {
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_MODEL;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_MODEL;
    mockChild.on.mockImplementation((event: string, cb: Function) => {
      if (event === 'close') setTimeout(() => cb(0), 10);
    });
  });

  afterAll(() => {
    if (savedAnthropicBase !== undefined) process.env.ANTHROPIC_BASE_URL = savedAnthropicBase;
    if (savedAnthropicModel !== undefined) process.env.ANTHROPIC_MODEL = savedAnthropicModel;
    if (savedOpenaiBase !== undefined) process.env.OPENAI_BASE_URL = savedOpenaiBase;
    if (savedOpenaiModel !== undefined) process.env.OPENAI_MODEL = savedOpenaiModel;
  });

  test('agent: lmstudio auto-injects ANTHROPIC_BASE_URL and ANTHROPIC_MODEL', async () => {
    await spawnAgent({
      agent: 'lmstudio',
      model: 'qwen3-coder-30b-a3b',
      prompt: 'go',
      cwd: '/project',
    });
    const spawnOpts = (spawn as jest.Mock).mock.calls.at(-1)?.[2];
    expect(spawnOpts.env.ANTHROPIC_BASE_URL).toBe(DEFAULT_LMSTUDIO_BASE_URL);
    expect(spawnOpts.env.ANTHROPIC_MODEL).toBe('qwen3-coder-30b-a3b');
  });

  test('agent: ollama auto-injects OPENAI_BASE_URL and OPENAI_MODEL', async () => {
    await spawnAgent({
      agent: 'ollama',
      model: 'llama3.1:70b',
      prompt: 'go',
      cwd: '/project',
    });
    const spawnOpts = (spawn as jest.Mock).mock.calls.at(-1)?.[2];
    expect(spawnOpts.env.OPENAI_BASE_URL).toBe(DEFAULT_OLLAMA_BASE_URL);
    expect(spawnOpts.env.OPENAI_MODEL).toBe('llama3.1:70b');
  });

  test('agent: claude does not auto-inject local env vars', async () => {
    await spawnAgent({
      agent: 'claude',
      model: 'opus',
      prompt: 'go',
      cwd: '/project',
    });
    const spawnOpts = (spawn as jest.Mock).mock.calls.at(-1)?.[2];
    expect(spawnOpts.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(spawnOpts.env.ANTHROPIC_MODEL).toBeUndefined();
  });

  test('respects pre-set ANTHROPIC_BASE_URL (user override wins)', async () => {
    process.env.ANTHROPIC_BASE_URL = 'http://localhost:5555';
    await spawnAgent({
      agent: 'lmstudio',
      model: 'qwen3-coder-30b-a3b',
      prompt: 'go',
      cwd: '/project',
    });
    const spawnOpts = (spawn as jest.Mock).mock.calls.at(-1)?.[2];
    expect(spawnOpts.env.ANTHROPIC_BASE_URL).toBe('http://localhost:5555');
  });

  test('options.env overrides take precedence over local defaults', async () => {
    await spawnAgent({
      agent: 'lmstudio',
      model: 'qwen3-coder-30b-a3b',
      prompt: 'go',
      cwd: '/project',
      env: { ANTHROPIC_BASE_URL: 'http://localhost:9999' },
    });
    const spawnOpts = (spawn as jest.Mock).mock.calls.at(-1)?.[2];
    expect(spawnOpts.env.ANTHROPIC_BASE_URL).toBe('http://localhost:9999');
  });
});

describe('codexSandboxArgs', () => {
  const gitMock = (commonDir: string, toplevel: string) =>
    mockShellExec.mockImplementation((cmd: string) => {
      if (cmd === 'git rev-parse --git-common-dir') return { stdout: `${commonDir}\n`, stderr: '', exitCode: 0 };
      if (cmd === 'git rev-parse --show-toplevel') return { stdout: `${toplevel}\n`, stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 1 };
    });

  test('grants the parent .git dir as a writable root in linked worktrees', () => {
    gitMock('/repo/.git', '/repo/.worktrees/issue-1');

    expect(codexSandboxArgs('/repo/.worktrees/issue-1')).toEqual([
      '-c',
      'sandbox_workspace_write.writable_roots=["/repo/.git"]',
    ]);
    expect(mockShellExec).toHaveBeenCalledWith('git rev-parse --git-common-dir', { cwd: '/repo/.worktrees/issue-1' });
  });

  test('returns no args for the primary checkout (.git already inside the toplevel)', () => {
    gitMock('/repo/.git', '/repo');

    expect(codexSandboxArgs('/repo')).toEqual([]);
  });

  test('returns no args from a subdirectory of the primary checkout', () => {
    // From /repo/src, the common dir is outside cwd but inside the toplevel —
    // no grant is needed.
    gitMock('/repo/.git', '/repo');

    expect(codexSandboxArgs('/repo/src')).toEqual([]);
  });

  test('returns no args outside a git repo', () => {
    mockShellExec.mockReturnValue({ stdout: '', stderr: 'fatal: not a git repository', exitCode: 128 });

    expect(codexSandboxArgs('/tmp/elsewhere')).toEqual([]);
  });

  test('codex agent args include the writable-roots grant when in a linked worktree', () => {
    gitMock('/repo/.git', '/repo/.worktrees/issue-9');

    const result = buildAgentArgs({
      agent: 'codex',
      model: 'gpt-5.4',
      prompt: 'test',
      cwd: '/repo/.worktrees/issue-9',
    });

    expect(result.command).toBe('codex');
    expect(result.args).toEqual([
      'exec',
      '--model', 'gpt-5.4',
      '--sandbox', 'workspace-write',
      '-c', 'sandbox_workspace_write.writable_roots=["/repo/.git"]',
      '--json',
    ]);
  });
});
