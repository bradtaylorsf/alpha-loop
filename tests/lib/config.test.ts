import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';

// Must mock before importing
jest.mock('node:child_process', () => ({
  execSync: jest.fn(),
}));

const mockedExecSync = execSync as jest.MockedFunction<typeof execSync>;

import {
  loadConfig,
  detectRepo,
  estimateCost,
  resolveStepConfig,
  resolveRoutingStage,
  selectRoutingProfile,
  getFallbackPolicy,
  DEFAULT_ESCALATION_WINDOW,
  DEFAULT_ESCALATION_ERROR_THRESHOLD,
  DEFAULT_ESCALATION_REVERT_MS,
  DEFAULT_FACTORY_CONFIG,
  getFactoryConfig,
  resolveFactoryPaths,
} from '../../src/lib/config.js';
import type { Config, PipelineConfig } from '../../src/lib/config.js';

let originalCwd: string;
let tempDir: string;

beforeEach(() => {
  originalCwd = process.cwd();
  tempDir = mkdtempSync(join(tmpdir(), 'alpha-loop-test-'));
  process.chdir(tempDir);
  // Reset env vars that could interfere
  // Clear all env vars that map to config keys
  for (const key of [
    'REPO', 'MODEL', 'PROJECT', 'AGENT', 'DRY_RUN',
    'REVIEW_MODEL', 'POLL_INTERVAL', 'BASE_BRANCH', 'LOG_DIR',
    'LABEL_READY', 'MAX_TEST_RETRIES', 'TEST_COMMAND', 'TEST_SCOPE',
    'CHANGED_TEST_COMMAND', 'DEV_COMMAND',
    'SKIP_TESTS', 'SKIP_REVIEW', 'SKIP_INSTALL', 'SKIP_PREFLIGHT',
    'SKIP_VERIFY', 'SKIP_LEARN', 'SKIP_E2E', 'AUTO_MERGE', 'MERGE_TO',
    'AUTO_CLEANUP', 'RUN_FULL', 'SESSION_RETENTION_PAUSED_WORKTREE_DAYS',
    'SESSION_RETENTION_COMPLETED_WORKTREE_DAYS',
  ]) {
    delete process.env[key];
  }
  // Default: no git remote
  mockedExecSync.mockImplementation(() => {
    throw new Error('not a git repo');
  });
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(tempDir, { recursive: true, force: true });
});

describe('detectRepo', () => {
  it('parses HTTPS remote URL', () => {
    mockedExecSync.mockReturnValue('https://github.com/owner/repo.git\n');
    expect(detectRepo()).toBe('owner/repo');
  });

  it('parses SSH remote URL', () => {
    mockedExecSync.mockReturnValue('git@github.com:myorg/my-repo.git\n');
    expect(detectRepo()).toBe('myorg/my-repo');
  });

  it('returns null when not in a git repo', () => {
    mockedExecSync.mockImplementation(() => {
      throw new Error('fatal: not a git repository');
    });
    expect(detectRepo()).toBeNull();
  });

  it('returns null for non-GitHub remotes', () => {
    mockedExecSync.mockReturnValue('https://gitlab.com/owner/repo.git\n');
    expect(detectRepo()).toBeNull();
  });
});

