import { processIssue, processBatch, finalizeQuickRun, runFullSuiteGate, buildPRBody, readGateResult } from '../../src/lib/pipeline';
import type { SessionContext } from '../../src/lib/session';

// Mock all dependencies
jest.mock('../../src/lib/shell', () => ({
  exec: jest.fn(),
  shellQuote: (value: string) => `'${String(value).replace(/'/g, `'\\''`)}'`,
}));

jest.mock('../../src/lib/logger', () => ({
  log: {
    info: jest.fn(),
    success: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    step: jest.fn(),
    dry: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../src/lib/agent', () => ({
  spawnAgent: jest.fn(),
  buildEndpointEnv: jest.fn().mockReturnValue({}),
  classifyAgentFailure: jest.requireActual('../../src/lib/agent').classifyAgentFailure,
}));

jest.mock('../../src/lib/worktree', () => ({
  allowDestructiveWorktreeSetup: jest.fn(),
  setupWorktree: jest.fn(),
  cleanupWorktree: jest.fn(),
  worktreeHasCommits: jest.fn(),
}));

jest.mock('../../src/lib/github', () => ({
  assignIssue: jest.fn(() => true),
  labelIssue: jest.fn(() => true),
  commentIssue: jest.fn(),
  createPR: jest.fn(),
  createIssue: jest.fn(),
  mergePR: jest.fn(async () => true),
  updateProjectStatus: jest.fn(() => true),
  getIssueComments: jest.fn(() => []),
}));

jest.mock('../../src/lib/testing', () => ({
  ...jest.requireActual('../../src/lib/testing'),
  runTests: jest.fn(),
}));

jest.mock('../../src/lib/verify', () => ({
  runVerify: jest.fn().mockResolvedValue({ passed: true, output: 'Verification skipped' }),
}));

jest.mock('../../src/lib/learning', () => ({
  extractLearnings: jest.fn(),
  getLearningContext: jest.fn(),
}));

jest.mock('../../src/lib/session', () => ({
  ensureSessionWorktree: jest.fn((session: { worktreePath?: string }) => Promise.resolve(session.worktreePath ?? null)),
  saveResult: jest.fn(),
  getPreviousResult: jest.fn(),
  loadSessionManifest: jest.fn(),
  writeCrashMarker: jest.fn(),
  enqueueSessionBackgroundTask: jest.fn(),
  recordSessionBackgroundTaskError: jest.fn(),
  recordSessionCleanup: jest.fn(),
  recordSessionError: jest.fn(),
  recordSessionIssue: jest.fn(),
  recordSessionLogFile: jest.fn(),
  recordSessionPolicyDecision: jest.fn(),
  recordSessionPrompt: jest.fn(),
  recordSessionStage: jest.fn(),
  recordSessionTranscript: jest.fn(),
  recordSessionWebAppArtifacts: jest.fn(),
  recordSessionWorktree: jest.fn(),
  transitionHumanFeedbackSessionStatus: jest.fn(),
  updateSessionManifest: jest.fn(),
}));

jest.mock('../../src/lib/traces', () => ({
  writeTrace: jest.fn(),
  writeTraceMetadata: jest.fn(),
  writeTraceToSubdir: jest.fn(),
  writeRunManifest: jest.fn(),
  writeConfigSnapshot: jest.fn(),
  writeScores: jest.fn(),
  writeCosts: jest.fn(),
  persistStepCosts: jest.fn(),
  persistIssueScores: jest.fn(),
  computeScores: jest.fn().mockReturnValue({}),
  computeCosts: jest.fn().mockReturnValue({}),
  runDir: jest.fn().mockReturnValue('/tmp/traces/run'),
}));

jest.mock('../../src/lib/telemetry', () => ({
  buildStageTelemetry: jest.fn().mockReturnValue({}),
  writeStageTelemetry: jest.fn(),
}));

jest.mock('../../src/lib/events', () => ({
  emitLifecycleEvent: jest.fn().mockResolvedValue({ event: {}, deliveries: [] }),
}));

jest.mock('../../src/lib/config', () => ({
  estimateCost: jest.fn().mockReturnValue(0),
  getFallbackPolicy: jest.fn().mockReturnValue(null),
  resolveRoutingStage: jest.fn().mockReturnValue(undefined),
  resolveStepConfig: jest.fn((config: Config, step: string) => {
    const stepOverride = config.pipeline?.[step as keyof typeof config.pipeline];
    return {
      agent: stepOverride?.agent ?? config.agent,
      model: stepOverride?.model ?? (step === 'review' ? (config.reviewModel || config.model) : config.model),
    };
  }),
  selectRoutingProfile: jest.fn().mockReturnValue(undefined),
}));

jest.mock('../../src/lib/prompts', () => ({
  buildIssuePlanPrompt: jest.fn().mockReturnValue('structured implementation plan prompt'),
  buildImplementPrompt: jest.fn().mockReturnValue('implement prompt'),
  buildReviewPrompt: jest.fn().mockReturnValue('review prompt'),
  buildBatchPlanPrompt: jest.fn().mockReturnValue('batch plan prompt'),
  buildBatchImplementPrompt: jest.fn().mockReturnValue('batch implement prompt'),
  buildBatchReviewPrompt: jest.fn().mockReturnValue('batch review prompt'),
  formatEpicPromptContext: jest.fn().mockReturnValue('## Parent Epic Context\nEpic #195: Parent epic'),
  buildAssumptionsPrompt: jest.fn().mockReturnValue('assumptions prompt'),
}));

// node:fs is mocked below, so the cross-process git lock runs its callback directly.
jest.mock('../../src/lib/lease', () => ({
  gitLockPath: (dir: string) => `${dir}/.alpha-loop/locks/git.lock`,
  withFileLockSync: (_path: string, fn: () => unknown) => fn(),
}));
jest.mock('node:fs', () => ({
  mkdirSync: jest.fn(),
  existsSync: jest.fn().mockReturnValue(false),
  readFileSync: jest.fn(),
  writeFileSync: jest.fn(),
  unlinkSync: jest.fn(),
}));

import { exec } from '../../src/lib/shell';
import { log } from '../../src/lib/logger';
import { spawnAgent } from '../../src/lib/agent';
import { allowDestructiveWorktreeSetup, setupWorktree, cleanupWorktree, worktreeHasCommits } from '../../src/lib/worktree';
import { labelIssue, commentIssue, createPR, createIssue, mergePR, updateProjectStatus } from '../../src/lib/github';
import { runTests } from '../../src/lib/testing';
import { runVerify } from '../../src/lib/verify';
import { extractLearnings, getLearningContext } from '../../src/lib/learning';
import {
  saveResult,
  getPreviousResult,
  loadSessionManifest,
  writeCrashMarker,
  enqueueSessionBackgroundTask,
  recordSessionBackgroundTaskError,
  recordSessionCleanup,
  recordSessionIssue,
  recordSessionPolicyDecision,
  recordSessionPrompt,
  recordSessionTranscript,
  recordSessionWebAppArtifacts,
  recordSessionWorktree,
  transitionHumanFeedbackSessionStatus,
} from '../../src/lib/session';
import { buildIssuePlanPrompt, buildImplementPrompt, buildReviewPrompt, buildBatchPlanPrompt, buildBatchImplementPrompt, buildBatchReviewPrompt } from '../../src/lib/prompts';
import { computeCosts, persistStepCosts, writeCosts, writeTraceToSubdir } from '../../src/lib/traces';
import { buildStageTelemetry, writeStageTelemetry } from '../../src/lib/telemetry';
import { emitLifecycleEvent } from '../../src/lib/events';
import type { Config } from '../../src/lib/config';

const mockExec = exec as jest.MockedFunction<typeof exec>;
const mockLog = log as jest.Mocked<typeof log>;
const mockSpawnAgent = spawnAgent as jest.MockedFunction<typeof spawnAgent>;
const mockAllowDestructive = jest.mocked(allowDestructiveWorktreeSetup);
const mockSetupWorktree = setupWorktree as jest.MockedFunction<typeof setupWorktree>;
const mockCleanupWorktree = cleanupWorktree as jest.MockedFunction<typeof cleanupWorktree>;
const mockWorktreeHasCommits = worktreeHasCommits as jest.MockedFunction<typeof worktreeHasCommits>;
const mockLabelIssue = labelIssue as jest.MockedFunction<typeof labelIssue>;
const mockCreatePR = createPR as jest.MockedFunction<typeof createPR>;
const mockCreateIssue = createIssue as jest.MockedFunction<typeof createIssue>;
const mockMergePR = mergePR as jest.MockedFunction<typeof mergePR>;
const mockRunTests = runTests as jest.MockedFunction<typeof runTests>;
const mockRunVerify = runVerify as jest.MockedFunction<typeof runVerify>;
const mockExtractLearnings = extractLearnings as jest.MockedFunction<typeof extractLearnings>;
const mockGetLearningContext = getLearningContext as jest.MockedFunction<typeof getLearningContext>;
const mockSaveResult = saveResult as jest.MockedFunction<typeof saveResult>;
const mockGetPreviousResult = getPreviousResult as jest.MockedFunction<typeof getPreviousResult>;
const mockLoadSessionManifest = loadSessionManifest as jest.MockedFunction<typeof loadSessionManifest>;
const mockWriteCrashMarker = writeCrashMarker as jest.MockedFunction<typeof writeCrashMarker>;
const mockEnqueueSessionBackgroundTask = enqueueSessionBackgroundTask as jest.MockedFunction<typeof enqueueSessionBackgroundTask>;
const mockRecordSessionBackgroundTaskError = recordSessionBackgroundTaskError as jest.MockedFunction<typeof recordSessionBackgroundTaskError>;
const mockRecordSessionCleanup = recordSessionCleanup as jest.MockedFunction<typeof recordSessionCleanup>;
const mockRecordSessionIssue = recordSessionIssue as jest.MockedFunction<typeof recordSessionIssue>;
const mockRecordSessionPolicyDecision = recordSessionPolicyDecision as jest.MockedFunction<typeof recordSessionPolicyDecision>;
const mockRecordSessionPrompt = recordSessionPrompt as jest.MockedFunction<typeof recordSessionPrompt>;
const mockRecordSessionTranscript = recordSessionTranscript as jest.MockedFunction<typeof recordSessionTranscript>;
const mockRecordSessionWebAppArtifacts = recordSessionWebAppArtifacts as jest.MockedFunction<typeof recordSessionWebAppArtifacts>;
const mockRecordSessionWorktree = recordSessionWorktree as jest.MockedFunction<typeof recordSessionWorktree>;
const mockTransitionHumanFeedbackSessionStatus = transitionHumanFeedbackSessionStatus as jest.MockedFunction<typeof transitionHumanFeedbackSessionStatus>;
const mockBuildIssuePlanPrompt = buildIssuePlanPrompt as jest.MockedFunction<typeof buildIssuePlanPrompt>;
const mockBuildImplementPrompt = buildImplementPrompt as jest.MockedFunction<typeof buildImplementPrompt>;
const mockBuildReviewPrompt = buildReviewPrompt as jest.MockedFunction<typeof buildReviewPrompt>;
const mockBuildBatchPlanPrompt = buildBatchPlanPrompt as jest.MockedFunction<typeof buildBatchPlanPrompt>;
const mockBuildBatchImplementPrompt = buildBatchImplementPrompt as jest.MockedFunction<typeof buildBatchImplementPrompt>;
const mockBuildBatchReviewPrompt = buildBatchReviewPrompt as jest.MockedFunction<typeof buildBatchReviewPrompt>;
const mockWriteTraceToSubdir = writeTraceToSubdir as jest.MockedFunction<typeof writeTraceToSubdir>;
const mockComputeCosts = computeCosts as jest.MockedFunction<typeof computeCosts>;
const mockWriteCosts = writeCosts as jest.MockedFunction<typeof writeCosts>;
const mockPersistStepCosts = persistStepCosts as jest.MockedFunction<typeof persistStepCosts>;
const mockBuildStageTelemetry = buildStageTelemetry as jest.MockedFunction<typeof buildStageTelemetry>;
const mockWriteStageTelemetry = writeStageTelemetry as jest.MockedFunction<typeof writeStageTelemetry>;
const mockEmitLifecycleEvent = emitLifecycleEvent as jest.MockedFunction<typeof emitLifecycleEvent>;

const epicContext = {
  number: 195,
  title: 'Parent epic',
  bodySummary: 'Parent body summary',
  acceptanceCriteria: ['- [ ] Parent AC'],
  subIssues: [
    { issueNum: 42, title: 'Test issue', checked: false },
  ],
};

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    repo: 'owner/repo',
    repoOwner: 'owner',
    project: 1,
    agent: 'claude',
    model: 'opus',
    reviewModel: 'opus',
    pollInterval: 60,
    dryRun: false,
    baseBranch: 'master',
    logDir: 'logs',
    labelReady: 'ready',
    maxTestRetries: 3,
    testCommand: 'pnpm test',
    testScope: 'full',
    changedTestCommand: '',
    devCommand: 'pnpm dev',
    skipTests: false,
    skipReview: false,
    skipInstall: false,
    skipPreflight: false,
    skipVerify: true,  // Skip verify by default in tests
    skipQa: false,
    skipLearn: false,
    skipE2e: false,
    autoMerge: false,
    mergeGate: {
      requireChecks: true,
      timeoutSeconds: 900,
      onTimeout: 'block',
    },
    mergeTo: '',
    autoCleanup: true,
    runFull: false,
    verbose: false,
    maxIssues: 0,
    maxSessionDuration: 0,
    milestone: '',
    harnesses: [],
    setupCommand: '',
    evalDir: '.alpha-loop/evals',
    evalModel: '',
    skipEval: false,
    evalTimeout: 300,
    evalIncludeAgentPrompts: true,
    evalIncludeSkills: true,
    sessionRetention: { pausedWorktreeDays: 0, completedWorktreeDays: 30 },
    preferEpics: false,
    autoCapture: true,
    skipPostSessionReview: false,
    skipPostSessionSecurity: false,
    batch: false,
    batchSize: 5,
    quick: false,
    smokeTest: '',
    agentTimeout: 1800,
    pricing: {
      'claude-opus-4-6': { input: 15.0, output: 75.0 },
      'claude-sonnet-4-6': { input: 3.0, output: 15.0 },
      'claude-haiku-4-5': { input: 0.80, output: 4.0 },
    },
    pipeline: {},
    ...overrides,
  };
}

function makeSession(): SessionContext {
  return {
    name: 'session/20260330-143000',
    branch: 'session/20260330-143000',
    resultsDir: '/tmp/sessions/session/20260330-143000',
    logsDir: '/tmp/sessions/session/20260330-143000/logs',
    worktreePath: '/tmp/session-worktree',
    results: [],
    pendingBackgroundTasks: [],
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAllowDestructive.mockReturnValue(true);
  const { existsSync, readFileSync } = require('node:fs');
  (existsSync as jest.Mock).mockReset();
  (existsSync as jest.Mock).mockImplementation((path: unknown) => String(path).includes('review-'));
  (readFileSync as jest.Mock).mockReset();
  (readFileSync as jest.Mock).mockImplementation((path: unknown) => (
    String(path).includes('review-')
      ? JSON.stringify({ passed: true, summary: 'Review passed', findings: [] })
      : ''
  ));

  // Default: everything succeeds
  mockExec.mockReturnValue({ stdout: '', stderr: '', exitCode: 0 });
  mockSetupWorktree.mockResolvedValue({ path: '/tmp/worktree', branch: 'agent/issue-42', resumed: false });
  mockCleanupWorktree.mockResolvedValue({ status: 'removed', path: '/tmp/worktree' });
  mockWorktreeHasCommits.mockReturnValue(0);
  mockSpawnAgent.mockResolvedValue({ exitCode: 0, output: 'Agent output', duration: 5000 });
  mockRunTests.mockReturnValue({ passed: true, output: 'All tests passed' });
  mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/1');
  mockCreateIssue.mockReturnValue(501);
  mockMergePR.mockResolvedValue(true);
  mockExtractLearnings.mockResolvedValue(null);
  mockGetLearningContext.mockReturnValue('');
  mockGetPreviousResult.mockReturnValue(null);
  mockLoadSessionManifest.mockReturnValue(null);
  mockEnqueueSessionBackgroundTask.mockImplementation((session, task) => {
    const promise = Promise.resolve().then(task.run);
    void promise.catch(() => undefined);
    (session.pendingBackgroundTasks ??= []).push({
      issueNum: task.issueNum,
      stage: task.stage,
      promise,
    });
  });
});

describe('processIssue', () => {
  test.each([true, false])('passes current lease permission %s to single-issue setup', async permission => {
    const config = makeConfig();
    mockAllowDestructive.mockReturnValue(permission);
    await processIssue(42, 'Test issue', 'Body', config, makeSession());
    expect(mockAllowDestructive).toHaveBeenCalledWith(config, 42);
    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({ issueNum: 42, allowDestructive: permission }));
    const recheck = mockSetupWorktree.mock.calls[0][0].checkDestructivePermission;
    expect(recheck?.()).toBe(permission);
    mockAllowDestructive.mockReturnValue(!permission);
    expect(recheck?.()).toBe(!permission);
  });

  test('fails closed when a review gate artifact is missing', async () => {
    const { existsSync } = require('node:fs');
    (existsSync as jest.Mock).mockReturnValue(false);

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      maxTestRetries: 1,
      skipVerify: true,
    }), makeSession());

    expect(result.status).toBe('failure');
    expect(result.testsPassing).toBe(false);
    expect(mockMergePR).not.toHaveBeenCalled();
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Code review did not produce a valid passing gate; blocking PR auto-merge',
    );
  });

  test('parses missing and invalid gate artifacts as failures', () => {
    const { existsSync, readFileSync } = require('node:fs');
    (existsSync as jest.Mock).mockReturnValueOnce(false).mockReturnValueOnce(true);
    (readFileSync as jest.Mock).mockReturnValueOnce('{invalid');

    const missing = readGateResult('/tmp/missing-review.json');
    const invalid = readGateResult('/tmp/invalid-review.json');

    for (const gate of [missing, invalid]) {
      expect(gate.passed).toBe(false);
      expect(gate.findings).toEqual([
        expect.objectContaining({ severity: 'critical', fixed: false }),
      ]);
    }
  });

  test('executes all pipeline steps in order and returns success', async () => {
    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(result.issueNum).toBe(42);
    expect(result.title).toBe('Test issue');
    expect(result.status).toBe('success');
    expect(result.testsPassing).toBe(true);
    expect(result.prUrl).toBe('https://github.com/owner/repo/pull/1');
    expect(result.duration).toBeGreaterThanOrEqual(0);

    // Verify step order: status update -> worktree -> plan -> implement -> tests -> review -> PR -> learnings -> cleanup
    expect(updateProjectStatus).toHaveBeenCalled();
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'in-progress', 'ready');
    expect(mockSetupWorktree).toHaveBeenCalled();
    expect(mockSpawnAgent).toHaveBeenCalled();
    expect(mockRunTests).toHaveBeenCalled();
    expect(mockCreatePR).toHaveBeenCalled();
    expect(mockExtractLearnings).toHaveBeenCalled();
    expect(mockSaveResult).toHaveBeenCalled();
    expect(mockCleanupWorktree).toHaveBeenCalled();
  });

  test('fails before implementation when the in-progress label transition fails', async () => {
    mockLabelIssue.mockReturnValueOnce(false);

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(mockSetupWorktree).not.toHaveBeenCalled();
    expect(mockLog.success).not.toHaveBeenCalledWith(expect.stringContaining('Issue #42 processed'));
  });

  test('re-queues and stops before planning when worktree setup fails', async () => {
    mockSetupWorktree.mockRejectedValue(
      new Error('Setup command failed (exit 1): pnpm browser:prepare'),
    );

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      setupCommand: 'pnpm browser:prepare',
    }), makeSession());

    expect(result).toMatchObject({
      status: 'failure',
      failureReason: 'transient',
      testsPassing: false,
    });
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(mockRunTests).not.toHaveBeenCalled();
    expect(mockCleanupWorktree).not.toHaveBeenCalled();
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 42, 'Todo');
    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to set up worktree for issue #42'),
    );
  });

  test('refreshes issue-scoped changed files for test retries', async () => {
    let changedDiffCalls = 0;
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.startsWith('git merge-base HEAD')) {
        return { stdout: 'issue-base-sha', stderr: '', exitCode: 0 };
      }
      if (cmd.includes("git diff --name-only 'issue-base-sha'...HEAD")) {
        changedDiffCalls++;
        return {
          stdout: changedDiffCalls === 1 ? 'src/first.ts' : 'src/first.ts\ntests/first.test.ts',
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockRunTests
      .mockReturnValueOnce({ passed: false, output: 'failed' })
      .mockReturnValueOnce({ passed: true, output: 'passed' });

    await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      autoMerge: true,
      testScope: 'changed',
      changedTestCommand: 'pnpm jest --findRelatedTests {files}',
      skipReview: true,
    }), makeSession());

    expect(mockRunTests).toHaveBeenNthCalledWith(1, '/tmp/worktree', expect.any(Object), expect.any(String), {
      changedFiles: ['src/first.ts'],
    });
    expect(mockRunTests).toHaveBeenNthCalledWith(2, '/tmp/worktree', expect.any(Object), expect.any(String), {
      changedFiles: ['src/first.ts', 'tests/first.test.ts'],
    });
  });

  test('sets auto-commit metadata when the agent leaves uncommitted work', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git status --porcelain') {
        return { stdout: ' M src/lib/pipeline.ts\n?? tests/lib/pipeline.test.ts\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(result.autoCommittedByPipeline).toBe(true);
    expect(result.autoCommittedPaths).toEqual(['src/lib/pipeline.ts', 'tests/lib/pipeline.test.ts']);
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Agent did not commit; auto-committing 2 files: src/lib/pipeline.ts, tests/lib/pipeline.test.ts',
    );
    expect(mockExec).toHaveBeenCalledWith("git add -A -- ':(exclude)alpha-loop-pause-request.json' ':(exclude,glob)**/alpha-loop-pause-request.json' .", { cwd: '/tmp/worktree' });
    expect(mockExec).toHaveBeenCalledWith(
      "git commit -m 'chore: Test issue (closes #42)'",
      { cwd: '/tmp/worktree' },
    );
    expect(mockSaveResult).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      autoCommittedByPipeline: true,
      autoCommittedPaths: ['src/lib/pipeline.ts', 'tests/lib/pipeline.test.ts'],
    }));
  });

  test('pauses before running a disallowed configured test command', async () => {
    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      skipInstall: true,
      automationPolicy: {
        requireLabels: [],
        blockLabels: [],
        allowedPaths: [],
        protectedPaths: [],
        allowedCommands: ['pnpm build'],
        requireHumanFor: [],
        maxActiveSessions: 0,
        maxPausedSessions: 0,
        maxIssuesPerSession: 0,
        maxSessionMinutes: 0,
        maxSessionCostUsd: 0,
        maxIssueCostUsd: 0,
      },
    }), makeSession());

    expect(result.status).toBe('waiting');
    expect(result.waitingStatus).toBe('human_input_requested');
    expect(result.policyDecision?.stage).toBe('command');
    expect(mockRunTests).not.toHaveBeenCalled();
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'needs-human-input', 'in-progress');
    expect(commentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('allowed_commands'));
    expect(mockRecordSessionPolicyDecision).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      stage: 'command',
      command: 'pnpm test',
    }));
  });

  test('pauses after implementation when the diff touches a protected path', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.startsWith('git diff --name-only')) {
        return { stdout: 'package.json\n', stderr: '', exitCode: 0 };
      }
      if (cmd === 'git diff "origin/master...HEAD"') {
        return { stdout: 'diff --git a/package.json b/package.json', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      skipInstall: true,
      automationPolicy: {
        requireLabels: [],
        blockLabels: [],
        allowedPaths: ['src/**', 'tests/**'],
        protectedPaths: ['package.json'],
        allowedCommands: ['pnpm test'],
        requireHumanFor: [],
        maxActiveSessions: 0,
        maxPausedSessions: 0,
        maxIssuesPerSession: 0,
        maxSessionMinutes: 0,
        maxSessionCostUsd: 0,
        maxIssueCostUsd: 0,
      },
    }), makeSession());

    expect(result.status).toBe('waiting');
    expect(result.policyDecision?.stage).toBe('diff');
    expect(result.policyDecision?.paths).toEqual(['package.json']);
    expect(mockRunTests).not.toHaveBeenCalled();
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(commentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('Changed protected path'));
  });

  test('pauses mid-pipeline when accumulated cost exceeds the issue budget', async () => {
    // A costly stage result so the running total trips the budget cap before later stages run.
    mockSpawnAgent.mockResolvedValue({
      exitCode: 0,
      output: 'Agent output',
      duration: 5000,
      costUsd: 50,
      inputTokens: 100,
      outputTokens: 100,
      model: 'opus',
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      skipInstall: true,
      automationPolicy: {
        requireLabels: [],
        blockLabels: [],
        allowedPaths: [],
        protectedPaths: [],
        allowedCommands: [],
        requireHumanFor: [],
        maxActiveSessions: 0,
        maxPausedSessions: 0,
        maxIssuesPerSession: 0,
        maxSessionMinutes: 0,
        maxSessionCostUsd: 0,
        maxIssueCostUsd: 1,
      },
    }), makeSession());

    expect(result.status).toBe('waiting');
    expect(result.waitingStatus).toBe('human_input_requested');
    expect(result.policyDecision?.stage).toBe('budget');
    // The budget guard stops further spend: tests and PR creation never run.
    expect(mockRunTests).not.toHaveBeenCalled();
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(commentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('budget'));
  });

  test('records durable manifest metadata for worktree, prompts, transcripts, PR, and cleanup', async () => {
    await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(mockRecordSessionWorktree).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      issueNum: 42,
      path: '/tmp/worktree',
      branch: 'agent/issue-42',
      resumed: false,
    }));
    expect(mockRecordSessionPrompt).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      issueNum: 42,
      stage: 'implement',
      path: expect.stringContaining('issue-42-implement.md'),
      prompt: 'implement prompt',
    }));
    expect(mockRecordSessionTranscript).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      issueNum: 42,
      stage: 'implement',
      path: expect.stringContaining('issue-42-implement.log'),
    }));
    expect(mockRecordSessionIssue).toHaveBeenCalledWith(expect.any(Object), 42, expect.objectContaining({
      prUrl: 'https://github.com/owner/repo/pull/1',
      stage: 'pr',
    }));
    expect(mockRecordSessionCleanup).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      status: 'removed',
      worktreePath: '/tmp/worktree',
    }));
  });

  test('pauses for human input when an agent writes a pause request', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;
    let implementFinished = false;

    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'implement prompt') {
        implementFinished = true;
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });
    mockExistsSync.mockImplementation((path: any) => (
      String(path).endsWith('alpha-loop-pause-request.json') && implementFinished
    ));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).endsWith('alpha-loop-pause-request.json')) {
        return JSON.stringify({
          type: 'human_input',
          reason: 'Need product clarification',
          question: 'Which copy variant should be used?',
          resumeInstructions: 'Use the selected copy variant and continue implementation.',
        });
      }
      return '';
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(result.status).toBe('waiting');
    expect(result.waitingStatus).toBe('human_input_requested');
    expect(result.humanInputQuestion).toBe('Which copy variant should be used?');
    expect(mockTransitionHumanFeedbackSessionStatus).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      to: 'human_input_requested',
      issueNum: 42,
      question: 'Which copy variant should be used?',
    }));
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'needs-human-input', 'in-progress');
    expect(commentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('Which copy variant should be used?'));
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      preserveIfCommits: true,
      sessionStatus: 'human_input_requested',
    }));
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(mockSaveResult).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      status: 'waiting',
      waitingStatus: 'human_input_requested',
    }));
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.paused',
      context: expect.objectContaining({
        issueNumber: 42,
        question: 'Which copy variant should be used?',
      }),
    }));
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'human_input.requested',
      context: expect.objectContaining({
        issueNumber: 42,
        question: 'Which copy variant should be used?',
      }),
    }));
  });

  test('requests human QA after PR creation when the plan includes a QA checklist', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;

    mockExistsSync.mockImplementation((path: any) => String(path).includes('plan-issue-42.json'));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).includes('plan-issue-42.json')) {
        return JSON.stringify({
          summary: 'Plan with QA',
          files: ['src/index.ts'],
          implementation: 'Implement it',
          testing: { needed: true, reason: 'Code changed' },
          verification: { needed: false, reason: 'Unit covered' },
          qa: {
            needed: true,
            checklist: ['Open the PR preview', 'Confirm the content renders correctly'],
            reason: 'Human content review is required',
            previewUrl: 'https://preview.example.test',
          },
        });
      }
      return '';
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(mockCreatePR).toHaveBeenCalled();
    expect(result.status).toBe('waiting');
    expect(result.waitingStatus).toBe('qa_requested');
    expect(result.qaChecklist).toEqual(['Open the PR preview', 'Confirm the content renders correctly']);
    expect(mockTransitionHumanFeedbackSessionStatus).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      to: 'qa_requested',
      issueNum: 42,
      qaChecklist: ['Open the PR preview', 'Confirm the content renders correctly'],
      prUrl: 'https://github.com/owner/repo/pull/1',
      previewUrl: 'https://preview.example.test',
    }));
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'in-review', 'in-progress');
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'needs-human-input', 'ready');
    expect(commentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('- [ ] Open the PR preview'));
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      sessionStatus: 'qa_requested',
    }));
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.paused',
      context: expect.objectContaining({
        issueNumber: 42,
        qaChecklist: ['Open the PR preview', 'Confirm the content renders correctly'],
        previewUrl: 'https://preview.example.test',
      }),
    }));
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'qa.requested',
      context: expect.objectContaining({
        issueNumber: 42,
        qaChecklist: ['Open the PR preview', 'Confirm the content renders correctly'],
        previewUrl: 'https://preview.example.test',
      }),
    }));
  });

  test('uses web app profile artifacts for PR content and QA handoff', async () => {
    mockRunVerify.mockResolvedValueOnce({
      passed: true,
      skipped: false,
      output: '### Status: PASS',
      webApp: {
        artifactPath: '.alpha-loop/sessions/session/test/web-app-verification/issue-42.json',
        browserResultPath: '.alpha-loop/sessions/session/test/web-app-verification/issue-42.json',
        screenshots: ['.alpha-loop/sessions/session/test/screenshots/issue-42/home-desktop.png'],
        previewUrl: null,
        devUrl: 'http://localhost:4321',
        consoleErrors: [],
        networkErrors: [],
        passed: true,
        skipped: false,
        summary: 'Browser verification passed',
      },
    });
    mockLoadSessionManifest.mockReturnValue({
      webApp: {
        previewUrl: 'https://preview.example.test',
        devUrl: 'http://localhost:4321',
        screenshots: ['.alpha-loop/sessions/session/test/screenshots/issue-42/home-desktop.png'],
        browserResultPath: '.alpha-loop/sessions/session/test/web-app-verification/issue-42.json',
        artifactPath: '.alpha-loop/sessions/session/test/web-app-verification/issue-42.json',
        consoleErrors: [],
        networkErrors: [],
        qaChecklist: ['Open https://preview.example.test and confirm issue #42 works in the browser.'],
        updatedAt: '2026-05-31T00:00:00.000Z',
      },
    } as any);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === './scripts/get-preview-url.sh') {
        return { stdout: 'https://preview.example.test', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Marketing page update', 'Issue body', makeConfig({
      skipVerify: false,
      skipQa: false,
      webApp: {
        setupCommand: '',
        buildCommand: 'pnpm build',
        testCommand: 'pnpm test',
        devCommand: 'pnpm dev',
        devUrl: 'http://localhost:4321',
        smokeTest: 'pnpm build',
        screenshots: [{ name: 'home-desktop', url: '/', viewport: 'desktop' }],
        preview: { url: '', command: './scripts/get-preview-url.sh', required: false },
      },
    }), makeSession());

    expect(mockRunVerify).toHaveBeenCalledWith(expect.objectContaining({
      webAppProfile: expect.objectContaining({
        devUrl: 'http://localhost:4321',
        screenshots: [expect.objectContaining({ name: 'home-desktop' })],
      }),
    }));
    expect(mockRecordSessionWebAppArtifacts).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      previewUrl: 'https://preview.example.test',
      screenshots: ['.alpha-loop/sessions/session/test/screenshots/issue-42/home-desktop.png'],
      browserResultPath: '.alpha-loop/sessions/session/test/web-app-verification/issue-42.json',
    }));
    const prBody = mockCreatePR.mock.calls[0][0].body;
    expect(prBody).toContain('## Web App Preview');
    expect(prBody).toContain('https://preview.example.test');
    expect(prBody).toContain('home-desktop.png');
    expect(prBody).toContain('## Human QA Checklist');
    expect(result.status).toBe('waiting');
    expect(result.waitingStatus).toBe('qa_requested');
    expect(result.previewUrl).toBe('https://preview.example.test');
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'qa.requested',
      context: expect.objectContaining({
        qaChecklist: expect.arrayContaining([
          'Open https://preview.example.test and confirm issue #42 works in the browser.',
        ]),
        previewUrl: 'https://preview.example.test',
      }),
    }));
  });

  test('turns new-scope feedback into a follow-up issue instead of expanding the active PR', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;
    let implementFinished = false;

    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'implement prompt') {
        implementFinished = true;
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });
    mockExistsSync.mockImplementation((path: any) => (
      String(path).endsWith('alpha-loop-pause-request.json') && implementFinished
    ));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).endsWith('alpha-loop-pause-request.json')) {
        return JSON.stringify({
          type: 'new_scope',
          reason: 'Human feedback asks for an unrelated settings page',
          summary: 'The settings page is new scope.',
          followUp: {
            title: 'Add settings page',
            body: 'Build the settings page requested during feedback.',
          },
        });
      }
      return '';
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(result.status).toBe('waiting');
    expect(result.feedbackClassification).toBe('new_scope');
    expect(result.followUpIssueNumber).toBe(501);
    expect(result.followUpIssueUrl).toBe('https://github.com/owner/repo/issues/501');
    expect(mockCreateIssue).toHaveBeenCalledWith(
      'owner/repo',
      'Add settings page',
      'Build the settings page requested during feedback.',
      ['ready'],
      undefined,
    );
    expect(commentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('A follow-up issue was created'));
    expect(mockCreatePR).not.toHaveBeenCalled();
  });

  test('shell-quotes issue titles in fallback auto-commit messages', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git status --porcelain') {
        return { stdout: ' M src/lib/pipeline.ts\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    await processIssue(42, "Danger $(touch /tmp/pwned) 'quote'", 'Issue body', makeConfig(), makeSession());

    expect(mockExec).toHaveBeenCalledWith(
      "git commit -m 'chore: Danger $(touch /tmp/pwned) '\\''quote'\\'' (closes #42)'",
      { cwd: '/tmp/worktree' },
    );
  });

  test('defers learning and assumptions work after PR creation and preserves settlement side effects', async () => {
    let resolveLearning!: (value: string | null) => void;
    const learningPending = new Promise<string | null>((resolve) => { resolveLearning = resolve; });
    let resolveAssumptions!: (value: { exitCode: number; output: string; duration: number }) => void;
    const assumptionsPending = new Promise<{ exitCode: number; output: string; duration: number }>((resolve) => {
      resolveAssumptions = resolve;
    });
    const session = makeSession();
    const sessionWorktreePath = '/tmp/session-worktree';

    const learningAgentResult = {
      exitCode: 0,
      output: 'Learning output',
      duration: 625,
    };
    mockExtractLearnings.mockImplementationOnce(async (options) => {
      const learningFile = await learningPending;
      options.onAgentResult?.(learningAgentResult);
      return learningFile;
    });
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'assumptions prompt') return assumptionsPending;
      return { exitCode: 0, output: 'Agent output', duration: 5000 };
    });
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git diff "origin/master...HEAD"') {
        return { stdout: 'diff --git a/src/foo.ts b/src/foo.ts', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({ autoMerge: true }), session);

    expect(result.status).toBe('success');
    expect(session.pendingBackgroundTasks).toHaveLength(2);
    expect(session.pendingBackgroundTasks?.map((task) => task.stage)).toEqual(['learn', 'assumptions']);
    expect(mockCreatePR).toHaveBeenCalled();

    expect(mockExtractLearnings).toHaveBeenCalledWith(expect.objectContaining({
      outputRoot: sessionWorktreePath,
      agentCwd: sessionWorktreePath,
      sessionLogsDir: '/tmp/sessions/session/20260330-143000/logs',
      sessionName: 'session/20260330-143000',
      onAgentResult: expect.any(Function),
    }));
    expect(mockCreatePR.mock.invocationCallOrder[0]).toBeLessThan(
      mockExtractLearnings.mock.invocationCallOrder[0],
    );
    expect(mockExec).not.toHaveBeenCalledWith(
      expect.stringContaining('chore: add learning artifact for issue #42'),
      expect.anything(),
    );
    expect(commentIssue).not.toHaveBeenCalledWith(
      'owner/repo',
      42,
      expect.stringContaining('## AI Implementation Notes'),
    );

    resolveLearning(`${sessionWorktreePath}/.alpha-loop/learnings/issue-42-20260101-000000.md`);
    resolveAssumptions({
      exitCode: 0,
      output: 'Assumed the existing API contract remains stable.',
      duration: 750,
    });
    await Promise.allSettled(session.pendingBackgroundTasks?.map((task) => task.promise) ?? []);

    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'assumptions prompt',
      cwd: sessionWorktreePath,
    }));
    expect(commentIssue).toHaveBeenCalledWith(
      'owner/repo',
      42,
      expect.stringContaining('Assumed the existing API contract remains stable.'),
    );
    expect(mockPersistStepCosts).toHaveBeenLastCalledWith('session/20260330-143000', 'issue-42', expect.arrayContaining([
      expect.objectContaining({ step: 'learn', issueNum: 42 }),
      expect.objectContaining({ step: 'assumptions', issueNum: 42 }),
    ]));
    expect(mockBuildStageTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ output: 'Learning output' }),
      'learn',
      expect.any(Object),
      expect.objectContaining({ issueNum: 42 }),
    );
    expect(mockBuildStageTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ output: 'Assumed the existing API contract remains stable.' }),
      'assumptions',
      expect.any(Object),
      expect.objectContaining({ issueNum: 42 }),
    );
    expect(mockWriteStageTelemetry).toHaveBeenCalled();
    expect(mockRecordSessionBackgroundTaskError).not.toHaveBeenCalled();
  });

  test('keeps background failures non-fatal and available for session-end recording', async () => {
    const session = makeSession();
    mockExtractLearnings.mockRejectedValueOnce(new Error('learning agent failed'));
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'assumptions prompt') throw new Error('assumptions agent failed');
      return { exitCode: 0, output: 'Agent output', duration: 5000 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({ autoMerge: true }), session);
    const settled = await Promise.allSettled(session.pendingBackgroundTasks?.map((task) => task.promise) ?? []);

    expect(result.status).toBe('success');
    expect(settled.map((entry) => entry.status)).toEqual(['rejected', 'rejected']);
    expect(mockSaveResult).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      status: 'success',
    }));
  });

  test.each([
    { scenario: 'auto-merge is disabled', autoMerge: false, sessionWorktreeAvailable: true },
    { scenario: 'the session checkout is unavailable', autoMerge: true, sessionWorktreeAvailable: false },
  ])('keeps synchronous issue-PR learning commits when $scenario', async ({ autoMerge, sessionWorktreeAvailable }) => {
    const learningPath = '/tmp/worktree/.alpha-loop/learnings/issue-42-20260101-000000.md';
    mockExtractLearnings.mockResolvedValueOnce(learningPath);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.startsWith('git diff --cached --name-only --')) {
        return { stdout: '.alpha-loop/learnings/issue-42-20260101-000000.md', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const session = makeSession();
    if (!sessionWorktreeAvailable) delete session.worktreePath;
    await processIssue(42, 'Test issue', 'Issue body', makeConfig({ autoMerge }), session);

    expect(mockExtractLearnings).toHaveBeenCalledWith(expect.objectContaining({
      outputRoot: '/tmp/worktree',
      agentCwd: '/tmp/worktree',
    }));
    expect(mockExec).toHaveBeenCalledWith(
      expect.stringContaining("git commit -m 'chore: add learning artifact for issue #42'"),
      { cwd: '/tmp/worktree' },
    );
    const learningCommitOrder = mockExec.mock.calls.findIndex(([cmd]) =>
      String(cmd).startsWith("git commit -m 'chore: add learning artifact for issue #42'"),
    );
    expect(learningCommitOrder).toBeGreaterThanOrEqual(0);
    expect(mockExec.mock.invocationCallOrder[learningCommitOrder]).toBeLessThan(
      mockCreatePR.mock.invocationCallOrder[0],
    );
    expect(session.pendingBackgroundTasks?.map((task) => task.stage)).toEqual(['assumptions']);
  });

  test('uses per-step pipeline agents for plan, implementation, and review', async () => {
    await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      agent: 'codex',
      model: 'gpt-5.4',
      reviewModel: 'gpt-5.4',
      pipeline: {
        plan: { agent: 'claude', model: 'claude-opus-4-6' },
        implement: { agent: 'codex', model: 'gpt-5.4' },
        review: { agent: 'claude', model: 'claude-sonnet-4-6' },
      },
    }), makeSession());

    const planCall = mockSpawnAgent.mock.calls.find(
      (call: any[]) => call[0].prompt === 'structured implementation plan prompt',
    );
    const implementCall = mockSpawnAgent.mock.calls.find(
      (call: any[]) => call[0].prompt === 'implement prompt',
    );
    const reviewCall = mockSpawnAgent.mock.calls.find(
      (call: any[]) => call[0].prompt === 'review prompt',
    );

    expect(planCall?.[0]).toEqual(expect.objectContaining({
      agent: 'claude',
      model: 'claude-opus-4-6',
    }));
    expect(implementCall?.[0]).toEqual(expect.objectContaining({
      agent: 'codex',
      model: 'gpt-5.4',
    }));
    expect(reviewCall?.[0]).toEqual(expect.objectContaining({
      agent: 'claude',
      model: 'claude-sonnet-4-6',
    }));
  });

  test('uses test_fix pipeline override for failing test repair', async () => {
    let testAttempt = 0;
    mockRunTests.mockImplementation(() => {
      testAttempt++;
      return testAttempt === 1
        ? { passed: false, output: 'First attempt failed' }
        : { passed: true, output: 'Tests passed on retry' };
    });

    await processIssue(42, 'Test issue', 'Issue body', makeConfig({
      agent: 'claude',
      model: 'opus',
      pipeline: {
        test_fix: { agent: 'codex', model: 'gpt-5.4-mini' },
      },
    }), makeSession());

    const fixCall = mockSpawnAgent.mock.calls.find(
      (call: any[]) => call[0].prompt?.includes('Tests are failing for issue #42'),
    );
    expect(fixCall?.[0]).toEqual(expect.objectContaining({
      agent: 'codex',
      model: 'gpt-5.4-mini',
      resume: true,
    }));
  });

  test('passes epic context into plan, implementation, review, and learning stages', async () => {
    await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession(), { epicContext });

    expect(mockBuildIssuePlanPrompt).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
    expect(mockBuildImplementPrompt).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
    expect(mockBuildReviewPrompt).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
    expect(mockExtractLearnings).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
  });

  test('passes resume context and saved worktree hints into resumed implementation', async () => {
    await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession(), {
      resumeStage: 'implementation',
      resumeContext: '## New feedback\nPlease change the button copy.',
      existingPrUrl: 'https://github.com/owner/repo/pull/42',
      savedWorktree: {
        branch: 'agent/custom-42',
        path: '/tmp/worktrees/custom-42',
      },
    });

    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      savedBranch: 'agent/custom-42',
      savedPath: '/tmp/worktrees/custom-42',
    }));
    expect(mockBuildImplementPrompt).toHaveBeenCalledWith(expect.objectContaining({
      resumeContext: '## New feedback\nPlease change the button copy.',
    }));
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      head: 'agent/issue-42',
      body: expect.stringContaining('Test Results'),
    }));
  });

  test('skips implementation and runs verification when resumed feedback is approval', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;

    mockExistsSync.mockImplementation((path: any) => (
      String(path).includes('verify-issue-42.json') || String(path).includes('review-issue-42.json')
    ));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).includes('verify-issue-42.json')) {
        return JSON.stringify({ passed: true, summary: 'QA approval verified', findings: [] });
      }
      if (String(path).includes('review-issue-42.json')) {
        return JSON.stringify({ passed: true, summary: 'Review passed', findings: [] });
      }
      return '';
    });
    mockRunVerify.mockResolvedValue({ passed: true, skipped: false, output: 'Status: PASS' });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({ skipVerify: false }), makeSession(), {
      resumeStage: 'verification',
      resumeContext: 'Human approved QA.',
    });

    expect(result.status).toBe('success');
    expect(mockBuildImplementPrompt).not.toHaveBeenCalled();
    expect(mockRunVerify).toHaveBeenCalledWith(expect.objectContaining({
      resumeContext: 'Human approved QA.',
    }));
    const implementCalls = mockSpawnAgent.mock.calls.filter(
      (call: any[]) => call[0].prompt === 'implement prompt',
    );
    expect(implementCalls).toHaveLength(0);
  });

  test('does not pass epic context when pipeline options are omitted', async () => {
    await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(mockBuildIssuePlanPrompt.mock.calls[0][0]).not.toHaveProperty('epicContext');
    expect(mockBuildImplementPrompt.mock.calls[0][0]).not.toHaveProperty('epicContext');
    expect(mockBuildReviewPrompt.mock.calls[0][0]).not.toHaveProperty('epicContext');
    expect(mockExtractLearnings.mock.calls[0][0]).not.toHaveProperty('epicContext');
  });

  test('prompt traces contain epic context only when provided', async () => {
    mockBuildIssuePlanPrompt.mockImplementationOnce((options: any) =>
      options.epicContext ? 'plan prompt\n## Parent Epic Context' : 'plan prompt',
    );
    mockBuildImplementPrompt.mockImplementationOnce((options: any) =>
      options.epicContext ? 'implement prompt\n## Parent Epic Context' : 'implement prompt',
    );
    mockBuildReviewPrompt.mockImplementationOnce((options: any) =>
      options.epicContext ? 'review prompt\n## Parent Epic Context' : 'review prompt',
    );

    await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession(), { epicContext });

    const promptTraceBodies = mockWriteTraceToSubdir.mock.calls
      .filter((call) => call[1] === 'prompts')
      .map((call) => String(call[3]));

    expect(promptTraceBodies.some((body) => body.includes('## Parent Epic Context'))).toBe(true);

    jest.clearAllMocks();
    mockBuildIssuePlanPrompt.mockReturnValue('structured implementation plan prompt');
    mockBuildImplementPrompt.mockReturnValue('implement prompt');
    mockBuildReviewPrompt.mockReturnValue('review prompt');

    await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    const nonEpicPromptTraceBodies = mockWriteTraceToSubdir.mock.calls
      .filter((call) => call[1] === 'prompts')
      .map((call) => String(call[3]));
    expect(nonEpicPromptTraceBodies.every((body) => !body.includes('## Parent Epic Context'))).toBe(true);
  });

  test('passes epic context into runVerify when plan requires verification', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;

    mockExistsSync.mockImplementation((path: any) => (
      String(path).includes('plan-issue-42.json') || String(path).includes('review-issue-42.json')
    ));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).includes('plan-issue-42.json')) {
        return JSON.stringify({
          summary: 'Plan',
          files: ['src/index.ts'],
          implementation: 'Implement it',
          testing: { needed: false, reason: 'Covered by verification' },
          verification: { needed: true, method: 'playwright', instructions: 'Open app', reason: 'Runtime behavior' },
        });
      }
      if (String(path).includes('review-issue-42.json')) {
        return JSON.stringify({ passed: true, summary: 'Review passed', findings: [] });
      }
      return '';
    });
    mockRunVerify.mockResolvedValue({ passed: true, skipped: false, output: 'Status: PASS' });

    await processIssue(42, 'Test issue', 'Issue body', makeConfig({ skipVerify: false }), makeSession(), { epicContext });

    expect(mockRunVerify).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
  });

  test('continues from verify-fix into PR creation when verification passes on retry', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;

    mockExistsSync.mockImplementation((path: any) => (
      String(path).includes('plan-issue-42.json') || String(path).includes('review-issue-42.json')
    ));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).includes('plan-issue-42.json')) {
        return JSON.stringify({
          summary: 'Plan with live verification',
          files: ['src/index.ts'],
          implementation: 'Implement it',
          testing: { needed: false, reason: 'Verified live' },
          verification: { needed: true, method: 'playwright', instructions: 'Open app', reason: 'Runtime behavior' },
        });
      }
      if (String(path).includes('review-issue-42.json')) {
        return JSON.stringify({ passed: true, summary: 'Review passed', findings: [] });
      }
      return '';
    });

    let verifyAttempt = 0;
    mockRunVerify.mockImplementation(async () => {
      verifyAttempt++;
      if (verifyAttempt === 1) {
        return { passed: false, skipped: false, output: 'Verification failed' };
      }
      return { passed: true, skipped: false, output: 'Verification passed' };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({ skipVerify: false }), makeSession());

    expect(result.status).toBe('success');
    expect(mockRunVerify).toHaveBeenCalledTimes(2);
    expect(mockCreatePR).toHaveBeenCalled();

    const verifyFixCallIndex = (mockSpawnAgent as jest.Mock).mock.calls.findIndex(
      (call: any[]) => (call[0] as any).prompt?.includes('Live verification failed for issue #42'),
    );
    expect(verifyFixCallIndex).toBeGreaterThanOrEqual(0);
    const verifyFixOptions = (mockSpawnAgent as jest.Mock).mock.calls[verifyFixCallIndex][0] as any;
    expect(verifyFixOptions.resume).toBe(true);
    expect(verifyFixOptions.resultGraceMs).toBe(60_000);

    expect(mockCreatePR.mock.invocationCallOrder[0]).toBeGreaterThan(
      (mockSpawnAgent as jest.Mock).mock.invocationCallOrder[verifyFixCallIndex],
    );
  });

  test('records a QA pause instead of failing when the session is already paused for human input (verify exhausted, PR exists)', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;

    mockExistsSync.mockImplementation((path: any) => String(path).includes('plan-issue-42.json'));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).includes('plan-issue-42.json')) {
        return JSON.stringify({
          summary: 'Plan with live verification and human QA',
          files: ['src/index.ts'],
          implementation: 'Implement it',
          testing: { needed: false, reason: 'Verified live' },
          verification: { needed: true, method: 'playwright', instructions: 'Open app', reason: 'Runtime behavior' },
          qa: { needed: true, checklist: ['Open the preview and confirm the flow'], reason: 'Subjective UI check' },
        });
      }
      return '';
    });

    // Every live-verification attempt fails, so the pipeline exhausts maxTestRetries
    // and proceeds to PR creation + the QA pause with verifyPassing=false.
    mockRunVerify.mockResolvedValue({ passed: false, skipped: false, output: 'Verification failed' });

    // Run the REAL session-level state machine behind the mocked session module:
    // an earlier sub-issue of the same epic session already paused it for human input.
    const { applyHumanFeedbackTransition } = jest.requireActual('../../src/lib/session-state');
    let manifest: any = applyHumanFeedbackTransition(
      { status: 'running', stage: 'implement' },
      { to: 'human_input_requested', reason: 'Sub-issue #606 needs a product decision', issueNum: 606 },
    );
    mockTransitionHumanFeedbackSessionStatus.mockImplementation((_session: any, input: any) => {
      manifest = applyHumanFeedbackTransition(manifest, input);
      return manifest;
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig({ skipVerify: false }), makeSession());

    expect(mockRunVerify).toHaveBeenCalledTimes(3);
    expect(mockCreatePR).toHaveBeenCalled();

    // The issue must surface as paused-for-QA with its PR, not as failed.
    expect(result.status).toBe('waiting');
    expect(result.waitingStatus).toBe('qa_requested');
    expect(result.prUrl).toBe('https://github.com/owner/repo/pull/1');
    expect(manifest.feedback.currentStatus).toBe('qa_requested');
    expect(mockRecordSessionIssue).toHaveBeenCalledWith(expect.anything(), 42, expect.objectContaining({
      status: 'qa_requested',
      prUrl: 'https://github.com/owner/repo/pull/1',
    }));
    expect(mockWriteCrashMarker).not.toHaveBeenCalled();
    expect(labelIssue).not.toHaveBeenCalledWith('owner/repo', 42, 'failed', expect.anything());
  });

  test('returns failure and labels failed when implementation fails', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      // Plan succeeds, implement fails
      if (options.prompt === 'implement prompt') {
        return { exitCode: 1, output: 'Error', duration: 1000 };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(result.failureReason).toBe('permanent');
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'failed', 'in-progress');
    expect(commentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('failed during implementation'));
    expect(mockCleanupWorktree).toHaveBeenCalled();
  });

  test('re-queues without comments or WIP commits when authentication is lost during implementation', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'implement prompt') {
        return {
          exitCode: 1,
          output: 'Failed to authenticate: OAuth session expired and could not be refreshed',
          duration: 350,
        };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(result.failureReason).toBe('agent-unavailable');
    expect(result.agentFailure).toEqual(expect.objectContaining({
      kind: 'authentication',
      fingerprint: 'authentication:oauth-session-expired',
    }));
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 42, 'Todo');
    expect(commentIssue).not.toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('failed during implementation'));
    expect(mockExec.mock.calls.some(([command]) => String(command).includes('wip: partial implementation'))).toBe(false);
  });

  test('stops before implementation when authentication is lost during planning', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt?.includes('structured implementation plan')) {
        return {
          exitCode: 1,
          output: 'Failed to authenticate: OAuth session expired and could not be refreshed',
          duration: 300,
        };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.failureReason).toBe('agent-unavailable');
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(commentIssue).not.toHaveBeenCalled();
  });

  test('re-queues and suppresses the issue PR when authentication is lost during review', async () => {
    mockCleanupWorktree.mockRejectedValueOnce(new Error('git worktree cleanup failed'));
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'review prompt') {
        return {
          exitCode: 1,
          output: 'Failed to authenticate: OAuth session expired and could not be refreshed',
          duration: 300,
        };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.failureReason).toBe('agent-unavailable');
    expect(result.agentFailure).toEqual(expect.objectContaining({
      kind: 'authentication',
      fingerprint: 'authentication:oauth-session-expired',
    }));
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 42, 'Todo');
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(commentIssue).not.toHaveBeenCalled();
  });

  test('re-queues and suppresses the issue PR when authentication is lost during live verification', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    (existsSync as jest.Mock).mockImplementation((path: unknown) => (
      String(path).includes('plan-issue-42.json') || String(path).includes('review-issue-42.json')
    ));
    (readFileSync as jest.Mock).mockImplementation((path: unknown) => {
      if (String(path).includes('plan-issue-42.json')) {
        return JSON.stringify({
          summary: 'Plan with live verification',
          files: [],
          implementation: 'Implement it',
          testing: { needed: false, reason: 'Verified live' },
          verification: { needed: true, method: 'playwright', reason: 'Runtime behavior' },
        });
      }
      if (String(path).includes('review-issue-42.json')) {
        return JSON.stringify({ passed: true, summary: 'Review passed', findings: [] });
      }
      return '';
    });
    mockRunVerify.mockResolvedValue({
      passed: false,
      skipped: false,
      output: 'Failed to authenticate: OAuth session expired and could not be refreshed',
    });

    const result = await processIssue(
      42,
      'Test issue',
      'Body',
      makeConfig({ skipVerify: false }),
      makeSession(),
    );

    expect(mockRunVerify).toHaveBeenCalledTimes(1);
    expect(result.failureReason).toBe('agent-unavailable');
    expect(result.agentFailure?.kind).toBe('authentication');
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(mockCreatePR).not.toHaveBeenCalled();
  });

  test('promotes matching instant plan and implementation exits to agent unavailable', async () => {
    mockSpawnAgent.mockResolvedValue({
      exitCode: 1,
      output: 'CLI transport failed with invariant alpha',
      duration: 250,
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(mockSpawnAgent).toHaveBeenCalledTimes(2);
    expect(result.failureReason).toBe('agent-unavailable');
    expect(result.agentFailure).toEqual(expect.objectContaining({
      kind: 'execution',
      fingerprint: expect.stringMatching(/^execution:/),
    }));
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(commentIssue).not.toHaveBeenCalled();
    expect(mockExec.mock.calls.some(([command]) => String(command).includes('wip: partial implementation'))).toBe(false);
  });

  test('re-queues issue on transient error (usage limit) during implementation', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'implement prompt') {
        return { exitCode: 1, output: "ERROR: You've hit your usage limit. Try again at 5:39 PM.", duration: 1000 };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(result.failureReason).toBe('transient');
    // Should re-queue with ready label, not failed
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 42, 'Todo');
    // Should NOT comment about failure
    expect(commentIssue).not.toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('failed during implementation'));
  });

  test('does NOT re-queue on timeout (timeout is not transient)', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'implement prompt') {
        return { exitCode: 1, output: 'some output\n[TIMEOUT] Agent killed after exceeding time limit.', duration: 1800000 };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(result.failureReason).toBe('permanent');
    // Should label as failed, NOT re-queue
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'failed', 'in-progress');
  });

  test('does NOT re-queue when transient keywords appear only in code the agent wrote', async () => {
    // Agent wrote an exceptions.py containing "rate limit" and "capacity" in docstrings,
    // but the actual error was a timeout — not a transient API error.
    const codeOutput = 'class TransientError(AgentError):\n    """Retryable error — network timeouts, rate limits, temporary DB failures."""\n';
    const paddedOutput = codeOutput + 'x'.repeat(3000) + '\nError: implementation failed';
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'implement prompt') {
        return { exitCode: 1, output: paddedOutput, duration: 1000 };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    // The "rate limit" text is in the code, not the tail — should be permanent failure
    expect(result.failureReason).toBe('permanent');
  });

  test('re-queues issue on transient error during planning', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt?.includes('structured implementation plan')) {
        return { exitCode: 1, output: "ERROR: You've hit your usage limit.", duration: 500 };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(result.failureReason).toBe('transient');
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
  });

  test('retries tests up to maxTestRetries with fix agent', async () => {
    let testAttempt = 0;
    mockRunTests.mockImplementation(() => {
      testAttempt++;
      if (testAttempt < 3) {
        return { passed: false, output: `Fail attempt ${testAttempt}` };
      }
      return { passed: true, output: 'Tests passed on retry' };
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig({ maxTestRetries: 3 }), makeSession());

    expect(result.status).toBe('success');
    expect(result.testsPassing).toBe(true);
    // Tests called 3 times (initial + 2 retries)
    expect(mockRunTests).toHaveBeenCalledTimes(3);
    // Fix agent called 2 times (after failures 1 and 2)
    // spawnAgent is called for: plan, implement, fix1, fix2, review = 5 times
    const fixCalls = (mockSpawnAgent as jest.Mock).mock.calls.filter(
      (call: any[]) => (call[0] as any).prompt?.includes('Tests are failing'),
    );
    expect(fixCalls).toHaveLength(2);
    // Fix calls should use session resume
    for (const call of fixCalls) {
      expect((call[0] as any).resume).toBe(true);
    }
  });

  test('dry run mode logs without executing side effects', async () => {
    const result = await processIssue(42, 'Test issue', 'Body', makeConfig({ dryRun: true }), makeSession());

    expect(result.issueNum).toBe(42);
    // Should not call GitHub APIs
    expect(updateProjectStatus).not.toHaveBeenCalled();
    expect(labelIssue).not.toHaveBeenCalled();
    // Should not create PR
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(mockSaveResult).not.toHaveBeenCalled();
    expect(mockWriteTraceToSubdir).not.toHaveBeenCalled();
  });

  test('returns failure and re-queues when worktree setup fails', async () => {
    mockSetupWorktree.mockRejectedValue(new Error('git lock'));

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    // Should re-queue (label back to ready) instead of marking as failed
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 42, 'Todo');
  });

  test('writes a recoverable crash marker when a post-commit pipeline step throws', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;
    const session = makeSession();

    mockExistsSync.mockImplementation((path: any) => String(path).includes('plan-issue-42.json'));
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).includes('plan-issue-42.json')) {
        return JSON.stringify({
          summary: 'Plan with live verification',
          files: ['src/index.ts'],
          implementation: 'Implement it',
          testing: { needed: false, reason: 'Covered by verification' },
          verification: { needed: true, method: 'playwright', instructions: 'Open app', reason: 'Runtime behavior' },
        });
      }
      return '';
    });
    mockWorktreeHasCommits.mockReturnValue(1);
    mockRunVerify.mockRejectedValueOnce(new Error('review browser crashed'));

    await expect(
      processIssue(42, 'Test issue', 'Body', makeConfig({ skipVerify: false }), session),
    ).rejects.toThrow('review browser crashed');

    expect(mockWriteCrashMarker).toHaveBeenCalledWith(session, expect.objectContaining({
      issueNum: 42,
      step: 'verify',
      branch: 'agent/issue-42',
      hasCommits: true,
      error: 'review browser crashed',
      recoverable: true,
    }));
    expect(mockSaveResult).not.toHaveBeenCalled();
  });

  test('creates PR with review report and test output', async () => {
    mockSpawnAgent.mockResolvedValue({ exitCode: 0, output: 'Review: all good', duration: 1000 });

    await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      repo: 'owner/repo',
      head: 'agent/issue-42',
      title: expect.stringContaining('closes #42'),
      body: expect.stringContaining('Test Results'),
    }));
  });

  test('uses one preserved fix prefix for prompts, fallback commits, and the PR', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git status --porcelain') {
        return { stdout: ' M src/lib/pipeline.ts\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    await processIssue(
      410,
      'fix: Correct release classification',
      'Body',
      makeConfig(),
      makeSession(),
      { issueLabels: ['bug'] },
    );

    expect(mockBuildImplementPrompt).toHaveBeenCalledWith(expect.objectContaining({
      labels: ['bug'],
    }));
    expect(mockExec).toHaveBeenCalledWith(
      "git commit -m 'fix: Correct release classification (closes #410)'",
      { cwd: '/tmp/worktree' },
    );
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      title: 'fix: Correct release classification (closes #410)',
    }));
  });

  test('review gate loops back to implementer when review fails', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    const mockExistsSync = existsSync as jest.MockedFunction<typeof import('node:fs').existsSync>;
    const mockReadFileSync = readFileSync as jest.MockedFunction<typeof import('node:fs').readFileSync>;

    // First review call: review gate says failed. Second: passed.
    let reviewCallCount = 0;
    mockExistsSync.mockImplementation((path: any) => {
      if (String(path).includes('review-issue-42.json')) return true;
      return false;
    });
    mockReadFileSync.mockImplementation((path: any) => {
      if (String(path).includes('review-issue-42.json')) {
        reviewCallCount++;
        if (reviewCallCount === 1) {
          return JSON.stringify({
            passed: false,
            summary: 'Scope drift detected',
            findings: [{ severity: 'critical', description: 'Unrelated files changed', fixed: false, file: 'globals.css' }],
          });
        }
        return JSON.stringify({ passed: true, summary: 'All issues fixed', findings: [] });
      }
      return '';
    });

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig(), makeSession());

    expect(result.status).toBe('success');
    // Should have called spawnAgent for: plan, implement, review1, fix, review2 = 5+ calls
    // The fix call should use resume
    const fixCalls = (mockSpawnAgent as jest.Mock).mock.calls.filter(
      (call: any[]) => (call[0] as any).prompt?.includes('code review for issue #42 found problems'),
    );
    expect(fixCalls.length).toBeGreaterThanOrEqual(1);
    expect(fixCalls[0][0].resume).toBe(true);
  });

  test('skips auto-merge when tests are failing', async () => {
    mockRunTests.mockReturnValue({ passed: false, output: 'Tests failed' });

    await processIssue(42, 'Test issue', 'Body', makeConfig({ autoMerge: true }), makeSession());
    // PR should still be created
    expect(mockCreatePR).toHaveBeenCalled();
    // But mergePR should NOT be called
    expect(mockMergePR).not.toHaveBeenCalled();
  });

  test('preserves worktree when auto-merge fails', async () => {
    mockMergePR.mockResolvedValue(false);

    const result = await processIssue(42, 'Test issue', 'Body', makeConfig({ autoMerge: true }), makeSession());

    expect(result.status).toBe('failure');
    // Cleanup should be called with preserveIfCommits: true
    expect(mockCleanupWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ preserveIfCommits: true }),
    );
    expect(mockLog.success).not.toHaveBeenCalledWith(expect.stringContaining('Issue #42 processed'));
  });

  test('refreshes the session branch only inside its worktree after auto-merge', async () => {
    await processIssue(42, 'Test issue', 'Body', makeConfig({ autoMerge: true, skipQa: true }), makeSession());

    expect(mockMergePR).toHaveBeenCalled();
    expect(mockExec).toHaveBeenCalledWith('git fetch origin', { cwd: process.cwd() });
    expect(mockExec).toHaveBeenCalledWith(
      "git pull origin 'session/20260330-143000' --no-edit --autostash",
      { cwd: '/tmp/session-worktree' },
    );
    expect(mockExec.mock.calls.some(([cmd, options]) => (
      String(cmd).startsWith('git checkout') && options?.cwd === process.cwd()
    ))).toBe(false);
  });

  test('preserves worktree when tests fail and auto-merge is enabled', async () => {
    mockRunTests.mockReturnValue({ passed: false, output: 'Tests failed' });

    await processIssue(42, 'Test issue', 'Body', makeConfig({ autoMerge: true }), makeSession());

    // Cleanup should preserve commits since merge didn't happen
    expect(mockCleanupWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ preserveIfCommits: true }),
    );
  });
});

describe('processIssue — retry-with-escalation', () => {
  const mockedConfigModule = require('../../src/lib/config');
  const routedConfig = () => makeConfig({
    routing: {
      profile: 'hybrid-v1',
      endpoints: {
        anthropic: { type: 'anthropic' as const, base_url: 'https://api.anthropic.com' },
        lmstudio_local: { type: 'anthropic_compat' as const, base_url: 'http://localhost:1234' },
      },
      stages: {
        plan: { model: 'claude-opus-4-7', endpoint: 'anthropic' },
        build: { model: 'qwen3-coder-30b-a3b', endpoint: 'lmstudio_local' },
      },
      fallback: {
        on_tool_error: 'escalate',
        escalate_to: { model: 'claude-sonnet-4-6', endpoint: 'anthropic' },
      },
    },
  });

  const { EscalationTracker } = require('../../src/lib/escalation');

  beforeEach(() => {
    mockedConfigModule.getFallbackPolicy.mockReset();
    mockedConfigModule.resolveRoutingStage.mockReset();
    mockedConfigModule.getFallbackPolicy.mockReturnValue(null);
    mockedConfigModule.resolveRoutingStage.mockReturnValue(undefined);
  });

  test('re-invokes the build stage with escalate_to after 2 tool errors in one turn', async () => {
    mockedConfigModule.getFallbackPolicy.mockReturnValue({
      on_tool_error: 'escalate',
      escalate_to: { model: 'claude-sonnet-4-6', endpoint: 'anthropic' },
      escalation_window_issues: 10,
      escalation_error_threshold: 0.08,
      escalation_revert_ms: 86_400_000,
    });
    mockedConfigModule.resolveRoutingStage.mockImplementation((_c: any, stage: string) => {
      if (stage === 'build') return { model: 'qwen3-coder-30b-a3b', endpoint: { type: 'anthropic_compat', base_url: 'http://localhost:1234' } };
      return undefined;
    });

    const errorOutput = 'SyntaxError: Unexpected token } in JSON\nunknown tool: frobnicate\n';
    mockSpawnAgent.mockImplementation(async (options: any) => {
      if (options.prompt === 'implement prompt' && options.model === 'qwen3-coder-30b-a3b') {
        return { exitCode: 0, output: errorOutput, duration: 100 };
      }
      return { exitCode: 0, output: 'ok', duration: 100 };
    });

    const tracker = new EscalationTracker({ statePath: null, now: () => 1_000_000 });
    const result = await (processIssue as any)(42, 'Test', 'Body', routedConfig(), makeSession(), tracker);

    const buildCalls = (mockSpawnAgent as jest.Mock).mock.calls.filter(
      (c: any[]) => c[0].prompt === 'implement prompt',
    );
    // First call with primary, second call with escalated model
    expect(buildCalls.length).toBe(2);
    expect(buildCalls[0][0].model).toBe('qwen3-coder-30b-a3b');
    expect(buildCalls[1][0].model).toBe('claude-sonnet-4-6');

    // Escalation event captured on the result
    expect(result.escalationEvents).toBeDefined();
    const esc = result.escalationEvents!.find((e: any) => e.type === 'escalation');
    expect(esc).toBeDefined();
    expect(esc!.stage).toBe('build');
    expect(esc!.from_model).toBe('qwen3-coder-30b-a3b');
    expect(esc!.to_model).toBe('claude-sonnet-4-6');
  });

  test('does not escalate when on_tool_error === "fail"', async () => {
    mockedConfigModule.getFallbackPolicy.mockReturnValue({
      on_tool_error: 'fail',
      escalate_to: { model: 'claude-sonnet-4-6', endpoint: 'anthropic' },
      escalation_window_issues: 10,
      escalation_error_threshold: 0.08,
      escalation_revert_ms: 86_400_000,
    });
    mockedConfigModule.resolveRoutingStage.mockImplementation((_c: any, stage: string) => {
      if (stage === 'build') return { model: 'qwen3-coder-30b-a3b', endpoint: { type: 'anthropic_compat', base_url: 'http://localhost:1234' } };
      return undefined;
    });

    const errorOutput = 'SyntaxError: Unexpected token\nunknown tool: foo\n';
    mockSpawnAgent.mockImplementation(async (options: any) => {
      if (options.prompt === 'implement prompt') {
        return { exitCode: 0, output: errorOutput, duration: 100 };
      }
      return { exitCode: 0, output: 'ok', duration: 100 };
    });

    const tracker = new EscalationTracker({ statePath: null, now: () => 1_000_000 });
    const result = await (processIssue as any)(42, 'Test', 'Body', routedConfig(), makeSession(), tracker);

    const buildCalls = (mockSpawnAgent as jest.Mock).mock.calls.filter(
      (c: any[]) => c[0].prompt === 'implement prompt',
    );
    // on_tool_error === 'fail' — no retry, single invocation
    expect(buildCalls.length).toBe(1);
    // No escalation event
    const esc = (result.escalationEvents ?? []).find((e: any) => e.type === 'escalation');
    expect(esc).toBeUndefined();
  });

  test('subsequent turn reverts to primary — escalation is single-turn scoped', async () => {
    mockedConfigModule.getFallbackPolicy.mockReturnValue({
      on_tool_error: 'escalate',
      escalate_to: { model: 'claude-sonnet-4-6', endpoint: 'anthropic' },
      escalation_window_issues: 10,
      escalation_error_threshold: 0.08,
      escalation_revert_ms: 86_400_000,
    });
    mockedConfigModule.resolveRoutingStage.mockImplementation((_c: any, stage: string) => {
      if (stage === 'build') return { model: 'qwen3-coder-30b-a3b', endpoint: { type: 'anthropic_compat', base_url: 'http://localhost:1234' } };
      return undefined;
    });

    // First build call emits errors (triggers escalation). Test retries cause additional turns.
    let buildCallIdx = 0;
    mockSpawnAgent.mockImplementation(async (options: any) => {
      if (options.prompt === 'implement prompt') {
        buildCallIdx++;
        if (buildCallIdx === 1) {
          // First turn: primary emits errors, will escalate
          return { exitCode: 0, output: 'SyntaxError: x\nZodError: y', duration: 100 };
        }
        // Escalated retry — clean
        return { exitCode: 0, output: 'ok', duration: 100 };
      }
      return { exitCode: 0, output: 'ok', duration: 100 };
    });
    // Tests pass immediately — no test_write stage needed
    mockRunTests.mockReturnValue({ passed: true, output: 'ok' });

    const tracker = new EscalationTracker({ statePath: null, now: () => 1_000_000 });
    await (processIssue as any)(42, 'Test', 'Body', routedConfig(), makeSession(), tracker);

    // After escalation, the tracker should have recorded one turn for 'build' stage
    expect(tracker.errorRate('build')).toBeGreaterThan(0);
  });

  test('stage pinned to fallback emits stage_revert_active when >threshold', async () => {
    mockedConfigModule.getFallbackPolicy.mockReturnValue({
      on_tool_error: 'escalate',
      escalate_to: { model: 'claude-sonnet-4-6', endpoint: 'anthropic' },
      escalation_window_issues: 10,
      escalation_error_threshold: 0.08,
      escalation_revert_ms: 86_400_000,
    });
    mockedConfigModule.resolveRoutingStage.mockImplementation((_c: any, stage: string) => {
      if (stage === 'build') return { model: 'qwen3-coder-30b-a3b', endpoint: { type: 'anthropic_compat', base_url: 'http://localhost:1234' } };
      return undefined;
    });

    const tracker = new EscalationTracker({ statePath: null, now: () => 1_000_000 });
    // Pre-fill the tracker so the build stage is already pinned
    tracker.markRevert('build', 1_000_000 + 60 * 60 * 1000);

    mockSpawnAgent.mockResolvedValue({ exitCode: 0, output: 'ok', duration: 100 });

    const result = await (processIssue as any)(42, 'Test', 'Body', routedConfig(), makeSession(), tracker);

    // The build stage call should go directly to the fallback model
    const buildCalls = (mockSpawnAgent as jest.Mock).mock.calls.filter(
      (c: any[]) => c[0].prompt === 'implement prompt',
    );
    expect(buildCalls[0][0].model).toBe('claude-sonnet-4-6');

    // stage_revert_active event recorded
    const revertEvent = (result.escalationEvents ?? []).find((e: any) => e.type === 'stage_revert_active');
    expect(revertEvent).toBeDefined();
    expect(revertEvent!.stage).toBe('build');
  });

  test('crossing the rolling error threshold emits stage_revert + needs_human_input', async () => {
    mockedConfigModule.getFallbackPolicy.mockReturnValue({
      on_tool_error: 'escalate',
      escalate_to: { model: 'claude-sonnet-4-6', endpoint: 'anthropic' },
      escalation_window_issues: 4,
      escalation_error_threshold: 0.08,
      escalation_revert_ms: 86_400_000,
    });
    mockedConfigModule.resolveRoutingStage.mockImplementation((_c: any, stage: string) => {
      if (stage === 'build') return { model: 'qwen3-coder-30b-a3b', endpoint: { type: 'anthropic_compat', base_url: 'http://localhost:1234' } };
      return undefined;
    });

    const tracker = new EscalationTracker({ statePath: null, now: () => 1_000_000 });
    // Pre-populate 3 errored turns for 'build' — next errored turn will push rate over 0.08
    for (let i = 0; i < 3; i++) {
      tracker.recordTurn({ stage: 'build', errored: true, escalated: false, windowSize: 4 });
    }

    mockSpawnAgent.mockImplementation(async (options: any) => {
      if (options.prompt === 'implement prompt' && options.model === 'qwen3-coder-30b-a3b') {
        return { exitCode: 0, output: 'SyntaxError: x\nunknown tool: y', duration: 100 };
      }
      return { exitCode: 0, output: 'ok', duration: 100 };
    });

    const result = await (processIssue as any)(42, 'Test', 'Body', routedConfig(), makeSession(), tracker);

    const events = result.escalationEvents ?? [];
    const hasRevert = events.some((e: any) => e.type === 'stage_revert');
    const hasNeedsHuman = events.some((e: any) => e.type === 'needs_human_input');
    expect(hasRevert).toBe(true);
    expect(hasNeedsHuman).toBe(true);
    // Guardrail pin established
    expect(tracker.isStageReverted('build')).toBe(true);
  });
});

describe('processBatch', () => {
  test.each([true, false])('passes current lease permission %s to batch setup', async permission => {
    const config = makeConfig({ batch: true });
    mockAllowDestructive.mockReturnValue(permission);
    await processBatch(batchIssues, config, makeSession());
    expect(mockAllowDestructive).toHaveBeenCalledWith(config, 10);
    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({ issueNum: 10, allowDestructive: permission }));
    const recheck = mockSetupWorktree.mock.calls[0][0].checkDestructivePermission;
    expect(recheck?.()).toBe(permission);
    mockAllowDestructive.mockReturnValue(!permission);
    expect(recheck?.()).toBe(!permission);
  });

  const batchIssues = [
    { number: 10, title: 'Issue 10', body: 'Body 10' },
    { number: 11, title: 'Issue 11', body: 'Body 11' },
  ];

  test('re-queues the entire batch without comments or WIP commits when authentication is lost', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'batch implement prompt') {
        return {
          exitCode: 1,
          output: 'Failed to authenticate: OAuth session expired and could not be refreshed',
          duration: 400,
        };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const results = await processBatch(batchIssues, makeConfig({ batch: true }), makeSession());

    expect(results).toHaveLength(2);
    expect(results.every((result) => result.failureReason === 'agent-unavailable')).toBe(true);
    expect(results.every((result) => result.agentFailure?.kind === 'authentication')).toBe(true);
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 10, 'ready', 'in-progress');
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 11, 'ready', 'in-progress');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 10, 'Todo');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 11, 'Todo');
    expect(commentIssue).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.stringContaining('failed during batch'));
    expect(mockExec.mock.calls.some(([command]) => String(command).includes('wip: partial batch implementation'))).toBe(false);
  });

  test('re-queues the entire batch and suppresses its PR when authentication is lost during review', async () => {
    mockSpawnAgent.mockImplementation(async (options) => {
      if (options.prompt === 'batch review prompt') {
        return {
          exitCode: 1,
          output: 'Failed to authenticate: OAuth session expired and could not be refreshed',
          duration: 400,
        };
      }
      return { exitCode: 0, output: 'OK', duration: 1000 };
    });

    const results = await processBatch(batchIssues, makeConfig({ batch: true }), makeSession());

    expect(results).toHaveLength(2);
    expect(results.every((result) => result.failureReason === 'agent-unavailable')).toBe(true);
    expect(results.every((result) => result.agentFailure?.kind === 'authentication')).toBe(true);
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 10, 'ready', 'in-progress');
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 11, 'ready', 'in-progress');
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(commentIssue).not.toHaveBeenCalled();
  });

  test('blocks batch auto-merge when the review gate artifact is missing', async () => {
    const { existsSync } = require('node:fs');
    (existsSync as jest.Mock).mockReturnValue(false);

    const results = await processBatch(
      batchIssues,
      makeConfig({ autoMerge: true, batch: true, maxTestRetries: 1 }),
      makeSession(),
    );

    expect(results.every((result) => result.status === 'failure')).toBe(true);
    expect(mockMergePR).not.toHaveBeenCalled();
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Batch review did not produce a valid passing gate; blocking PR auto-merge',
    );
  });

  test('re-queues every issue and stops before planning when setup fails', async () => {
    mockSetupWorktree.mockRejectedValue(
      new Error('Setup command failed (exit 1): pnpm browser:prepare'),
    );

    const results = await processBatch(
      batchIssues,
      makeConfig({ batch: true, setupCommand: 'pnpm browser:prepare' }),
      makeSession(),
    );

    expect(results).toHaveLength(2);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ issueNum: 10, failureReason: 'transient' }),
      expect.objectContaining({ issueNum: 11, failureReason: 'transient' }),
    ]));
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(mockRunTests).not.toHaveBeenCalled();
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 10, 'ready', 'in-progress');
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 11, 'ready', 'in-progress');
  });

  test('propagates cancellation into the active agent and starts no later stage', async () => {
    const controller = new AbortController();
    mockSpawnAgent.mockImplementationOnce(async (options) => {
      expect(options.signal).toBe(controller.signal);
      controller.abort(new Error('cancel active batch'));
      return { exitCode: 130, output: '[ABORTED]', duration: 1 };
    });

    await expect(processBatch(
      batchIssues,
      makeConfig({ batch: true }),
      makeSession(),
      { signal: controller.signal },
    )).rejects.toThrow('cancel active batch');

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockBuildBatchImplementPrompt).not.toHaveBeenCalled();
  });

  test('passes epic context into batch prompts, learnings, and PR body', async () => {
    await processBatch(batchIssues, makeConfig({ batch: true }), { ...makeSession(), epic: 195 }, { epicContext });

    expect(mockBuildBatchPlanPrompt).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
    expect(mockBuildBatchImplementPrompt).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
    expect(mockBuildBatchReviewPrompt).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
    expect(mockExtractLearnings).toHaveBeenCalledWith(expect.objectContaining({ epicContext }));
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining('Part of #195'),
    }));
  });

  test('derives batch prompt metadata and PR type from member issues', async () => {
    const issues = [
      { number: 10, title: 'Correct it', body: 'Body', labels: ['bug'] },
      { number: 11, title: 'docs: Explain it', body: 'Body', labels: ['documentation'] },
    ];

    await processBatch(issues, makeConfig({ batch: true }), makeSession());

    expect(mockBuildBatchImplementPrompt).toHaveBeenCalledWith(expect.objectContaining({
      issues: expect.arrayContaining([
        expect.objectContaining({ issueNum: 10, labels: ['bug'] }),
        expect.objectContaining({ issueNum: 11, labels: ['documentation'] }),
      ]),
    }));
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      title: 'fix: batch implementation (#10, #11)',
    }));
  });

  test('dry run mode does not save batch results or traces', async () => {
    await processBatch(batchIssues, makeConfig({ batch: true, dryRun: true }), makeSession());

    expect(mockSaveResult).not.toHaveBeenCalled();
    expect(mockWriteTraceToSubdir).not.toHaveBeenCalled();
  });

  test('commits all batch learning artifacts before creating the batch PR', async () => {
    mockExtractLearnings
      .mockResolvedValueOnce('/tmp/worktree/.alpha-loop/learnings/issue-10-20260101-000000.md')
      .mockResolvedValueOnce('/tmp/worktree/.alpha-loop/learnings/issue-11-20260101-000000.md');
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git diff "origin/master...HEAD"') {
        return { stdout: 'diff --git a/src/foo.ts b/src/foo.ts', stderr: '', exitCode: 0 };
      }
      if (cmd.startsWith('git diff --cached --name-only --')) {
        return {
          stdout: [
            '.alpha-loop/learnings/issue-10-20260101-000000.md',
            '.alpha-loop/learnings/issue-11-20260101-000000.md',
          ].join('\n'),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    await processBatch(batchIssues, makeConfig({ batch: true }), makeSession());

    expect(mockExtractLearnings).toHaveBeenCalledTimes(2);
    expect(mockExtractLearnings).toHaveBeenNthCalledWith(1, expect.objectContaining({
      issueNum: 10,
      outputRoot: '/tmp/worktree',
      agentCwd: '/tmp/worktree',
    }));
    expect(mockExtractLearnings).toHaveBeenNthCalledWith(2, expect.objectContaining({
      issueNum: 11,
      outputRoot: '/tmp/worktree',
      agentCwd: '/tmp/worktree',
    }));

    const commitCallIndex = mockExec.mock.calls.findIndex(([cmd]) =>
      String(cmd).startsWith("git commit -m 'chore: add learning artifacts for issues #10, #11'"),
    );
    expect(commitCallIndex).toBeGreaterThanOrEqual(0);
    expect(mockExec.mock.calls[commitCallIndex][0]).toContain('issue-10-20260101-000000.md');
    expect(mockExec.mock.calls[commitCallIndex][0]).toContain('issue-11-20260101-000000.md');
    expect(mockExtractLearnings.mock.invocationCallOrder[1]).toBeLessThan(
      mockExec.mock.invocationCallOrder[commitCallIndex],
    );
    expect(mockExec.mock.invocationCallOrder[commitCallIndex]).toBeLessThan(
      mockCreatePR.mock.invocationCallOrder[0],
    );
  });

  test('skips auto-merge when tests are failing', async () => {
    mockRunTests.mockReturnValue({ passed: false, output: 'Tests failed' });

    const results = await processBatch(batchIssues, makeConfig({ autoMerge: true, batch: true }), makeSession());

    // All results should be failures
    expect(results.every((r) => r.status === 'failure')).toBe(true);
    // PR should still be created
    expect(mockCreatePR).toHaveBeenCalled();
    // But mergePR should NOT be called
    expect(mockMergePR).not.toHaveBeenCalled();
  });

  test('preserves worktree when auto-merge fails', async () => {
    mockMergePR.mockResolvedValue(false);

    const results = await processBatch(batchIssues, makeConfig({ autoMerge: true, batch: true }), makeSession());

    expect(results.every((result) => result.status === 'failure')).toBe(true);
    // Cleanup should preserve commits
    expect(mockCleanupWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ preserveIfCommits: true }),
    );
    expect(mockLog.success).not.toHaveBeenCalledWith(expect.stringContaining('Batch complete'));
  });

  test('cleans up worktree normally after successful merge', async () => {
    await processBatch(batchIssues, makeConfig({ autoMerge: true, batch: true }), makeSession());

    // Merge should have been called
    expect(mockMergePR).toHaveBeenCalled();
    // Cleanup should NOT have preserveIfCommits
    expect(mockCleanupWorktree).toHaveBeenCalledWith(
      expect.not.objectContaining({ preserveIfCommits: true }),
    );
  });
});

describe('buildPRBody', () => {
  const defaultReviewGate = {
    passed: true,
    summary: 'Looks good',
    findings: [],
  };

  test('contains Closes #<issueNum> reference', () => {
    const body = buildPRBody(42, 'My feature', defaultReviewGate, '', true, true, false, '');
    expect(body).toContain('Closes #42');
  });

  test('contains Part of #<epicNum> when epicNum is provided', () => {
    const body = buildPRBody(42, 'My feature', defaultReviewGate, '', true, true, false, '', 165);
    expect(body).toContain('Closes #42');
    expect(body).toContain('Part of #165');
  });

  test('does NOT contain Part of when epicNum is not provided', () => {
    const body = buildPRBody(42, 'My feature', defaultReviewGate, '', true, true, false, '');
    expect(body).not.toContain('Part of');
  });

  test('includes test results section with pass/fail status', () => {
    const body = buildPRBody(42, 'My feature', defaultReviewGate, 'Tests: 10 passed', true, true, false, '');
    expect(body).toContain('Test Results');
    expect(body).toContain('PASS');
  });

  test('shows SKIPPED for verification when verifySkipped is true', () => {
    const body = buildPRBody(42, 'My feature', defaultReviewGate, '', true, false, true, '');
    expect(body).toContain('SKIPPED');
  });

  test('shows FAIL for verification when verifyPassing is false and not skipped', () => {
    const body = buildPRBody(42, 'My feature', defaultReviewGate, '', true, false, false, '');
    expect(body).toContain('FAIL');
  });

  test('includes web app preview, screenshots, browser results, and QA checklist', () => {
    const body = buildPRBody(42, 'My feature', defaultReviewGate, '', true, true, false, '', undefined, {
      previewUrl: 'https://preview.example.test',
      devUrl: 'http://localhost:4321',
      artifactPath: '.alpha-loop/sessions/session/test/web-app-verification/issue-42.json',
      browserResultPath: '.alpha-loop/sessions/session/test/web-app-verification/issue-42.json',
      screenshots: ['.alpha-loop/sessions/session/test/screenshots/issue-42/home-desktop.png'],
      consoleErrors: [],
      networkErrors: [],
      passed: true,
      skipped: false,
      summary: 'Browser verification passed',
      qaChecklist: ['Open preview and check the hero.'],
    });

    expect(body).toContain('## Web App Preview');
    expect(body).toContain('https://preview.example.test');
    expect(body).toContain('home-desktop.png');
    expect(body).toContain('Browser results');
    expect(body).toContain('## Human QA Checklist');
    expect(body).toContain('- [ ] Open preview and check the hero.');
  });
});

describe('processIssue quick mode', () => {
  const quickWorktree = { path: '/tmp/quick-worktree', branch: 'agent/issue-100' };

  test('runs only plan + implement on the shared worktree and defers everything else', async () => {
    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession(), {
      quickWorktree,
    });

    expect(result.status).toBe('success');
    expect(result.testsPassing).toBe(true);
    expect(result.verifySkipped).toBe(true);
    expect(result.prUrl).toBeUndefined();

    // Shared worktree is used as-is — never created or removed per issue
    expect(mockSetupWorktree).not.toHaveBeenCalled();
    expect(mockCleanupWorktree).not.toHaveBeenCalled();
    expect(mockRecordSessionWorktree).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      path: '/tmp/quick-worktree',
      branch: 'agent/issue-100',
    }));

    // Tests, review, verify, learnings, and PR are all deferred
    expect(mockRunTests).not.toHaveBeenCalled();
    expect(mockCreatePR).not.toHaveBeenCalled();
    expect(mockMergePR).not.toHaveBeenCalled();
    expect(mockExtractLearnings).not.toHaveBeenCalled();

    // Exactly two agent sessions: plan + implement
    expect(mockSpawnAgent).toHaveBeenCalledTimes(2);
    const prompts = mockSpawnAgent.mock.calls.map(([opts]) => opts.prompt);
    expect(prompts).toEqual(['structured implementation plan prompt', 'implement prompt']);
    // Both run in the shared worktree
    for (const [opts] of mockSpawnAgent.mock.calls) {
      expect(opts.cwd).toBe('/tmp/quick-worktree');
    }
  });

  test('preserves the shared worktree when implementation fails', async () => {
    mockSpawnAgent
      .mockResolvedValueOnce({ exitCode: 0, output: 'plan ok', duration: 1000 })
      .mockResolvedValueOnce({ exitCode: 1, output: 'implementation exploded', duration: 1000 });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession(), {
      quickWorktree,
    });

    expect(result.status).toBe('failure');
    expect(mockCleanupWorktree).not.toHaveBeenCalled();
  });
});

describe('finalizeQuickRun', () => {
  const issues = [
    { number: 42, title: 'First issue' },
    { number: 43, title: 'Second issue' },
  ];

  test('runs deferred tests once, creates a single PR, and merges it', async () => {
    const result = await finalizeQuickRun({
      issues,
      config: makeConfig({ autoMerge: true }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
      epicNum: 100,
    });

    expect(result.testsPassing).toBe(true);
    expect(result.merged).toBe(true);
    expect(result.prUrl).toBe('https://github.com/owner/repo/pull/1');

    expect(mockRunTests).toHaveBeenCalledTimes(1);
    expect(mockRunTests).toHaveBeenCalledWith(
      '/tmp/quick-worktree',
      expect.any(Object),
      expect.any(String),
      { forceFull: true },
    );
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      base: 'session/20260330-143000',
      head: 'agent/issue-42',
      title: 'chore: quick session for epic #100 (#42, #43)',
    }));
    const prBody = mockCreatePR.mock.calls[0][0].body;
    expect(prBody).toContain('- #42: First issue (closes #42)');
    expect(prBody).toContain('- #43: Second issue (closes #43)');
    expect(prBody).toContain('Part of epic #100');
    expect(mockMergePR).toHaveBeenCalledWith(
      'owner/repo',
      'agent/issue-42',
      'squash',
      expect.objectContaining({ requireChecks: true, onTimeout: 'block' }),
    );
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      worktreePath: '/tmp/quick-worktree',
      preserveIfCommits: false,
    }));
  });

  test('targets the base branch when auto-merge is off and does not merge', async () => {
    const result = await finalizeQuickRun({
      issues,
      config: makeConfig({ autoMerge: false }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    expect(result.merged).toBe(false);
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      base: 'master',
      title: 'chore: quick session (#42, #43)',
    }));
    expect(mockMergePR).not.toHaveBeenCalled();
  });

  test('uses fix for a bug-only quick session so the release remains a patch', async () => {
    await finalizeQuickRun({
      issues: [
        { number: 42, title: 'Correct one', labels: ['bug'] },
        { number: 43, title: 'fix: Correct two', labels: ['bug'] },
      ],
      config: makeConfig({ autoMerge: false }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    const title = mockCreatePR.mock.calls[0][0].title;
    expect(title).toBe('fix: quick session (#42, #43)');
    expect(/^feat(\([^)]+\))?:/m.test(title)).toBe(false);
  });

  test('invokes the fix agent when tests fail, then retries', async () => {
    mockRunTests
      .mockReturnValueOnce({ passed: false, output: '1 test failed' })
      .mockReturnValueOnce({ passed: true, output: 'All tests passed' });

    const result = await finalizeQuickRun({
      issues,
      config: makeConfig({ autoMerge: true }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    expect(result.testsPassing).toBe(true);
    expect(mockRunTests).toHaveBeenCalledTimes(2);
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const fixPrompt = mockSpawnAgent.mock.calls[0][0].prompt;
    expect(fixPrompt).toContain('#42 (First issue)');
    expect(fixPrompt).toContain('1 test failed');
    expect(result.merged).toBe(true);
  });

  test('leaves the PR unmerged and preserves the worktree when tests keep failing', async () => {
    mockRunTests.mockReturnValue({ passed: false, output: 'still failing' });

    const result = await finalizeQuickRun({
      issues,
      config: makeConfig({ autoMerge: true }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    expect(result.testsPassing).toBe(false);
    expect(result.merged).toBe(false);
    expect(mockRunTests).toHaveBeenCalledTimes(3); // maxTestRetries
    expect(mockCreatePR).toHaveBeenCalled();
    expect(mockMergePR).not.toHaveBeenCalled();
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      preserveIfCommits: true,
    }));
  });

  test('treats a missing PR at merge time as unshipped and preserves the worktree', async () => {
    mockMergePR.mockResolvedValue(false);

    const result = await finalizeQuickRun({
      issues,
      config: makeConfig({ autoMerge: true }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    expect(result.merged).toBe(false);
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      worktreePath: '/tmp/quick-worktree',
      preserveIfCommits: true,
    }));
    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'failed', 'in-progress');
    expect(labelIssue).not.toHaveBeenCalledWith('owner/repo', 42, 'in-review', 'in-progress');
    expect(commentIssue).toHaveBeenCalledWith(
      'owner/repo', 42, expect.stringContaining('did not ship this issue'),
    );
  });

  test('dry run skips everything', async () => {
    const result = await finalizeQuickRun({
      issues,
      config: makeConfig({ dryRun: true }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    expect(result.testsPassing).toBe(true);
    expect(mockRunTests).not.toHaveBeenCalled();
    expect(mockCreatePR).not.toHaveBeenCalled();
  });
});

describe('runFullSuiteGate', () => {
  const issues = [{ number: 42, title: 'First issue' }];

  test('forces the full suite and reuses the fix loop', async () => {
    mockRunTests
      .mockReturnValueOnce({ passed: false, output: 'full suite failed' })
      .mockReturnValueOnce({ passed: true, output: 'full suite passed' });

    const result = await runFullSuiteGate({
      issues,
      config: makeConfig({
        testScope: 'changed',
        changedTestCommand: 'pnpm jest --findRelatedTests {files}',
      }),
      session: makeSession(),
      worktreePath: '/tmp/session-worktree',
    });

    expect(result.testsPassing).toBe(true);
    expect(mockRunTests).toHaveBeenCalledTimes(2);
    for (const call of mockRunTests.mock.calls) {
      expect(call[3]).toEqual({ forceFull: true });
    }
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent.mock.calls[0][0].prompt).toContain('full suite failed');
  });
});

describe('auto-commit before pause (sandboxed agents that cannot commit)', () => {
  test('commits implementation work before honoring a pause request', async () => {
    const { existsSync, readFileSync } = require('node:fs');
    // The pause-request file appears only after the implement agent has run
    // (plan is spawnAgent call #1, implement is call #2).
    (existsSync as jest.Mock).mockImplementation((p: unknown) =>
      String(p).endsWith('alpha-loop-pause-request.json') && mockSpawnAgent.mock.calls.length >= 2);
    (readFileSync as jest.Mock).mockImplementation((p: unknown) => {
      if (String(p).endsWith('alpha-loop-pause-request.json')) {
        return JSON.stringify({
          type: 'human_input',
          reason: 'sandbox cannot write the worktree git index',
          question: 'Please create the commit for me.',
          qaChecklist: [],
        });
      }
      return '';
    });
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git status --porcelain') {
        return { stdout: ' M src/lib/thing.ts\n?? alpha-loop-pause-request.json\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    // The issue pauses, but the completed work is committed first — and the
    // pause-request artifact itself is excluded from the commit.
    expect(result.status).toBe('waiting');
    expect(mockExec).toHaveBeenCalledWith(
      "git add -A -- ':(exclude)alpha-loop-pause-request.json' ':(exclude,glob)**/alpha-loop-pause-request.json' .",
      { cwd: '/tmp/worktree' },
    );
    expect(mockExec).toHaveBeenCalledWith(
      "git commit -m 'chore: Test issue (closes #42)'",
      { cwd: '/tmp/worktree' },
    );
  });

  test('never lists the pause-request file among auto-committed paths', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git status --porcelain') {
        return { stdout: '?? alpha-loop-pause-request.json\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    // Only the control-plane file was dirty — nothing to commit.
    expect(result.autoCommittedByPipeline).toBeUndefined();
    expect(mockExec).not.toHaveBeenCalledWith(
      expect.stringContaining("git commit -m 'chore: Test issue (closes #42)'"),
      expect.anything(),
    );
  });
});

describe('quick mode GitHub side effects (deferred honestly)', () => {
  const quickWorktree = { path: '/tmp/quick-worktree', branch: 'agent/issue-100' };

  test('never claims tests passed or moves the issue to in-review before the finalize pass', async () => {
    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession(), {
      quickWorktree,
    });

    expect(result.status).toBe('success');
    expect(mockRunTests).not.toHaveBeenCalled();

    // Step 10 posts only the honest deferred note — no "Tests: PASSING",
    // no in-review label, no In Review project status.
    expect(commentIssue).toHaveBeenCalledWith(
      'owner/repo', 42, expect.stringContaining('deferred to the end-of-run pass'),
    );
    expect(commentIssue).not.toHaveBeenCalledWith(
      'owner/repo', 42, expect.stringContaining('**Tests**: PASSING'),
    );
    expect(labelIssue).not.toHaveBeenCalledWith('owner/repo', 42, 'in-review', expect.anything());
    expect(updateProjectStatus).not.toHaveBeenCalledWith('owner/repo', 1, 'owner', 42, 'In Review');
  });

  test('finalizeQuickRun moves issues to in-review only after a real merge', async () => {
    const issues = [{ number: 42, title: 'First issue' }];
    await finalizeQuickRun({
      issues,
      config: makeConfig({ autoMerge: true }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'in-review', 'in-progress');
    expect(updateProjectStatus).toHaveBeenCalledWith('owner/repo', 1, 'owner', 42, 'In Review');
    expect(commentIssue).toHaveBeenCalledWith(
      'owner/repo', 42, expect.stringContaining('**Tests**: PASSING'),
    );
  });

  test('finalizeQuickRun labels issues failed when the deferred tests never pass', async () => {
    mockRunTests.mockReturnValue({ passed: false, output: 'still failing' });
    const issues = [{ number: 42, title: 'First issue' }];
    await finalizeQuickRun({
      issues,
      config: makeConfig({ autoMerge: true }),
      session: makeSession(),
      worktreePath: '/tmp/quick-worktree',
      worktreeBranch: 'agent/issue-42',
    });

    expect(labelIssue).toHaveBeenCalledWith('owner/repo', 42, 'failed', 'in-progress');
    expect(labelIssue).not.toHaveBeenCalledWith('owner/repo', 42, 'in-review', expect.anything());
    expect(commentIssue).toHaveBeenCalledWith(
      'owner/repo', 42, expect.stringContaining('did not ship this issue'),
    );
  });
});

describe('transient-failure worktree disposition', () => {
  test('a rate-limited implement agent requeues without a wip commit so the worktree is discarded', async () => {
    mockSpawnAgent
      .mockResolvedValueOnce({ exitCode: 0, output: 'plan ok', duration: 100 })
      .mockResolvedValueOnce({ exitCode: 1, output: 'You have hit your usage limit', duration: 100 });
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git status --porcelain') {
        return { stdout: ' M src/foo.ts\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(result.failureReason).toBe('transient');
    // No wip commit: the retry starts fresh, and preserveIfCommits must not
    // pin the worktree (pre-#378 behavior, deliberately restored).
    expect(mockExec).not.toHaveBeenCalledWith(
      expect.stringContaining('wip: partial implementation'),
      expect.anything(),
    );
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      issueNum: 42,
      preserveIfCommits: true,
    }));
  });

  test('a permanently failed implement agent still gets a wip commit for recovery', async () => {
    mockSpawnAgent
      .mockResolvedValueOnce({ exitCode: 0, output: 'plan ok', duration: 100 })
      .mockResolvedValueOnce({ exitCode: 1, output: 'segfault, no retry hints here', duration: 100 });
    mockExec.mockImplementation((cmd: string) => {
      if (cmd === 'git status --porcelain') {
        return { stdout: ' M src/foo.ts\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await processIssue(42, 'Test issue', 'Issue body', makeConfig(), makeSession());

    expect(result.status).toBe('failure');
    expect(result.failureReason).toBe('permanent');
    expect(mockExec).toHaveBeenCalledWith(
      expect.stringContaining('wip: partial implementation of #42'),
      { cwd: '/tmp/worktree' },
    );
  });
});