describe('loadConfig', () => {
  it('loads config from .alpha-loop.yaml', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: testowner/testrepo
project: 5
model: sonnet
review_model: haiku
label: todo
base_branch: main
test_command: npm test
test_scope: changed
changed_test_command: pnpm jest --findRelatedTests {files}
`,
    );

    const config = loadConfig();
    expect(config.repo).toBe('testowner/testrepo');
    expect(config.repoOwner).toBe('testowner');
    expect(config.project).toBe(5);
    expect(config.model).toBe('sonnet');
    expect(config.reviewModel).toBe('haiku');
    expect(config.labelReady).toBe('todo');
    expect(config.baseBranch).toBe('main');
    expect(config.testCommand).toBe('npm test');
    expect(config.testScope).toBe('changed');
    expect(config.changedTestCommand).toBe('pnpm jest --findRelatedTests {files}');
  });

  it('disables quick mode when auto_merge is off, at every entry point', () => {
    // The coercion lives in loadConfig (not runCommand) so daemon and queue
    // workers are covered too — they never pass through runCommand.
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
quick: true
auto_merge: false
`,
    );

    const config = loadConfig();
    expect(config.quick).toBe(false);
    expect(config.autoMerge).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('quick: true requires auto_merge: true'));
    warnSpy.mockRestore();
  });

  it('keeps quick mode enabled when auto_merge is on', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
quick: true
auto_merge: true
`,
    );

    const config = loadConfig();
    expect(config.quick).toBe(true);
  });

  it('applies env var overrides over config file', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: fileowner/filerepo
model: opus
max_test_retries: 5
`,
    );

    process.env.MODEL = 'sonnet';

    const config = loadConfig();
    expect(config.repo).toBe('fileowner/filerepo');
    expect(config.model).toBe('sonnet');
    expect(config.maxTestRetries).toBe(5);
  });

  it('returns defaults when no config file exists', () => {
    const config = loadConfig();
    expect(config.agent).toBe('claude');
    expect(config.model).toBe('');
    expect(config.pollInterval).toBe(60);
    expect(config.baseBranch).toBe('master');
    expect(config.labelReady).toBe('ready');
    expect(config.maxTestRetries).toBe(3);
    expect(config.testScope).toBe('full');
    expect(config.changedTestCommand).toBe('');
    expect(config.dryRun).toBe(false);
    expect(config.skipTests).toBe(false);
    expect(config.autoMerge).toBe(true);
    expect(config.mergeGate).toEqual({
      requireChecks: true,
      timeoutSeconds: 900,
      onTimeout: 'block',
    });
    expect(config.autoCleanup).toBe(true);
    expect(config.sessionRetention).toEqual({
      pausedWorktreeDays: 0,
      completedWorktreeDays: 30,
    });
  });

  it('loads merge gate settings from nested config', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `merge_gate:
  require_checks: false
  timeout_seconds: 120
  on_timeout: warn
`,
    );

    const config = loadConfig();

    expect(config.mergeGate).toEqual({
      requireChecks: false,
      timeoutSeconds: 120,
      onTimeout: 'warn',
    });
  });

  it('warns and falls back per field for invalid merge gate settings', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `merge_gate:
  require_checks: yes
  timeout_seconds: 0
  on_timeout: merge-anyway
`,
    );

    const config = loadConfig();

    expect(config.mergeGate).toEqual({
      requireChecks: true,
      timeoutSeconds: 900,
      onTimeout: 'block',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge_gate.require_checks'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge_gate.timeout_seconds'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge_gate.on_timeout'));
    warn.mockRestore();
  });

  it('rejects a merge gate timeout that floors below one second', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `merge_gate:
  timeout_seconds: 0.5
`,
    );

    expect(loadConfig().mergeGate.timeoutSeconds).toBe(900);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge_gate.timeout_seconds'));

    expect(loadConfig({
      mergeGate: { timeoutSeconds: 0.5 } as Config['mergeGate'],
    }).mergeGate.timeoutSeconds).toBe(900);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mergeGate.timeoutSeconds override'));
    warn.mockRestore();
  });

  it('merges partial programmatic merge gate overrides without dropping safe defaults', () => {
    const config = loadConfig({
      mergeGate: { timeoutSeconds: 45 } as Config['mergeGate'],
    });

    expect(config.mergeGate).toEqual({
      requireChecks: true,
      timeoutSeconds: 45,
      onTimeout: 'block',
    });
  });

  it('applies tiered testing environment overrides', () => {
    process.env.TEST_SCOPE = 'changed';
    process.env.CHANGED_TEST_COMMAND = 'pnpm vitest related {files}';

    const config = loadConfig();

    expect(config.testScope).toBe('changed');
    expect(config.changedTestCommand).toBe('pnpm vitest related {files}');
  });

  it('warns and normalizes an invalid test scope to full', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    writeFileSync(join(tempDir, '.alpha-loop.yaml'), 'test_scope: focused\n');

    const config = loadConfig();

    expect(config.testScope).toBe('full');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('test_scope'));
    warn.mockRestore();
  });

  it('loads session retention settings from nested config', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `session_retention:
  paused_worktree_days: 14
  completed_worktree_days: 45
`,
    );

    const config = loadConfig();
    expect(config.sessionRetention).toEqual({
      pausedWorktreeDays: 14,
      completedWorktreeDays: 45,
    });
  });

  it('applies session retention env overrides', () => {
    process.env.SESSION_RETENTION_PAUSED_WORKTREE_DAYS = '7';
    process.env.SESSION_RETENTION_COMPLETED_WORKTREE_DAYS = '21';

    const config = loadConfig();
    expect(config.sessionRetention).toEqual({
      pausedWorktreeDays: 7,
      completedWorktreeDays: 21,
    });
  });

  it('loads hosted daemon mode settings from nested config', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `daemon:
  mode: feedback-only
  triage_interval: 900
  feedback_interval: 30
  run_interval: 120
  health_interval: 300
  idle_sleep: 5
  feedback_poll_command: ./scripts/poll-feedback.sh
  session_retention_days: 30
  lock:
    enabled: false
    stale_after: 600
    path: .alpha-loop/custom-daemon.lock
`,
    );

    const config = loadConfig();
    expect(config.daemon).toEqual({
      mode: 'feedback-only',
      triageIntervalSeconds: 900,
      feedbackIntervalSeconds: 30,
      runIntervalSeconds: 120,
      healthIntervalSeconds: 300,
      idleSleepSeconds: 5,
      feedbackPollCommand: './scripts/poll-feedback.sh',
      sessionRetentionDays: 30,
      lock: {
        enabled: false,
        staleAfterSeconds: 600,
        path: '.alpha-loop/custom-daemon.lock',
      },
    });
  });

  it('loads agent from config file', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
agent: codex
model: gpt-5.4
`,
    );

    const config = loadConfig();
    expect(config.agent).toBe('codex');
    expect(config.model).toBe('gpt-5.4');
  });

  it('accepts agent: lmstudio (single-agent local mode)', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
agent: lmstudio
model: qwen3-coder-30b-a3b
`,
    );

    const config = loadConfig();
    expect(config.agent).toBe('lmstudio');
    expect(config.model).toBe('qwen3-coder-30b-a3b');
  });

  it('accepts agent: ollama (single-agent local mode)', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
agent: ollama
model: llama3.1:70b
`,
    );

    const config = loadConfig();
    expect(config.agent).toBe('ollama');
    expect(config.model).toBe('llama3.1:70b');
  });

  it('rejects unknown agent values with a descriptive error', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
agent: bogus-agent
`,
    );

    expect(() => loadConfig()).toThrow(/Invalid agent: "bogus-agent"/);
    expect(() => loadConfig()).toThrow(/lmstudio, ollama/);
  });

  it('loads agent from AGENT env var', () => {
    process.env.AGENT = 'codex';
    const config = loadConfig();
    expect(config.agent).toBe('codex');
  });

  it('loads project from PROJECT env var', () => {
    process.env.PROJECT = '5';
    const config = loadConfig();
    expect(config.project).toBe(5);
  });

  it('applies CLI overrides with highest priority', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `model: sonnet
`,
    );
    process.env.MODEL = 'haiku';

    const config = loadConfig({ model: 'opus' });
    expect(config.model).toBe('opus');
  });

  it('auto-detects repo from git remote when not in config or env', () => {
    mockedExecSync.mockReturnValue('https://github.com/auto/detected.git\n');

    const config = loadConfig();
    expect(config.repo).toBe('auto/detected');
    expect(config.repoOwner).toBe('auto');
  });

  it('config file takes precedence over auto-detected repo', () => {
    mockedExecSync.mockReturnValue('https://github.com/auto/detected.git\n');
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: explicit/repo
`,
    );

    const config = loadConfig();
    expect(config.repo).toBe('explicit/repo');
  });

  it('includes default pricing table', () => {
    const config = loadConfig();
    expect(config.pricing).toBeDefined();
    expect(config.pricing['claude-opus-4-6']).toEqual({ input: 15.0, output: 75.0 });
    expect(config.pricing['claude-sonnet-4-6']).toEqual({ input: 3.0, output: 15.0 });
    expect(config.pricing['claude-haiku-4-5']).toEqual({ input: 0.80, output: 4.0 });
  });

  it('loads pricing from YAML config', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
pricing:
  custom-model:
    input: 5.0
    output: 25.0
`,
    );

    const config = loadConfig();
    expect(config.pricing['custom-model']).toEqual({ input: 5.0, output: 25.0 });
    // Defaults are still present (merged)
    expect(config.pricing['claude-opus-4-6']).toEqual({ input: 15.0, output: 75.0 });
  });

  it('YAML pricing overrides defaults for same model', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
pricing:
  claude-opus-4-6:
    input: 20.0
    output: 100.0
`,
    );

    const config = loadConfig();
    expect(config.pricing['claude-opus-4-6']).toEqual({ input: 20.0, output: 100.0 });
  });

  it('includes expanded default pricing table', () => {
    const config = loadConfig();
    expect(config.pricing['gpt-4o']).toEqual({ input: 2.50, output: 10.0 });
    expect(config.pricing['gpt-4o-mini']).toEqual({ input: 0.15, output: 0.60 });
    expect(config.pricing['deepseek-v3']).toEqual({ input: 0.27, output: 1.10 });
    expect(config.pricing['gemini-2.5-flash']).toEqual({ input: 0.15, output: 0.60 });
  });

  it('loads pipeline config from YAML', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
pipeline:
  plan:
    agent: claude
    model: claude-haiku-4-5
  implement:
    model: claude-sonnet-4-6
  review:
    model: claude-haiku-4-5
`,
    );

    const config = loadConfig();
    expect(config.pipeline.plan).toEqual({ agent: 'claude', model: 'claude-haiku-4-5' });
    expect(config.pipeline.implement).toEqual({ model: 'claude-sonnet-4-6' });
    expect(config.pipeline.review).toEqual({ model: 'claude-haiku-4-5' });
    expect(config.pipeline.verify).toBeUndefined();
  });

  it('merges pipeline overrides with YAML pipeline', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
pipeline:
  plan:
    model: claude-haiku-4-5
  review:
    model: claude-haiku-4-5
`,
    );

    const config = loadConfig({
      pipeline: {
        plan: { model: 'claude-opus-4-6' },
        implement: { model: 'claude-sonnet-4-6' },
      },
    });
    expect(config.pipeline.plan?.model).toBe('claude-opus-4-6');
    expect(config.pipeline.review?.model).toBe('claude-haiku-4-5');
    expect(config.pipeline.implement?.model).toBe('claude-sonnet-4-6');
  });

  it('defaults pipeline to empty object', () => {
    const config = loadConfig();
    expect(config.pipeline).toEqual({});
  });

  it('ignores invalid pipeline step names in YAML', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
pipeline:
  invalid_step:
    model: claude-haiku-4-5
  plan:
    model: claude-haiku-4-5
`,
    );

    const config = loadConfig();
    expect(config.pipeline.plan).toEqual({ model: 'claude-haiku-4-5' });
    expect((config.pipeline as any).invalid_step).toBeUndefined();
  });

  it('loads lifecycle event destinations from YAML', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
events:
  include_prompt_text: true
  redact:
    - OPENAI_API_KEY
  destinations:
    audit:
      type: log
      events: ['*']
    slack_qa:
      type: webhook
      events: [qa.requested, human_input.requested, session.failed]
      url_env: SLACK_WEBHOOK_URL
      secret_env: ALPHA_LOOP_EVENTS_SECRET
      format: slack
      timeout: 5
      retries: 2
      required: false
    local_script:
      type: command
      events: [session.completed]
      command: ./scripts/on-alpha-loop-event.sh
      stdin: json
      timeout: 60
      required: true
`,
    );

    const config = loadConfig();

    expect(config.events?.includePromptText).toBe(true);
    expect(config.events?.redact).toEqual(['OPENAI_API_KEY']);
    expect(config.events?.destinations.audit).toEqual(expect.objectContaining({
      type: 'log',
      events: ['*'],
      format: 'json',
    }));
    expect(config.events?.destinations.slack_qa).toEqual(expect.objectContaining({
      type: 'webhook',
      events: ['qa.requested', 'human_input.requested', 'session.failed'],
      urlEnv: 'SLACK_WEBHOOK_URL',
      secretEnv: 'ALPHA_LOOP_EVENTS_SECRET',
      format: 'slack',
      timeout: 5,
      retries: 2,
      required: false,
    }));
    expect(config.events?.destinations.local_script).toEqual(expect.objectContaining({
      type: 'command',
      command: './scripts/on-alpha-loop-event.sh',
      stdin: 'json',
      timeout: 60,
      required: true,
    }));
  });

  it('accepts all factory lifecycle destination filters', () => {
    const names = ['factory.question.asked', 'factory.pr.shipped', 'factory.worker.failed', 'factory.stopped'];
    writeFileSync(join(tempDir, '.alpha-loop.yaml'), `repo: owner/repo
events:
  destinations:
    factory:
      type: log
      events: [${names.join(', ')}]
`);

    expect(loadConfig().events?.destinations.factory.events).toEqual(names);
  });

  it('loads automation policy guardrails from YAML', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
automation_policy:
  require_labels: [ready]
  block_labels: [do-not-automate, needs-human-input]
  max_active_sessions: 1
  max_paused_sessions: 10
  max_issues_per_session: 1
  max_session_minutes: 90
  max_session_cost_usd: 25.5
  max_issue_cost_usd: 5
  allowed_paths:
    - src/**
    - content/**
  protected_paths:
    - package.json
    - .github/workflows/**
  allowed_commands:
    - pnpm install
    - pnpm test
  require_human_for:
    - auth
    - billing
    - production-deploy
    - dependency-upgrade
    - secrets
`,
    );

    const config = loadConfig();

    expect(config.automationPolicy).toEqual(expect.objectContaining({
      requireLabels: ['ready'],
      blockLabels: ['do-not-automate', 'needs-human-input'],
      maxActiveSessions: 1,
      maxPausedSessions: 10,
      maxIssuesPerSession: 1,
      maxSessionMinutes: 90,
      maxSessionCostUsd: 25.5,
      maxIssueCostUsd: 5,
      allowedPaths: ['src/**', 'content/**'],
      protectedPaths: ['package.json', '.github/workflows/**'],
      allowedCommands: ['pnpm install', 'pnpm test'],
      requireHumanFor: ['auth', 'billing', 'production-deploy', 'dependency-upgrade', 'secrets'],
    }));
  });

  it('loads web app verification profile from YAML', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
web_app:
  setup_command: pnpm install
  build_command: pnpm build
  test_command: pnpm test
  dev_command: pnpm dev
  dev_url: http://localhost:4321
  smoke_test: pnpm build
  screenshots:
    - name: home-desktop
      url: /
      viewport: desktop
    - name: home-mobile
      url: /
      viewport: mobile
      width: 390
      height: 844
  preview:
    command: ./scripts/get-preview-url.sh
    required: false
`,
    );

    const config = loadConfig();

    expect(config.webApp).toEqual(expect.objectContaining({
      setupCommand: 'pnpm install',
      buildCommand: 'pnpm build',
      testCommand: 'pnpm test',
      devCommand: 'pnpm dev',
      devUrl: 'http://localhost:4321',
      smokeTest: 'pnpm build',
      preview: {
        url: '',
        command: './scripts/get-preview-url.sh',
        required: false,
      },
    }));
    expect(config.webApp?.screenshots).toEqual([
      { name: 'home-desktop', url: '/', viewport: 'desktop' },
      { name: 'home-mobile', url: '/', viewport: 'mobile', width: 390, height: 844 },
    ]);
  });

  it('accepts an empty web app profile so package scripts can provide defaults', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
web_app: {}
`,
    );

    const config = loadConfig();

    expect(config.webApp).toEqual(expect.objectContaining({
      buildCommand: '',
      testCommand: '',
      devCommand: '',
      devUrl: '',
      screenshots: [],
      preview: { url: '', command: '', required: false },
    }));
  });

  it('drops invalid lifecycle event destinations and warns', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
events:
  destinations:
    bad_type:
      type: email
    missing_url:
      type: webhook
    good:
      type: webhook
      url_env: EVENTS_URL
      format: discord
      events: [session.started, bogus.event]
`,
    );

    const config = loadConfig();

    expect(config.events?.destinations.bad_type).toBeUndefined();
    expect(config.events?.destinations.missing_url).toBeUndefined();
    expect(config.events?.destinations.good).toEqual(expect.objectContaining({
      type: 'webhook',
      urlEnv: 'EVENTS_URL',
      format: 'discord',
      events: ['session.started'],
    }));
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('resolveStepConfig', () => {
  it('returns top-level agent/model when no pipeline overrides', () => {
    const config = loadConfig({ agent: 'claude', model: 'claude-sonnet-4-6' });
    const resolved = resolveStepConfig(config, 'implement');
    expect(resolved.agent).toBe('claude');
    expect(resolved.model).toBe('claude-sonnet-4-6');
  });

  it('returns pipeline override when set', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
agent: claude
model: claude-sonnet-4-6
pipeline:
  plan:
    model: claude-haiku-4-5
`,
    );
    const config = loadConfig();
    const plan = resolveStepConfig(config, 'plan');
    expect(plan.model).toBe('claude-haiku-4-5');
    expect(plan.agent).toBe('claude');

    const impl = resolveStepConfig(config, 'implement');
    expect(impl.model).toBe('claude-sonnet-4-6');
  });

  it('uses reviewModel as fallback for review step', () => {
    const config = loadConfig({ model: 'claude-sonnet-4-6', reviewModel: 'claude-haiku-4-5' });
    const resolved = resolveStepConfig(config, 'review');
    expect(resolved.model).toBe('claude-haiku-4-5');
  });

  it('pipeline override takes precedence over reviewModel for review', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
model: claude-sonnet-4-6
review_model: claude-haiku-4-5
pipeline:
  review:
    model: claude-opus-4-6
`,
    );
    const config = loadConfig();
    const resolved = resolveStepConfig(config, 'review');
    expect(resolved.model).toBe('claude-opus-4-6');
  });

  it('returns pipeline agent override', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
agent: claude
pipeline:
  implement:
    agent: codex
    model: gpt-4o
`,
    );
    const config = loadConfig();
    const resolved = resolveStepConfig(config, 'implement');
    expect(resolved.agent).toBe('codex');
    expect(resolved.model).toBe('gpt-4o');
  });

  it('does not inherit a top-level model when only the pipeline agent changes', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
agent: claude
model: claude-sonnet-4-6
pipeline:
  implement:
    agent: codex
`,
    );
    const resolved = resolveStepConfig(loadConfig(), 'implement');
    expect(resolved).toEqual({ agent: 'codex', model: '' });
  });
});

describe('estimateCost', () => {
  const pricing = {
    'claude-opus-4-6': { input: 15.0, output: 75.0 },
    'claude-haiku-4-5': { input: 0.80, output: 4.0 },
  };

  it('calculates cost correctly', () => {
    const cost = estimateCost('claude-opus-4-6', 1_000_000, 1_000_000, pricing);
    expect(cost).toBe(90.0); // 15 + 75
  });

  it('returns null for unknown model and warns once per key', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const cost = estimateCost('unknown-model', 10000, 5000, pricing);
    const repeated = estimateCost('unknown-model', 10000, 5000, pricing);
    expect(cost).toBeNull();
    expect(repeated).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('preserves an explicit free price', () => {
    expect(estimateCost('local-free', 10000, 5000, {
      ...pricing,
      'local-free': { input: 0, output: 0 },
    })).toBe(0);
  });

  it('handles zero tokens', () => {
    const cost = estimateCost('claude-opus-4-6', 0, 0, pricing);
    expect(cost).toBe(0);
  });

  it('calculates fractional costs', () => {
    // 10K input tokens at $15/M = $0.15
    // 3K output tokens at $75/M = $0.225
    const cost = estimateCost('claude-opus-4-6', 10000, 3000, pricing);
    expect(cost).toBeCloseTo(0.375, 3);
  });
});

describe('routing config', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('is undefined when no routing key is present', () => {
    writeFileSync(join(tempDir, '.alpha-loop.yaml'), `repo: owner/repo\nagent: claude\nmodel: claude-sonnet-4-6\n`);
    const config = loadConfig();
    expect(config.routing).toBeUndefined();
    // Existing behavior unchanged
    expect(config.agent).toBe('claude');
    expect(resolveStepConfig(config, 'implement').model).toBe('claude-sonnet-4-6');
  });

  it('loads the full hybrid-v1 example shape', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  profile: hybrid-v1
  stages:
    plan:       { model: claude-opus-4-7,      endpoint: anthropic }
    build:      { model: qwen3-coder-30b-a3b,  endpoint: lmstudio_local }
    test_write: { model: qwen3-coder-30b-a3b,  endpoint: lmstudio_local }
    test_exec:  { model: qwen3-coder-30b-a3b,  endpoint: lmstudio_local }
    review:     { model: claude-sonnet-4-6,    endpoint: anthropic }
    summary:    { model: gemma-4-31b,          endpoint: lmstudio_local }
  endpoints:
    anthropic:      { type: anthropic,        base_url: "https://api.anthropic.com" }
    lmstudio_local: { type: anthropic_compat, base_url: "http://localhost:1234" }
    ollama_local:   { type: openai_compat,    base_url: "http://localhost:11434/v1" }
  fallback:
    on_tool_error: escalate
    escalate_to: { model: claude-sonnet-4-6, endpoint: anthropic }
`,
    );
    const config = loadConfig();
    expect(config.routing).toBeDefined();
    expect(config.routing?.profile).toBe('hybrid-v1');
    expect(config.routing?.stages?.plan).toEqual({ model: 'claude-opus-4-7', endpoint: 'anthropic' });
    expect(config.routing?.stages?.build).toEqual({ model: 'qwen3-coder-30b-a3b', endpoint: 'lmstudio_local' });
    expect(config.routing?.stages?.test_write).toEqual({ model: 'qwen3-coder-30b-a3b', endpoint: 'lmstudio_local' });
    expect(config.routing?.stages?.test_exec).toEqual({ model: 'qwen3-coder-30b-a3b', endpoint: 'lmstudio_local' });
    expect(config.routing?.stages?.review).toEqual({ model: 'claude-sonnet-4-6', endpoint: 'anthropic' });
    expect(config.routing?.stages?.summary).toEqual({ model: 'gemma-4-31b', endpoint: 'lmstudio_local' });
    expect(config.routing?.endpoints?.anthropic).toEqual({ type: 'anthropic', base_url: 'https://api.anthropic.com' });
    expect(config.routing?.endpoints?.lmstudio_local).toEqual({ type: 'anthropic_compat', base_url: 'http://localhost:1234' });
    expect(config.routing?.endpoints?.ollama_local).toEqual({ type: 'openai_compat', base_url: 'http://localhost:11434/v1' });
    expect(config.routing?.fallback).toEqual({
      on_tool_error: 'escalate',
      escalate_to: { model: 'claude-sonnet-4-6', endpoint: 'anthropic' },
    });
  });

  it('preserves profile as a list of strings', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  profile:
    - hybrid-v1
    - all-local
    - all-frontier
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  stages:
    plan: { model: claude-opus-4-7, endpoint: anthropic }
`,
    );
    const config = loadConfig();
    expect(config.routing?.profile).toEqual(['hybrid-v1', 'all-local', 'all-frontier']);
  });

  it('drops unknown stage names without throwing', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  stages:
    foobar: { model: claude-opus-4-7, endpoint: anthropic }
    plan:   { model: claude-opus-4-7, endpoint: anthropic }
`,
    );
    const config = loadConfig();
    expect(config.routing?.stages?.plan).toEqual({ model: 'claude-opus-4-7', endpoint: 'anthropic' });
    expect((config.routing?.stages as Record<string, unknown>).foobar).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('foobar'));
  });

  it('drops stages that reference an unknown endpoint', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  stages:
    plan:  { model: claude-opus-4-7, endpoint: anthropic }
    build: { model: mystery-model,   endpoint: nonexistent }
`,
    );
    const config = loadConfig();
    expect(config.routing?.stages?.plan).toBeDefined();
    expect(config.routing?.stages?.build).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('nonexistent'));
  });

  it('rejects endpoints with invalid type', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    bogus: { type: not_a_real_type, base_url: "http://localhost:1234" }
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
`,
    );
    const config = loadConfig();
    expect(config.routing?.endpoints?.bogus).toBeUndefined();
    expect(config.routing?.endpoints?.anthropic).toBeDefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not_a_real_type'));
  });

  it('throws on malformed YAML', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  stages: [ { { this is invalid
`,
    );
    expect(() => loadConfig()).toThrow();
  });

  it('includes zero-cost local model entries in default pricing', () => {
    const config = loadConfig();
    expect(config.pricing['qwen3-coder-30b-a3b']).toEqual({ input: 0, output: 0 });
    expect(config.pricing['gemma-4-31b']).toEqual({ input: 0, output: 0 });
    expect(config.pricing['glm-4.6']).toEqual({ input: 0, output: 0 });
  });

  it('rejects fallback.on_tool_error with invalid value', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  fallback:
    on_tool_error: bogus_mode
`,
    );
    const config = loadConfig();
    expect(config.routing?.fallback).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('bogus_mode'));
  });

  it('routing overrides from CLI replace YAML routing wholesale', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  profile: hybrid-v1
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  stages:
    plan: { model: claude-opus-4-7, endpoint: anthropic }
`,
    );
    const config = loadConfig({
      routing: {
        profile: 'all-frontier',
        stages: { plan: { model: 'claude-opus-4-7', endpoint: 'anthropic' } },
        endpoints: { anthropic: { type: 'anthropic', base_url: 'https://api.anthropic.com' } },
      },
    });
    expect(config.routing?.profile).toBe('all-frontier');
  });

  it('parses guardrail fields under fallback', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  fallback:
    on_tool_error: escalate
    escalate_to: { model: claude-sonnet-4-6, endpoint: anthropic }
    escalation_window_issues: 20
    escalation_error_threshold: 0.05
    escalation_revert_ms: 3600000
`,
    );
    const config = loadConfig();
    expect(config.routing?.fallback?.escalation_window_issues).toBe(20);
    expect(config.routing?.fallback?.escalation_error_threshold).toBe(0.05);
    expect(config.routing?.fallback?.escalation_revert_ms).toBe(3_600_000);
  });

  it('drops invalid guardrail values and warns', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  fallback:
    on_tool_error: escalate
    escalate_to: { model: claude-sonnet-4-6, endpoint: anthropic }
    escalation_window_issues: -3
    escalation_error_threshold: 1.5
    escalation_revert_ms: "not a number"
`,
    );
    const config = loadConfig();
    expect(config.routing?.fallback?.escalation_window_issues).toBeUndefined();
    expect(config.routing?.fallback?.escalation_error_threshold).toBeUndefined();
    expect(config.routing?.fallback?.escalation_revert_ms).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe('getFallbackPolicy', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => { warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warnSpy.mockRestore(); });

  it('returns null when routing has no fallback', () => {
    const config = loadConfig();
    expect(getFallbackPolicy(config)).toBeNull();
  });

  it('fills defaults when only on_tool_error is configured', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  fallback:
    on_tool_error: escalate
    escalate_to: { model: claude-sonnet-4-6, endpoint: anthropic }
`,
    );
    const policy = getFallbackPolicy(loadConfig());
    expect(policy).not.toBeNull();
    expect(policy!.on_tool_error).toBe('escalate');
    expect(policy!.escalation_window_issues).toBe(DEFAULT_ESCALATION_WINDOW);
    expect(policy!.escalation_error_threshold).toBe(DEFAULT_ESCALATION_ERROR_THRESHOLD);
    expect(policy!.escalation_revert_ms).toBe(DEFAULT_ESCALATION_REVERT_MS);
  });

  it('respects explicit overrides from config', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  fallback:
    on_tool_error: escalate
    escalate_to: { model: claude-sonnet-4-6, endpoint: anthropic }
    escalation_window_issues: 5
    escalation_error_threshold: 0.2
    escalation_revert_ms: 1000
`,
    );
    const policy = getFallbackPolicy(loadConfig());
    expect(policy!.escalation_window_issues).toBe(5);
    expect(policy!.escalation_error_threshold).toBe(0.2);
    expect(policy!.escalation_revert_ms).toBe(1000);
  });
});

describe('resolveRoutingStage', () => {
  it('returns undefined when routing is absent', () => {
    const config = loadConfig();
    expect(resolveRoutingStage(config, 'plan')).toBeUndefined();
    expect(resolveRoutingStage(config, 'build')).toBeUndefined();
  });

  it('returns undefined for stages not declared in routing.stages', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic: { type: anthropic, base_url: "https://api.anthropic.com" }
  stages:
    plan: { model: claude-opus-4-7, endpoint: anthropic }
`,
    );
    const config = loadConfig();
    expect(resolveRoutingStage(config, 'plan')).toEqual({
      model: 'claude-opus-4-7',
      endpoint: { type: 'anthropic', base_url: 'https://api.anthropic.com' },
    });
    expect(resolveRoutingStage(config, 'build')).toBeUndefined();
  });

  it('returns model and resolved endpoint for each configured stage', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  endpoints:
    anthropic:      { type: anthropic,        base_url: "https://api.anthropic.com" }
    lmstudio_local: { type: anthropic_compat, base_url: "http://localhost:1234" }
  stages:
    plan:  { model: claude-opus-4-7,     endpoint: anthropic }
    build: { model: qwen3-coder-30b-a3b, endpoint: lmstudio_local }
`,
    );
    const config = loadConfig();
    expect(resolveRoutingStage(config, 'plan')).toEqual({
      model: 'claude-opus-4-7',
      endpoint: { type: 'anthropic', base_url: 'https://api.anthropic.com' },
    });
    expect(resolveRoutingStage(config, 'build')).toEqual({
      model: 'qwen3-coder-30b-a3b',
      endpoint: { type: 'anthropic_compat', base_url: 'http://localhost:1234' },
    });
  });
});

describe('selectRoutingProfile', () => {
  it('returns undefined when routing or profile is unset', () => {
    const noRouting = loadConfig();
    expect(selectRoutingProfile(noRouting, 1)).toBeUndefined();
  });

  it('returns the single string profile unchanged', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  profile: hybrid-v1
  endpoints: { anthropic: { type: anthropic, base_url: "https://api.anthropic.com" } }
  stages: { plan: { model: claude-opus-4-7, endpoint: anthropic } }
`,
    );
    const config = loadConfig();
    expect(selectRoutingProfile(config, 42)).toBe('hybrid-v1');
    expect(selectRoutingProfile(config)).toBe('hybrid-v1');
  });

  it('deterministically picks the same profile from an array for a given issueId', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `repo: owner/repo
routing:
  profile:
    - hybrid-v1
    - all-local
    - all-frontier
  endpoints: { anthropic: { type: anthropic, base_url: "https://api.anthropic.com" } }
  stages: { plan: { model: claude-opus-4-7, endpoint: anthropic } }
`,
    );
    const config = loadConfig();
    const a = selectRoutingProfile(config, 158);
    const b = selectRoutingProfile(config, 158);
    expect(a).toBe(b);
    expect(['hybrid-v1', 'all-local', 'all-frontier']).toContain(a);
    // Different issueIds can land on different profiles — at least two of the
    // three sampled ids should map to different profiles.
    const picks = [100, 200, 300, 400, 500, 600, 700].map((id) => selectRoutingProfile(config, id));
    const unique = new Set(picks);
    expect(unique.size).toBeGreaterThan(1);
  });
});

describe('factory config', () => {
  it.each(['-1', 'true', '"5"', 'null'])('warns and disables invalid release cadence %s', raw => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      writeFileSync(join(tempDir, '.alpha-loop.yaml'), `factory:\n  ship:\n    release_every: ${raw}\n`);
      expect(loadConfig().factory?.ship.releaseEvery).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('factory.ship.release_every'));
    } finally { warn.mockRestore(); }
  });

  it('uses the existing integer parser convention for fractional release cadence', () => {
    writeFileSync(join(tempDir, '.alpha-loop.yaml'), 'factory:\n  ship:\n    release_every: 3.8\n');
    expect(loadConfig().factory?.ship.releaseEvery).toBe(3);
  });

  it('populates factory defaults when the YAML has no factory block', () => {
    const config = loadConfig();
    expect(config.factory).toEqual(DEFAULT_FACTORY_CONFIG);
    expect(config.factory?.ship.merge).toBe(false);
    expect(config.factory?.ship.releaseEvery).toBe(0);
    expect(config.factory?.ship.requireChecks).toBe(true);
  });

  it('loads factory settings from nested config, including pm/ship and inline lists', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `factory:
  developers: 4
  tick_seconds: 10
  spawn_stagger_seconds: 0
  max_runtime_minutes: 90
  state_dir: .factory-state
  inbox_path: ideas/inbox.md
  questions_path: ""
  avoid_overlap: false
  epics: [12, 34]
  worker_timeout_minutes: 45
  pm:
    enabled: false
    agent: claude
    model: opus
    auto_ready: false
    max_ideas_per_tick: 3
    timeout_seconds: 120
  ship:
    enabled: true
    merge: true
    admin_merge: true
    require_checks: false
    checks_timeout_minutes: 15
    interval_seconds: 60
    release_every: 5
    merge_method: rebase
    head_prefixes:
      - session/
      - agent/
`,
    );

    const config = loadConfig();
    expect(config.factory).toEqual({
      developers: 4,
      tickSeconds: 10,
      spawnStaggerSeconds: 0,
      maxRuntimeMinutes: 90,
      stateDir: '.factory-state',
      qa: DEFAULT_FACTORY_CONFIG.qa,
      inboxPath: 'ideas/inbox.md',
      questionsPath: '',
      avoidOverlap: false,
      epics: [12, 34],
      workerTimeoutMinutes: 45,
      pm: {
        enabled: false,
        agent: 'claude',
        model: 'opus',
        autoReady: false,
        maxIdeasPerTick: 3,
        timeoutSeconds: 120,
      },
      ship: {
        enabled: true,
        merge: true,
        adminMerge: true,
        requireChecks: false,
        checksTimeoutMinutes: 15,
        intervalSeconds: 60,
        releaseEvery: 5,
        mergeMethod: 'rebase',
        headPrefixes: ['session/', 'agent/'],
      },
    });
  });

  it('keeps nested defaults for keys a partial pm/ship block omits', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `factory:
  pm:
    model: sonnet
  ship:
    merge: true
`,
    );

    const config = loadConfig();
    expect(config.factory?.pm).toEqual({ ...DEFAULT_FACTORY_CONFIG.pm, model: 'sonnet' });
    expect(config.factory?.ship).toEqual({ ...DEFAULT_FACTORY_CONFIG.ship, merge: true });
    expect(config.factory?.developers).toBe(DEFAULT_FACTORY_CONFIG.developers);
  });

  it('clamps developers to 1..16 with a warning', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      writeFileSync(join(tempDir, '.alpha-loop.yaml'), 'factory:\n  developers: 40\n');
      expect(loadConfig().factory?.developers).toBe(16);
      writeFileSync(join(tempDir, '.alpha-loop.yaml'), 'factory:\n  developers: 0\n');
      expect(loadConfig().factory?.developers).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('factory.developers'));
    } finally {
      warn.mockRestore();
    }
  });

  it('warns and falls back to defaults on invalid values', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      writeFileSync(
        join(tempDir, '.alpha-loop.yaml'),
        `factory:
  developers: lots
  tick_seconds: -5
  avoid_overlap: "yes"
  epics: [12, nope, 12]
  ship:
    merge_method: fast-forward
    head_prefixes: []
    merge: "true"
  pm: nope
`,
      );

      const factory = loadConfig().factory;
      expect(factory?.developers).toBe(DEFAULT_FACTORY_CONFIG.developers);
      expect(factory?.tickSeconds).toBe(DEFAULT_FACTORY_CONFIG.tickSeconds);
      expect(factory?.avoidOverlap).toBe(true);
      expect(factory?.epics).toEqual([12]);
      expect(factory?.ship.mergeMethod).toBe('squash');
      expect(factory?.ship.headPrefixes).toEqual(['session/issue-']);
      expect(factory?.ship.merge).toBe(false);
      expect(factory?.pm).toEqual(DEFAULT_FACTORY_CONFIG.pm);
      const messages = warn.mock.calls.map((call) => String(call[0]));
      for (const key of [
        'factory.developers',
        'factory.tick_seconds',
        'factory.avoid_overlap',
        'factory.epics',
        'factory.ship.merge_method',
        'factory.ship.head_prefixes',
        'factory.ship.merge',
        'factory.pm',
      ]) {
        expect(messages.some((m) => m.includes(key))).toBe(true);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('lets overrides win over YAML, merging nested pm/ship', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `factory:
  developers: 3
  ship:
    merge: true
    interval_seconds: 30
`,
    );

    const config = loadConfig({
      factory: {
        ...DEFAULT_FACTORY_CONFIG,
        developers: 5,
        ship: { ...DEFAULT_FACTORY_CONFIG.ship, merge: false },
      },
    });
    expect(config.factory?.developers).toBe(5);
    expect(config.factory?.ship.merge).toBe(false);
    expect(config.factory?.ship.releaseEvery).toBe(0);
  });

  it('parses QA cadence and retains defaults for invalid thresholds', () => {
    writeFileSync(join(tempDir, '.alpha-loop.yaml'), 'factory:\n  qa:\n    enabled: false\n    after_merges: 2\n    interval_minutes: 7\n');
    expect(loadConfig().factory?.qa).toEqual({ enabled: false, afterMerges: 2, intervalMinutes: 7 });
    for (const invalid of ['0', '-1', '1.5', 'true', '"3"', 'null']) {
      writeFileSync(join(tempDir, '.alpha-loop.yaml'), `factory:\n  qa:\n    after_merges: ${invalid}\n    interval_minutes: ${invalid}\n`);
      expect(loadConfig().factory?.qa).toEqual(DEFAULT_FACTORY_CONFIG.qa);
    }
    writeFileSync(join(tempDir, '.alpha-loop.yaml'), 'factory:\n  qa:\n    after_merges: 2\n');
    const partial = { qa: { intervalMinutes: 9 } } as NonNullable<ReturnType<typeof loadConfig>['factory']>;
    expect(loadConfig({ factory: partial }).factory?.qa).toEqual({ enabled: true, afterMerges: 2, intervalMinutes: 9 });
  });

  it('resolves default factory paths under the project root', () => {
    const paths = resolveFactoryPaths(loadConfig());
    const stateDir = join(process.cwd(), '.alpha-loop', 'factory');
    expect(paths).toEqual({
      stateDir,
      inboxPath: join(stateDir, 'inbox.md'),
      questionsPath: join(stateDir, 'questions.md'),
      leasesDir: join(stateDir, 'leases'),
      workersDir: join(stateDir, 'workers'),
      statePath: join(stateDir, 'state.json'),
      eventsPath: join(stateDir, 'events.jsonl'),
      lockDir: stateDir,
    });
  });

  it('resolves configured state dir, inbox and questions paths', () => {
    writeFileSync(
      join(tempDir, '.alpha-loop.yaml'),
      `factory:
  state_dir: tmp/factory
  inbox_path: IDEAS.md
  questions_path: /abs/questions.md
`,
    );

    const paths = resolveFactoryPaths(loadConfig());
    expect(paths.stateDir).toBe(join(process.cwd(), 'tmp', 'factory'));
    expect(paths.inboxPath).toBe(join(process.cwd(), 'IDEAS.md'));
    expect(paths.questionsPath).toBe('/abs/questions.md');
    expect(paths.workersDir).toBe(join(process.cwd(), 'tmp', 'factory', 'workers'));
  });

  it('getFactoryConfig falls back to defaults for hand-built configs', () => {
    expect(getFactoryConfig({})).toBe(DEFAULT_FACTORY_CONFIG);
    expect(resolveFactoryPaths({}).stateDir).toBe(join(process.cwd(), '.alpha-loop', 'factory'));
  });
});
