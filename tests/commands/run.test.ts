import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { formatEpicPickerMeta, formatMilestonePickerMeta, runCommand, runSingleEpicExecution, runSingleIssueExecution } from '../../src/commands/run';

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

jest.mock('../../src/lib/config', () => ({
  loadConfig: jest.fn(),
  assertSafeShellArg: jest.fn((value: string) => value),
  resolveStepConfig: jest.fn((config: any, step: string) => ({
    agent: config.pipeline?.[step]?.agent ?? config.agent,
    model: config.pipeline?.[step]?.model ?? config.model,
  })),
  resolveRoutingStage: jest.fn(),
  resolveFactoryPaths: jest.fn(() => {
    const { join: joinPath } = jest.requireActual('node:path');
    const stateDir = joinPath(process.cwd(), '.alpha-loop', 'factory');
    return { stateDir, workersDir: joinPath(stateDir, 'workers') };
  }),
}));

jest.mock('../../src/lib/github', () => ({
  pollIssues: jest.fn(),
  listMilestones: jest.fn().mockReturnValue([]),
  listEpics: jest.fn().mockReturnValue([]),
  getEpicSubIssues: jest.fn().mockReturnValue([]),
  getIssueWithComments: jest.fn(),
  getMergedPRForIssue: jest.fn(),
  getMergedPRMetadata: jest.fn(),
  resolveCommitSha: jest.fn(),
  updateEpicChecklist: jest.fn(() => true),
  commentIssue: jest.fn(),
  closeIssue: jest.fn(() => true),
  labelIssue: jest.fn(() => true),
  updateProjectStatus: jest.fn(),
}));

jest.mock('../../src/lib/pipeline', () => ({
  processIssue: jest.fn(),
  processBatch: jest.fn(),
  finalizeQuickRun: jest.fn(),
  runFullSuiteGate: jest.fn(),
  readGateResult: jest.fn(() => ({ passed: true, summary: '', findings: [] })),
  formatGateFindings: jest.fn(() => ''),
}));

jest.mock('../../src/lib/agent', () => ({
  spawnAgent: jest.fn(),
  buildEndpointEnv: jest.fn(() => ({})),
  agentCliCommand: jest.fn((agent: string) => agent === 'lmstudio' ? 'claude' : agent === 'ollama' ? 'codex' : agent),
  probeAgentLiveness: jest.fn(),
}));

jest.mock('../../src/lib/session', () => ({
  createSession: jest.fn(),
  createVerifySession: jest.fn(),
  ensureSessionWorktree: jest.fn(),
  finalizeSession: jest.fn(),
  recordSessionBackgroundTaskError: jest.fn(),
  recordSessionError: jest.fn(),
  recordSessionIssue: jest.fn(),
  recordSessionPolicyDecision: jest.fn(),
  recordEpicVerificationAudit: jest.fn(),
  saveResult: jest.fn(),
  transitionHumanFeedbackSessionStatus: jest.fn(),
  recordSessionCleanup: jest.fn(),
  transitionSessionStatus: jest.fn(),
  updateSessionManifest: jest.fn(),
  writeEpicVerificationAuditArtifact: jest.fn().mockReturnValue('/tmp/verify/epic-verification.json'),
}));

jest.mock('../../src/lib/session-lock', () => ({
  ...jest.requireActual('../../src/lib/session-lock'),
  releaseSessionLock: jest.fn(),
}));

jest.mock('../../src/lib/verify-epic', () => ({
  verifyEpic: jest.fn().mockResolvedValue({
    verdict: 'pass',
    comment: 'Epic verified',
    parsed: { verdict: 'pass', summary: 'Epic verified', findings: [] },
    verificationTarget: {
      ref: 'master',
      sha: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
      resolvedAt: '2026-08-14T12:00:00.000Z',
    },
    audit: {
      epicNumber: 195,
      pinnedRef: 'master',
      pinnedSha: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
      inspectedRef: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
      resolvedAt: '2026-08-14T12:00:00.000Z',
      mergedPRs: [],
      verdict: 'pass',
      verifiedAt: '2026-08-14T12:01:00.000Z',
      agent: { resume: false, memoryMode: 'fresh' },
    },
  }),
}));

jest.mock('../../src/lib/worktree', () => ({
  allowDestructiveWorktreeSetup: jest.fn(),
  cleanupWorktree: jest.fn(),
  setupWorktree: jest.fn(),
}));

jest.mock('../../src/lib/learning', () => ({
  extractLearnings: jest.fn().mockResolvedValue(null),
  generateSessionSummary: jest.fn().mockResolvedValue(null),
  repairSessionLearningArtifacts: jest.fn(),
  repairSessionSummaryArtifact: jest.fn(),
}));

jest.mock('../../src/lib/vision', () => ({
  hasVision: jest.fn().mockReturnValue(true),
}));

jest.mock('../../src/lib/context', () => ({
  contextNeedsRefresh: jest.fn().mockReturnValue(false),
}));

jest.mock('../../src/lib/preflight', () => ({
  runPreflight: jest.fn().mockResolvedValue({ passed: true, preExistingFailures: [] }),
  runPortCheck: jest.fn().mockReturnValue([]),
}));

jest.mock('../../src/lib/events', () => ({
  emitLifecycleEvent: jest.fn().mockResolvedValue({ event: {}, deliveries: [] }),
}));

jest.mock('../../src/lib/eval', () => ({
  saveCapturedCase: jest.fn(),
  detectFailureStep: jest.fn(() => 'implement'),
}));

jest.mock('../../src/commands/sync', () => ({
  HARNESS_REGISTRY: {
    codex: { skillsDir: '.agents/skills', agentsDir: '.codex/agents', instructionsFile: 'AGENTS.md' },
  },
  syncAgentAssets: jest.fn().mockReturnValue({ synced: false, docSynced: false, skillsDirs: [] }),
  resolveHarnesses: jest.fn((harnesses: string[], _agent: string) => harnesses),
}));

jest.mock('../../src/commands/scan', () => ({
  scanCommand: jest.fn(),
  scanProject: jest.fn(),
}));

jest.mock('../../src/lib/scan-validation', () => ({
  validateGeneratedMarkdownForCommit: jest.fn().mockReturnValue({ valid: true, errors: [] }),
}));

jest.mock('node:fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
  readFileSync: jest.fn(),
  writeFileSync: jest.fn(),
  mkdirSync: jest.fn(),
  openSync: jest.fn().mockReturnValue(99),
  closeSync: jest.fn(),
  renameSync: jest.fn(),
  unlinkSync: jest.fn(),
}));

jest.mock('node:child_process', () => ({
  spawn: jest.fn(),
}));

import { exec } from '../../src/lib/shell';
import { log } from '../../src/lib/logger';
import { loadConfig } from '../../src/lib/config';
import { pollIssues, listEpics, getEpicSubIssues, getIssueWithComments, getMergedPRForIssue, getMergedPRMetadata, resolveCommitSha, updateEpicChecklist, labelIssue, commentIssue, closeIssue } from '../../src/lib/github';
import { processIssue, processBatch, finalizeQuickRun, runFullSuiteGate, readGateResult, type PipelineResult } from '../../src/lib/pipeline';
import { allowDestructiveWorktreeSetup, cleanupWorktree, setupWorktree } from '../../src/lib/worktree';
import { createSession, createVerifySession, ensureSessionWorktree, finalizeSession, recordSessionBackgroundTaskError, recordSessionError, transitionSessionStatus, recordSessionPolicyDecision, recordEpicVerificationAudit, saveResult, writeEpicVerificationAuditArtifact } from '../../src/lib/session';
import { releaseSessionLock, SessionLockError } from '../../src/lib/session-lock';
import { extractLearnings, generateSessionSummary, repairSessionLearningArtifacts, repairSessionSummaryArtifact } from '../../src/lib/learning';
import { contextNeedsRefresh } from '../../src/lib/context';
import { syncAgentAssets } from '../../src/commands/sync';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { emitLifecycleEvent } from '../../src/lib/events';
import { probeAgentLiveness, spawnAgent } from '../../src/lib/agent';
import { scanProject } from '../../src/commands/scan';
import { validateGeneratedMarkdownForCommit } from '../../src/lib/scan-validation';
import { verifyEpic } from '../../src/lib/verify-epic';

const mockExec = exec as jest.MockedFunction<typeof exec>;
const mockLog = log as jest.Mocked<typeof log>;
const mockLoadConfig = loadConfig as jest.MockedFunction<typeof loadConfig>;
const mockPollIssues = pollIssues as jest.MockedFunction<typeof pollIssues>;
const mockListEpics = listEpics as jest.MockedFunction<typeof listEpics>;
const mockGetEpicSubIssues = getEpicSubIssues as jest.MockedFunction<typeof getEpicSubIssues>;
const mockGetIssueWithComments = getIssueWithComments as jest.MockedFunction<typeof getIssueWithComments>;
const mockGetMergedPRForIssue = getMergedPRForIssue as jest.MockedFunction<typeof getMergedPRForIssue>;
const mockGetMergedPRMetadata = getMergedPRMetadata as jest.MockedFunction<typeof getMergedPRMetadata>;
const mockResolveCommitSha = resolveCommitSha as jest.MockedFunction<typeof resolveCommitSha>;
const mockUpdateEpicChecklist = updateEpicChecklist as jest.MockedFunction<typeof updateEpicChecklist>;
const mockLabelIssue = labelIssue as jest.MockedFunction<typeof labelIssue>;
const mockCommentIssue = commentIssue as jest.MockedFunction<typeof commentIssue>;
const mockCloseIssue = closeIssue as jest.MockedFunction<typeof closeIssue>;
const mockProcessIssue = processIssue as jest.MockedFunction<typeof processIssue>;
const mockProcessBatch = processBatch as jest.MockedFunction<typeof processBatch>;
const mockFinalizeQuickRun = finalizeQuickRun as jest.MockedFunction<typeof finalizeQuickRun>;
const mockRunFullSuiteGate = runFullSuiteGate as jest.MockedFunction<typeof runFullSuiteGate>;
const mockReadGateResult = readGateResult as jest.MockedFunction<typeof readGateResult>;
const mockAllowDestructive = jest.mocked(allowDestructiveWorktreeSetup);
const mockSetupWorktree = setupWorktree as jest.MockedFunction<typeof setupWorktree>;
const mockCleanupWorktree = cleanupWorktree as jest.MockedFunction<typeof cleanupWorktree>;
const mockCreateSession = createSession as jest.MockedFunction<typeof createSession>;
const mockCreateVerifySession = createVerifySession as jest.MockedFunction<typeof createVerifySession>;
const mockEnsureSessionWorktree = ensureSessionWorktree as jest.MockedFunction<typeof ensureSessionWorktree>;
const mockReleaseSessionLock = releaseSessionLock as jest.MockedFunction<typeof releaseSessionLock>;
const mockFinalizeSession = finalizeSession as jest.MockedFunction<typeof finalizeSession>;
const mockRecordSessionBackgroundTaskError = recordSessionBackgroundTaskError as jest.MockedFunction<typeof recordSessionBackgroundTaskError>;
const mockRecordSessionError = recordSessionError as jest.MockedFunction<typeof recordSessionError>;
const mockTransitionSessionStatus = transitionSessionStatus as jest.MockedFunction<typeof transitionSessionStatus>;
const mockRecordSessionPolicyDecision = recordSessionPolicyDecision as jest.MockedFunction<typeof recordSessionPolicyDecision>;
const mockRecordEpicVerificationAudit = recordEpicVerificationAudit as jest.MockedFunction<typeof recordEpicVerificationAudit>;
const mockSaveResult = saveResult as jest.MockedFunction<typeof saveResult>;
const mockGenerateSessionSummary = generateSessionSummary as jest.MockedFunction<typeof generateSessionSummary>;
const mockExtractLearnings = extractLearnings as jest.MockedFunction<typeof extractLearnings>;
const mockRepairSessionLearningArtifacts = repairSessionLearningArtifacts as jest.MockedFunction<typeof repairSessionLearningArtifacts>;
const mockRepairSessionSummaryArtifact = repairSessionSummaryArtifact as jest.MockedFunction<typeof repairSessionSummaryArtifact>;
const mockContextNeedsRefresh = contextNeedsRefresh as jest.MockedFunction<typeof contextNeedsRefresh>;
const mockSyncAgentAssets = syncAgentAssets as jest.MockedFunction<typeof syncAgentAssets>;
const mockWriteFileSync = writeFileSync as jest.MockedFunction<typeof writeFileSync>;
const mockExistsSync = existsSync as jest.MockedFunction<typeof existsSync>;
const mockReadFileSync = readFileSync as jest.MockedFunction<typeof readFileSync>;
const mockUnlinkSync = unlinkSync as jest.MockedFunction<typeof unlinkSync>;
const mockEmitLifecycleEvent = emitLifecycleEvent as jest.MockedFunction<typeof emitLifecycleEvent>;
const mockSpawnAgent = spawnAgent as jest.MockedFunction<typeof spawnAgent>;
const mockProbeAgentLiveness = probeAgentLiveness as jest.MockedFunction<typeof probeAgentLiveness>;
const mockScanProject = scanProject as jest.MockedFunction<typeof scanProject>;
const mockValidateGeneratedMarkdownForCommit = validateGeneratedMarkdownForCommit as jest.MockedFunction<typeof validateGeneratedMarkdownForCommit>;
const mockVerifyEpic = verifyEpic as jest.MockedFunction<typeof verifyEpic>;
const mockWriteEpicVerificationAuditArtifact = writeEpicVerificationAuditArtifact as jest.MockedFunction<typeof writeEpicVerificationAuditArtifact>;
const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;

function makeConfig(overrides: Record<string, unknown> = {}) {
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
    skipVerify: false,
    skipQa: false,
    skipLearn: false,
    skipE2e: false,
    autoMerge: false,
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
    autoCapture: true,
    skipPostSessionReview: false,
    skipPostSessionSecurity: false,
    batch: false,
    batchSize: 5,
    quick: false,
    smokeTest: '',
    agentTimeout: 1800,
    pricing: {},
    pipeline: {},
    preferEpics: false,
    ...overrides,
  };
}

// Prevent process.exit from actually exiting
const mockExit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);

beforeEach(() => {
  jest.clearAllMocks();
  mockAllowDestructive.mockReturnValue(true);
  process.exitCode = undefined;

  mockExistsSync.mockReturnValue(false);
  mockReadFileSync.mockReturnValue('');
  mockExec.mockImplementation((cmd: string) => (
    cmd.startsWith('git status --porcelain --')
      ? { stdout: '', stderr: '', exitCode: 0 }
      : { stdout: '/usr/bin/tool', stderr: '', exitCode: 0 }
  ));
  mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig(overrides) as any);
  mockCreateSession.mockReturnValue({
    name: 'session/20260330-143000',
    branch: 'session/20260330-143000',
    resultsDir: '/tmp/sessions',
    logsDir: '/tmp/sessions/logs',
    results: [],
    pendingBackgroundTasks: [],
  });
  mockCreateVerifySession.mockReturnValue({
    name: 'verify-195-1786797296000',
    branch: 'master',
    resultsDir: '/tmp/sessions/verify-195-1786797296000',
    logsDir: '/tmp/sessions/verify-195-1786797296000/logs',
    manifestPath: '/tmp/sessions/verify-195-1786797296000/session.json',
    results: [],
    pendingBackgroundTasks: [],
    epic: 195,
  });
  mockFinalizeSession.mockResolvedValue(null);
  mockEnsureSessionWorktree.mockImplementation(async (session, config, options) => {
    if (config.dryRun) return null;
    session.worktreePath = `/tmp/${String(session.name).replace(/\//g, '-')}`;
    await options?.prepare?.(session.worktreePath);
    return session.worktreePath;
  });
  mockCleanupWorktree.mockResolvedValue({ status: 'removed', path: '/tmp/session-worktree' });
  mockSpawnAgent.mockResolvedValue({ exitCode: 0, output: 'Review passed', duration: 1 });
  mockProbeAgentLiveness.mockResolvedValue({ ok: true, duration: 1 });
  mockPollIssues.mockReturnValue([]);
  mockListEpics.mockReturnValue([]);
  mockGetEpicSubIssues.mockReturnValue([]);
  mockGetIssueWithComments.mockReturnValue(null);
  mockUpdateEpicChecklist.mockReturnValue(true);
  mockLabelIssue.mockReturnValue(true);
  mockCloseIssue.mockReturnValue(true);
  mockGetMergedPRForIssue.mockReturnValue(null);
  mockGetMergedPRMetadata.mockReturnValue(null);
  mockResolveCommitSha.mockReturnValue('34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2');
  mockRecordEpicVerificationAudit.mockReturnValue({} as any);
  mockProcessBatch.mockResolvedValue([]);
  mockRunFullSuiteGate.mockResolvedValue({ testsPassing: true, testOutput: 'All tests passed' });
  mockReadGateResult.mockReturnValue({ passed: true, summary: 'Review passed', findings: [] });
  mockContextNeedsRefresh.mockReturnValue(false);
  mockSyncAgentAssets.mockReturnValue({ synced: false, docSynced: false, skillsDirs: [] });
  mockScanProject.mockReturnValue({ contextWritten: true, instructionsWritten: true });
  mockValidateGeneratedMarkdownForCommit.mockReturnValue({ valid: true, errors: [] });
});

afterEach(() => {
  // Remove signal handlers to prevent test pollution
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  process.exitCode = undefined;
});

describe('runCommand', () => {
  test('refreshes stale context inside the session worktree and continues the direct issue path used by daemon runs', async () => {
    const sessionWorktree = '/tmp/session-20260330-143000';
    const config = makeConfig({
      autoMerge: true,
      skipTests: true,
      skipLearn: true,
      skipVerify: true,
      skipPostSessionReview: true,
      harnesses: ['codex'],
    }) as any;
    const issue = { number: 408, title: 'Refresh context', body: 'Fix stale refresh', labels: ['ready'] };
    mockContextNeedsRefresh.mockReturnValue(true);
    mockExistsSync.mockImplementation((filePath) => String(filePath).endsWith('instructions.md.bak'));
    mockExec.mockImplementation((cmd: string, options?: { cwd?: string }) => {
      if (cmd.startsWith('git status --porcelain --')) {
        return options?.cwd === sessionWorktree
          ? { stdout: ' M .alpha-loop/context.md\n M AGENTS.md', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: '/usr/bin/tool', stderr: '', exitCode: 0 };
    });
    mockProcessIssue.mockResolvedValue({
      issueNum: 408,
      title: issue.title,
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 1,
      filesChanged: 1,
    });

    const result = await runSingleIssueExecution({ config, issueNumber: issue.number, issue });

    expect(result.status).toBe('success');
    expect(mockScanProject).toHaveBeenCalledWith(sessionWorktree, config);
    expect(mockSyncAgentAssets).toHaveBeenCalledWith(['codex'], { projectDir: sessionWorktree });
    expect(mockValidateGeneratedMarkdownForCommit).toHaveBeenCalledWith(
      sessionWorktree,
      ' M .alpha-loop/context.md\n M AGENTS.md',
    );
    expect(mockExec).toHaveBeenCalledWith(
      expect.stringMatching(/^git add -A -- /),
      { cwd: sessionWorktree },
    );
    expect(mockUnlinkSync).toHaveBeenCalledWith(
      '/tmp/session-20260330-143000/.alpha-loop/templates/instructions.md.bak',
    );
    const generatedStatusCalls = mockExec.mock.calls.filter(([cmd]) => String(cmd).startsWith('git status --porcelain --'));
    expect(generatedStatusCalls.every(([, options]) => options?.cwd === sessionWorktree)).toBe(true);
  });

  test('fails closed before issue processing when a stale scan does not write fresh context', async () => {
    const config = makeConfig({
      autoMerge: true,
      skipTests: true,
      skipPostSessionReview: true,
    }) as unknown as ReturnType<typeof loadConfig>;
    const issue = { number: 408, title: 'Refresh context', body: 'Fix stale refresh', labels: ['ready'] };
    mockContextNeedsRefresh.mockReturnValue(true);
    mockScanProject.mockReturnValue({ contextWritten: false, instructionsWritten: true });

    await expect(runSingleIssueExecution({ config, issueNumber: issue.number, issue }))
      .rejects.toThrow(/did not produce fresh project context/i);

    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();
  });

  test('fails closed before issue processing when a stale scan does not write fresh instructions', async () => {
    const config = makeConfig({
      autoMerge: true,
      skipTests: true,
      skipPostSessionReview: true,
    }) as unknown as ReturnType<typeof loadConfig>;
    const issue = { number: 408, title: 'Refresh context', body: 'Fix stale refresh', labels: ['ready'] };
    mockContextNeedsRefresh.mockReturnValue(true);
    mockScanProject.mockReturnValue({ contextWritten: true, instructionsWritten: false });

    await expect(runSingleIssueExecution({ config, issueNumber: issue.number, issue }))
      .rejects.toThrow(/did not produce fresh managed instructions/i);

    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();
  });

  test('keeps dry-run and fresh-context paths free of scan writes', async () => {
    const issue = { number: 408, title: 'Refresh context', body: 'Fix stale refresh', labels: ['ready'] };
    mockProcessIssue.mockResolvedValue({
      issueNum: 408,
      title: issue.title,
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 1,
      filesChanged: 0,
    });

    await runSingleIssueExecution({
      config: makeConfig({ autoMerge: true, dryRun: true, skipTests: true }) as any,
      issueNumber: issue.number,
      issue,
    });
    expect(mockScanProject).not.toHaveBeenCalled();
    expect(mockLog.dry).toHaveBeenCalledWith('Would sync agent assets in the session worktree before run');

    jest.clearAllMocks();
    mockContextNeedsRefresh.mockReturnValue(false);
    mockEnsureSessionWorktree.mockImplementation(async (session, _config, options) => {
      session.worktreePath = '/tmp/fresh-session';
      await options?.prepare?.(session.worktreePath);
      return session.worktreePath;
    });
    mockCreateSession.mockReturnValue({
      name: 'session/fresh',
      branch: 'session/fresh',
      resultsDir: '/tmp/sessions',
      logsDir: '/tmp/sessions/logs',
      results: [],
      pendingBackgroundTasks: [],
    });
    mockProcessIssue.mockResolvedValue({
      issueNum: 408,
      title: issue.title,
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 1,
      filesChanged: 0,
    });
    mockFinalizeSession.mockResolvedValue(null);
    mockSyncAgentAssets.mockReturnValue({ synced: false, docSynced: false, skillsDirs: [] });
    mockExec.mockImplementation((cmd: string) => (
      cmd.startsWith('git status --porcelain --')
        ? { stdout: '', stderr: '', exitCode: 0 }
        : { stdout: '/usr/bin/tool', stderr: '', exitCode: 0 }
    ));

    await runSingleIssueExecution({
      config: makeConfig({ autoMerge: true, skipTests: true, skipLearn: true, skipVerify: true, skipPostSessionReview: true }) as any,
      issueNumber: issue.number,
      issue,
    });

    expect(mockScanProject).not.toHaveBeenCalled();
    expect(mockSyncAgentAssets).toHaveBeenCalledWith([], { projectDir: '/tmp/fresh-session' });
  });

  test('syncs agent assets in the base checkout when auto-merge is disabled and context is fresh', async () => {
    const config = makeConfig({
      autoMerge: false,
      skipTests: true,
      skipLearn: true,
      skipVerify: true,
      skipPostSessionReview: true,
      harnesses: ['codex'],
    }) as any;
    const issue = { number: 408, title: 'Refresh context', body: 'Fix stale refresh', labels: ['ready'] };
    mockContextNeedsRefresh.mockReturnValue(false);
    mockProcessIssue.mockResolvedValue({
      issueNum: 408,
      title: issue.title,
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 1,
      filesChanged: 0,
    });

    const result = await runSingleIssueExecution({ config, issueNumber: issue.number, issue });

    expect(result.status).toBe('success');
    expect(mockSyncAgentAssets).toHaveBeenCalledWith(['codex']);
    expect(mockScanProject).not.toHaveBeenCalled();
    expect(mockEnsureSessionWorktree).not.toHaveBeenCalled();
  });

  test('does not sync base-checkout assets before rejecting a stale non-auto-merge run', async () => {
    const config = makeConfig({ autoMerge: false, skipTests: true }) as any;
    const issue = { number: 408, title: 'Refresh context', body: 'Fix stale refresh', labels: ['ready'] };
    mockContextNeedsRefresh.mockReturnValue(true);

    await expect(runSingleIssueExecution({ config, issueNumber: issue.number, issue }))
      .rejects.toThrow(/auto_merge is disabled/i);

    expect(mockSyncAgentAssets).not.toHaveBeenCalled();
    expect(mockScanProject).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockEnsureSessionWorktree).not.toHaveBeenCalled();
  });

  test('records a durable failure when session worktree setup conflicts', async () => {
    const session = {
      name: 'session/epic-6-answer-engine',
      branch: 'session/epic-6-answer-engine',
      resultsDir: '/tmp/sessions/epic-6',
      logsDir: '/tmp/sessions/epic-6/logs',
      manifestPath: '/tmp/sessions/epic-6/session.json',
      results: [],
      pendingBackgroundTasks: [],
      epic: 6,
      lock: { path: '/tmp/sessions/epic-6/session.lock', owner: 'test' },
    } as any;
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      autoMerge: true,
      ...overrides,
    }) as any);
    mockCreateSession.mockReturnValue(session);
    mockEnsureSessionWorktree.mockRejectedValue(
      new Error("session branch is already used by worktree at '/repo'"),
    );
    mockGetIssueWithComments.mockReturnValue({
      number: 6,
      title: 'Answer Engine',
      body: '- [ ] #10 Child',
      labels: ['epic'],
    });

    await expect(runCommand({ epic: 6 })).resolves.toBeUndefined();

    expect(process.exitCode).toBe(1);
    expect(mockRecordSessionError).toHaveBeenCalledWith(session, {
      issueNum: 6,
      stage: 'worktree',
      message: expect.stringContaining('session branch is already used'),
    });
    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(session, 'failed', 'failed');
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockProcessBatch).not.toHaveBeenCalled();
    expect(mockReleaseSessionLock).toHaveBeenCalledWith(session.lock);
    expect(mockLog.error).toHaveBeenCalledTimes(1);
  });

  test('picker metadata shows epic milestone membership and scheduled epic counts', () => {
    const epic = {
      number: 195,
      title: 'Scheduled Epic',
      body: '- [x] #1\n- [ ] #2',
      labels: ['epic'],
      milestone: 'Sprint 1',
    };
    const milestone = {
      number: 1,
      title: 'Sprint 1',
      description: '',
      openIssues: 3,
      closedIssues: 2,
      dueOn: '2026-06-01T00:00:00Z',
      state: 'open',
    };

    expect(formatEpicPickerMeta(epic)).toBe('1/2 done · milestone Sprint 1');
    expect(formatMilestonePickerMeta(milestone, [epic])).toBe('3 open, 2/5 done · due 2026-06-01 · 1 scheduled epic');
  });

  test('runSingleEpicExecution returns structured success with session branch and PR URL', async () => {
    const config = makeConfig({
      autoMerge: true,
      skipPostSessionReview: true,
    }) as any;

    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [ ] #201 Build child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 201,
      title: 'Build child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });
    mockFinalizeSession.mockResolvedValue('https://github.com/owner/repo/pull/500');

    const result = await runSingleEpicExecution({ config, epicNumber: 195 });

    expect(result).toEqual(expect.objectContaining({
      epicNumber: 195,
      sessionName: 'session/20260330-143000',
      sessionBranch: 'session/20260330-143000',
      sessionPrUrl: 'https://github.com/owner/repo/pull/500',
      status: 'success',
      failures: [],
      verificationClosedEpic: true,
    }));
    expect(mockUpdateEpicChecklist).toHaveBeenCalledWith('owner/repo', 195, 201, true);
    expect(mockResolveCommitSha).toHaveBeenCalledWith('owner/repo', 'session/20260330-143000');
    expect(mockVerifyEpic).toHaveBeenCalledWith(
      expect.objectContaining({
        verificationTarget: expect.objectContaining({
          ref: 'session/20260330-143000',
          sha: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
        }),
      }),
      expect.any(Object),
      '/tmp/sessions/logs',
      expect.objectContaining({ telemetryDir: expect.stringContaining('session-20260330-143000') }),
    );
    expect(mockRecordEpicVerificationAudit).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'session/20260330-143000' }),
      expect.objectContaining({ verdict: 'pass' }),
    );
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.started',
      session: expect.objectContaining({ name: 'session/20260330-143000' }),
    }));
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.completed',
      context: expect.objectContaining({
        prUrl: 'https://github.com/owner/repo/pull/500',
      }),
    }));
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('does not pass epic verification when its durable audit cannot be persisted', async () => {
    const config = makeConfig({ autoMerge: true, skipPostSessionReview: true }) as any;
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [ ] #201 Build child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 201,
      title: 'Build child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });
    mockRecordEpicVerificationAudit.mockReturnValue(null);

    const result = await runSingleEpicExecution({ config, epicNumber: 195 });

    expect(result.status).toBe('failure');
    expect(result.verificationClosedEpic).toBe(false);
    expect(result.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'epic-verification-failed',
        message: expect.stringContaining('Could not persist'),
      }),
    ]));
  });

  test('runSingleEpicExecution fails fast when another live run holds the session lock', async () => {
    const config = makeConfig() as any;
    mockGetIssueWithComments.mockReturnValue({
      number: 195, title: 'Parent Epic', body: '- [ ] #201 Build child', labels: ['epic'],
    });
    mockCreateSession.mockImplementation(() => {
      throw new SessionLockError(
        '/tmp/sessions/session/epic-195/session.lock',
        'Another alpha-loop run (pid 4242 on host, started 2026-08-07T03:12:11.000Z) is already processing session session/epic-195.',
      );
    });

    await expect(runSingleEpicExecution({ config, epicNumber: 195 })).rejects.toMatchObject({
      code: 'session-locked',
      exitCode: 1,
      message: expect.stringContaining('already processing session session/epic-195'),
    });
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockReleaseSessionLock).not.toHaveBeenCalled();
  });

  test('runSingleEpicExecution releases the session lock after the run finishes', async () => {
    const config = makeConfig({
      autoMerge: true,
      skipPostSessionReview: true,
    }) as any;
    const lockHandle = { path: '/tmp/sessions/session.lock', token: 'lock-token', payload: {} as any };
    mockCreateSession.mockReturnValue({
      name: 'session/epic-195',
      branch: 'session/epic-195',
      resultsDir: '/tmp/sessions',
      logsDir: '/tmp/sessions/logs',
      results: [],
      lock: lockHandle,
    } as any);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [ ] #201 Build child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 201,
      title: 'Build child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });
    mockFinalizeSession.mockResolvedValue('https://github.com/owner/repo/pull/500');

    const result = await runSingleEpicExecution({ config, epicNumber: 195 });

    expect(result.status).toBe('success');
    expect(mockReleaseSessionLock).toHaveBeenCalledWith(lockHandle);
  });

  test('runSingleEpicExecution returns invalid epic number failure without exiting', async () => {
    const result = await runSingleEpicExecution({
      config: makeConfig() as any,
      epicNumber: 0,
    });

    expect(result.status).toBe('failure');
    expect(result.failures).toEqual([
      expect.objectContaining({ code: 'invalid-epic-number', exitCode: 1 }),
    ]);
    expect(mockGetIssueWithComments).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('runSingleEpicExecution returns missing epic label failure without exiting', async () => {
    const result = await runSingleEpicExecution({
      config: makeConfig() as any,
      epicNumber: 195,
      epicIssue: { number: 195, title: 'Tracker', body: '- [ ] #201', labels: ['ready'] },
    });

    expect(result.status).toBe('failure');
    expect(result.failures).toEqual([
      expect.objectContaining({ code: 'missing-epic-label', issueNum: 195, exitCode: 1 }),
    ]);
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('runSingleEpicExecution reports no eligible child issues without exiting', async () => {
    const config = makeConfig({ skipPostSessionReview: true }) as any;
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [ ] #201 Blocked child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Blocked child', body: 'Child body', labels: ['blocked'] };
      }
      return null;
    });

    const result = await runSingleEpicExecution({ config, epicNumber: 195 });

    expect(result.status).toBe('failure');
    expect(result.sessionBranch).toBe('session/20260330-143000');
    expect(result.failures).toEqual([
      expect.objectContaining({ code: 'no-eligible-child-issues', issueNum: 195 }),
    ]);
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('stops before issue processing or publication when refreshed context fails validation', async () => {
    mockContextNeedsRefresh.mockReturnValue(true);
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      autoMerge: true,
      skipPostSessionReview: true,
      ...overrides,
    }) as any);
    mockExec.mockImplementation((cmd: string, options?: { cwd?: string }) => {
      if (cmd.startsWith('git status --porcelain --') && options?.cwd === '/tmp/session-20260330-143000') {
        return { stdout: ' M .alpha-loop/context.md\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '/usr/bin/tool', stderr: '', exitCode: 0 };
    });
    mockValidateGeneratedMarkdownForCommit.mockReturnValue({
      valid: false,
      errors: ['.alpha-loop/context.md: missing required heading'],
    });

    await runCommand({});

    expect(mockLog.warn).toHaveBeenCalledWith('Generated context/instructions failed validation:');
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('No session branch or pull request was published'));
    expect(process.exitCode).toBe(1);
    expect(mockExec.mock.calls.some(([cmd]) => String(cmd).startsWith('git add '))).toBe(false);
    expect(mockExec.mock.calls.some(([cmd]) => String(cmd).startsWith('git commit '))).toBe(false);
    expect(mockExec.mock.calls.some(([cmd]) => String(cmd).startsWith('git push '))).toBe(false);
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('continues after a valid context refresh without mutating the configured base checkout', async () => {
    mockContextNeedsRefresh.mockReturnValue(true);
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      autoMerge: true,
      baseBranch: 'protected-main',
      skipPostSessionReview: true,
      ...overrides,
    }) as any);
    mockExec.mockImplementation((cmd: string, options?: { cwd?: string }) => {
      if (cmd.startsWith('git status --porcelain --') && options?.cwd === '/tmp/session-20260330-143000') {
        return { stdout: ' M .alpha-loop/context.md\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '/usr/bin/tool', stderr: '', exitCode: 0 };
    });

    await runCommand({});

    expect(mockScanProject).toHaveBeenCalledWith('/tmp/session-20260330-143000', expect.objectContaining({
      baseBranch: 'protected-main',
    }));
    expect(process.exitCode).toBeUndefined();
    expect(mockExec).toHaveBeenCalledWith(expect.stringMatching(/^git add -A -- /), {
      cwd: '/tmp/session-20260330-143000',
    });
    expect(mockExec.mock.calls.some(([cmd]) => String(cmd).startsWith('git commit '))).toBe(false);
    expect(mockExec.mock.calls.some(([cmd]) => String(cmd).includes('git push') && String(cmd).includes('protected-main'))).toBe(false);
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('--epics dry-run validates the full queue in order without creating sessions or manifests', async () => {
    const issues = new Map([
      [205, { number: 205, title: 'First Epic', body: '- [ ] #305', labels: ['epic'], state: 'OPEN' }],
      [166, { number: 166, title: 'Second Epic', body: '- [ ] #266', labels: ['epic'], state: 'OPEN' }],
      [214, { number: 214, title: 'Third Epic', body: '- [ ] #314', labels: ['epic'], state: 'OPEN' }],
    ]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);

    await runCommand({ epics: '205,166,214', dryRun: true });

    expect(mockGetIssueWithComments.mock.calls.map((call) => call[1])).toEqual([205, 166, 214]);
    expect(mockLog.dry).toHaveBeenCalledWith('Validated epic queue (3 epics):');
    expect(mockLog.dry).toHaveBeenCalledWith('  1. #205 First Epic');
    expect(mockLog.dry).toHaveBeenCalledWith('  2. #166 Second Epic');
    expect(mockLog.dry).toHaveBeenCalledWith('  3. #214 Third Epic');
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockUpdateEpicChecklist).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('--parallel requires an epic queue in independent branch mode and a positive limit', async () => {
    await runCommand({ parallel: 2 });
    expect(mockLog.error).toHaveBeenCalledWith('--parallel can only be used with --epics');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await runCommand({ epics: '205,166', parallel: 2, queueBranchMode: 'stacked', dryRun: true });
    expect(mockLog.error).toHaveBeenCalledWith('--parallel requires --queue-branch-mode independent; stacked queues are inherently sequential');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await runCommand({ epics: '205,166', parallel: 0, queueBranchMode: 'independent', dryRun: true });
    expect(mockLog.error).toHaveBeenCalledWith('--parallel requires a positive integer');
    expect(process.exitCode).toBe(1);
    expect(mockGetIssueWithComments).not.toHaveBeenCalled();
  });

  test('--parallel dry-run prints dependency waves without spawning children', async () => {
    const issues = new Map([
      [30, { number: 30, title: 'Dependent', body: 'Depends on #10.', labels: ['epic'], state: 'OPEN' }],
      [10, { number: 10, title: 'Independent A', body: '', labels: ['epic'], state: 'OPEN' }],
      [20, { number: 20, title: 'Independent B', body: '', labels: ['epic'], state: 'OPEN' }],
    ]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);

    await runCommand({ epics: '30,10,20', parallel: 2, queueBranchMode: 'independent', dryRun: true });

    expect(mockLog.dry).toHaveBeenCalledWith('Parallel schedule (limit 2):');
    expect(mockLog.dry).toHaveBeenCalledWith('  Wave 1: #10, #20');
    expect(mockLog.dry).toHaveBeenCalledWith('  Wave 2: #30 (depends on #10)');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('--parallel runs bounded dependency waves and skips only failed dependents', async () => {
    const issues = new Map([
      [10, { number: 10, title: 'Fails', body: '', labels: ['epic'], state: 'OPEN' }],
      [20, { number: 20, title: 'Succeeds', body: '', labels: ['epic'], state: 'OPEN' }],
      [30, { number: 30, title: 'Blocked by failure', body: 'Depends on #10.', labels: ['epic'], state: 'OPEN' }],
      [40, { number: 40, title: 'Still runnable', body: 'Depends on #20.', labels: ['epic'], state: 'OPEN' }],
      [50, { number: 50, title: 'Transitively blocked', body: 'Depends on #30.', labels: ['epic'], state: 'OPEN' }],
    ]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);

    const childResults = new Map<string, string>();
    const launched: number[] = [];
    let active = 0;
    let maxActive = 0;
    mockExistsSync.mockImplementation((filePath: any) => childResults.has(String(filePath)));
    mockReadFileSync.mockImplementation((filePath: any) => childResults.get(String(filePath)) ?? '');
    mockSpawn.mockImplementation(((_command: string, args: readonly string[]) => {
      const child = new EventEmitter();
      const epicArg = args.indexOf('--epic');
      const resultArg = args.indexOf('--queue-result');
      const epicNumber = Number(args[epicArg + 1]);
      const resultPath = args[resultArg + 1];
      launched.push(epicNumber);
      active += 1;
      maxActive = Math.max(maxActive, active);
      queueMicrotask(() => {
        const failed = epicNumber === 10;
        childResults.set(resultPath, JSON.stringify({
          epicNumber,
          sessionName: `session/epic-${epicNumber}`,
          sessionBranch: `session/epic-${epicNumber}`,
          sessionPrUrl: failed ? null : `https://github.com/owner/repo/pull/${epicNumber}`,
          status: failed ? 'failure' : 'success',
          failures: failed ? [{ code: 'pipeline-failure', message: 'worker failed', issueNum: epicNumber }] : [],
          verificationClosedEpic: !failed,
        }));
        active -= 1;
        child.emit('close', failed ? 1 : 0);
      });
      return child as any;
    }) as any);

    await runCommand({ epics: '10,20,30,40,50', parallel: 2, queueBranchMode: 'independent' });

    expect(maxActive).toBe(2);
    expect(launched).toEqual([10, 20, 40]);
    expect(process.exitCode).toBe(1);
    const manifest = JSON.parse(String(mockWriteFileSync.mock.calls.at(-1)?.[1]));
    expect(manifest.parallelLimit).toBe(2);
    expect(manifest.waves.map((wave: any) => [wave.epicIds, wave.status])).toEqual([
      [[10, 20], 'failure'],
      [[30, 40], 'failure'],
      [[50], 'skipped'],
    ]);
    expect(manifest.epics.map((entry: any) => [entry.epicNumber, entry.status])).toEqual([
      [10, 'failure'],
      [20, 'success'],
      [30, 'skipped'],
      [40, 'success'],
      [50, 'skipped'],
    ]);
    expect(manifest.epics[2].dependencyFailure.failedEpicIds).toEqual([10]);
    expect(manifest.epics[4].dependencyFailure.failedEpicIds).toEqual([10, 30]);
    expect(manifest.epics[1].logPath).toContain('epic-20.log');
    expect(mockSyncAgentAssets).not.toHaveBeenCalled();
    expect(mockContextNeedsRefresh).not.toHaveBeenCalled();
  });

  test('internal queue workers persist a structured result artifact before exiting', async () => {
    const queueDir = join(process.cwd(), '.alpha-loop', 'sessions', 'queue-test');
    const contextPath = join(queueDir, 'epic-77-context.json');
    const resultPath = join(queueDir, 'epic-77-result.json');
    mockReadFileSync.mockImplementation((filePath: any) => {
      if (String(filePath) === contextPath) {
        return JSON.stringify({
          queueId: 'queue-test',
          queueIndex: 1,
          queueTotal: 1,
          currentEpic: { number: 77, title: 'Missing epic' },
          previousEpic: null,
          nextEpic: null,
          previousSessionBranch: null,
          previousSessionPrUrl: null,
          branchAncestryMode: 'independent',
          branchedFromBranch: 'master',
          dependsOnSessionBranch: null,
          dependsOnSessionPrUrl: null,
          rebaseOntoBranch: null,
          dependencyWarnings: [],
          overlapWarnings: [],
        });
      }
      return '';
    });

    await runCommand({
      epic: 77,
      queueContext: contextPath,
      queueResult: resultPath,
      queueBranchMode: 'independent',
      autoMerge: true,
    });

    const resultWrite = mockWriteFileSync.mock.calls.find(([filePath]) => String(filePath).startsWith(`${resultPath}.tmp-`));
    expect(resultWrite).toBeDefined();
    expect(JSON.parse(String(resultWrite?.[1]))).toEqual(expect.objectContaining({
      epicNumber: 77,
      status: 'failure',
      failures: [expect.objectContaining({ code: 'epic-not-found' })],
    }));
    expect(process.exitCode).toBe(1);
  });

  test('internal queue workers prepare generated files only in their own session worktree', async () => {
    const queueDir = join(process.cwd(), '.alpha-loop', 'sessions', 'queue-test');
    const contextPath = join(queueDir, 'epic-77-context.json');
    const resultPath = join(queueDir, 'epic-77-result.json');
    mockContextNeedsRefresh.mockReturnValue(true);
    mockExec.mockImplementation((cmd: string, options?: { cwd?: string }) => {
      if (cmd.startsWith('git status --porcelain --') && options?.cwd === '/tmp/session-20260330-143000') {
        return { stdout: ' M .alpha-loop/context.md\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '/usr/bin/tool', stderr: '', exitCode: 0 };
    });
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      mergeTo: 'shared-integration-branch',
      skipPreflight: true,
      skipVerify: true,
      skipPostSessionReview: true,
      autoCapture: false,
    }) as any);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 77) {
        return { number: 77, title: 'Worker epic', body: '- [ ] #78', labels: ['epic'], state: 'OPEN' } as any;
      }
      if (issueNum === 78) {
        return { number: 78, title: 'Not ready', body: '', labels: [], state: 'OPEN' } as any;
      }
      return null;
    });
    mockReadFileSync.mockImplementation((filePath: any) => {
      if (String(filePath) === contextPath) {
        return JSON.stringify({
          queueId: 'queue-test',
          queueIndex: 1,
          queueTotal: 1,
          currentEpic: { number: 77, title: 'Worker epic' },
          previousEpic: null,
          nextEpic: null,
          previousSessionBranch: null,
          previousSessionPrUrl: null,
          branchAncestryMode: 'independent',
          branchedFromBranch: 'master',
          dependsOnSessionBranch: null,
          dependsOnSessionPrUrl: null,
          rebaseOntoBranch: null,
          dependencyWarnings: [],
          overlapWarnings: [],
        });
      }
      return '';
    });

    await runCommand({
      epic: 77,
      queueContext: contextPath,
      queueResult: resultPath,
      queueBranchMode: 'independent',
      autoMerge: true,
      skipTests: true,
      skipReview: true,
      skipLearn: true,
    });

    expect(mockSyncAgentAssets).toHaveBeenCalledWith([], {
      projectDir: '/tmp/session-20260330-143000',
    });
    expect(mockContextNeedsRefresh).toHaveBeenCalledTimes(1);
    expect(mockScanProject).toHaveBeenCalledWith(
      '/tmp/session-20260330-143000',
      expect.objectContaining({ autoMerge: true, mergeTo: '' }),
    );
    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ autoMerge: true, mergeTo: '' }),
      expect.objectContaining({ epicNum: 77 }),
    );
  });

  test('internal queue workers reject artifact paths outside the queue sessions directory', async () => {
    await runCommand({
      epic: 77,
      queueContext: '/tmp/queue-context.json',
      queueResult: '/tmp/queue-result.json',
      queueBranchMode: 'independent',
      autoMerge: true,
    });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('queue worker artifact paths'));
    expect(mockReadFileSync).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  describe('--factory-worker', () => {
    const workerDir = join(process.cwd(), '.alpha-loop', 'factory', 'workers', 'dev-42-abc');
    const contextPath = join(workerDir, 'context.json');
    const resultPath = join(workerDir, 'result.json');

    function workerContext(overrides: Record<string, unknown> = {}) {
      return {
        version: 1,
        workerId: 'dev-42-abc',
        issueNumber: 42,
        baseBranch: 'develop',
        sessionSlug: 'issue-42-target-issue',
        resultPath,
        ...overrides,
      };
    }

    function stubContext(overrides: Record<string, unknown> = {}): void {
      mockReadFileSync.mockImplementation((filePath: any) => (
        String(filePath) === contextPath ? JSON.stringify(workerContext(overrides)) : ''
      ));
    }

    function writtenResult(): any {
      const write = mockWriteFileSync.mock.calls.find(([filePath]) => String(filePath).startsWith(`${resultPath}.tmp-`));
      return write ? JSON.parse(String(write[1])) : undefined;
    }

    beforeEach(() => {
      mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
        skipPostSessionReview: true,
        skipVerify: true,
        autoCapture: false,
        mergeTo: 'shared-integration-branch',
        ...overrides,
      }) as any);
      mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (
        issueNum === 42
          ? { number: 42, title: 'Target issue', body: 'Target body', labels: ['ready'], state: 'OPEN' } as any
          : null
      ));
      mockProcessIssue.mockResolvedValue({
        issueNum: 42,
        title: 'Target issue',
        status: 'success',
        testsPassing: true,
        verifyPassing: true,
        verifySkipped: false,
        duration: 60,
        filesChanged: 5,
      });
    });

    test('runs the issue in its own session against the context base branch and writes a success result', async () => {
      stubContext({ model: 'sonnet' });

      await runCommand({ issue: 42, factoryWorker: contextPath, skipTests: true, skipLearn: true });

      expect(mockCreateSession).toHaveBeenCalledWith(
        expect.objectContaining({
          autoMerge: true,
          mergeTo: '',
          baseBranch: 'develop',
          skipPreflight: true,
          model: 'sonnet',
        }),
        expect.objectContaining({ issueNum: 42, slugOverride: 'issue-42-target-issue' }),
      );
      expect(mockProcessIssue).toHaveBeenCalledTimes(1);
      expect(writtenResult()).toEqual(expect.objectContaining({
        issueNumber: 42,
        status: 'success',
        failures: [],
      }));
      expect(process.exitCode).not.toBe(1);
    });

    test('skips coordinator-only asset sync and context refresh', async () => {
      stubContext();
      mockContextNeedsRefresh.mockReturnValue(true);

      await runCommand({ issue: 42, factoryWorker: contextPath, skipTests: true, skipLearn: true });

      expect(mockSyncAgentAssets).not.toHaveBeenCalled();
      expect(mockContextNeedsRefresh).not.toHaveBeenCalled();
      // No prepare hook (parallel session PRs would conflict on generated files)
      // and no early PR that would look shippable while work is underway.
      expect(mockEnsureSessionWorktree).toHaveBeenCalledWith(expect.anything(), expect.anything(), { createDraftPr: false });
    });

    test('defers epic verification when its issue completes the checklist', async () => {
      // The worker's branch lacks its siblings' code, so verifying there would
      // fail a finished worker.
      stubContext();
      mockListEpics.mockReturnValue([
        { number: 195, title: 'Parent Epic', body: '- [x] #41 Sibling\n- [ ] #42 Target issue', labels: ['epic'] } as any,
      ]);
      mockGetEpicSubIssues.mockReturnValue([
        { number: 41, checked: true, lineIndex: 0 },
        { number: 42, checked: false, lineIndex: 1 },
      ]);

      await runCommand({ issue: 42, factoryWorker: contextPath, skipTests: true, skipLearn: true });

      expect(mockUpdateEpicChecklist).toHaveBeenCalledWith('owner/repo', 195, 42, true);
      expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('run --verify-only 195'));
      expect(mockVerifyEpic).not.toHaveBeenCalled();
      expect(writtenResult()).toEqual(expect.objectContaining({ status: 'success', failures: [] }));
    });

    test('writes a failure result and exits non-zero when the issue is not eligible', async () => {
      stubContext();
      mockGetIssueWithComments.mockReturnValue({
        number: 42, title: 'Target issue', body: '', labels: [], state: 'OPEN',
      } as any);

      await runCommand({ issue: 42, factoryWorker: contextPath });

      expect(mockCreateSession).not.toHaveBeenCalled();
      expect(writtenResult()).toEqual(expect.objectContaining({
        issueNumber: 42,
        status: 'failure',
        failures: [expect.objectContaining({ code: 'issue-not-ready' })],
      }));
      expect(process.exitCode).toBe(1);
    });

    test('converts unhandled errors into a failure result artifact', async () => {
      stubContext();
      mockCreateSession.mockImplementation(() => { throw new Error('disk full'); });

      await runCommand({ issue: 42, factoryWorker: contextPath });

      expect(writtenResult()).toEqual(expect.objectContaining({
        issueNumber: 42,
        status: 'failure',
        failures: [expect.objectContaining({
          code: 'issue-processing-error',
          message: expect.stringContaining('disk full'),
        })],
      }));
      expect(process.exitCode).toBe(1);
    });

    test('regular --issue runs do not override the session slug', async () => {
      await runCommand({ issue: 42, dryRun: true });

      expect(mockCreateSession).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ slugOverride: undefined }),
      );
    });

    test.each([
      ['a context outside the factory workers directory', '/tmp/context.json', {}],
      ['a context file not named context.json', join(workerDir, 'other.json'), {}],
      ['an issue number that does not match --issue', contextPath, { issueNumber: 43 }],
      ['a workerId that does not match its directory', contextPath, { workerId: 'dev-99-zzz' }],
      ['a result path that is not the sibling result.json', contextPath, { resultPath: '/tmp/result.json' }],
      ['an unsafe session slug', contextPath, { sessionSlug: '../escape' }],
      ['an unsafe base branch', contextPath, { baseBranch: 'master; rm -rf /' }],
      ['an unsupported version', contextPath, { version: 2 }],
    ])('rejects %s without writing a result', async (_label, path, overrides) => {
      stubContext(overrides as Record<string, unknown>);

      await runCommand({ issue: 42, factoryWorker: path });

      expect(process.exitCode).toBe(1);
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('Invalid factory worker context'));
      expect(mockCreateSession).not.toHaveBeenCalled();
      expect(mockWriteFileSync).not.toHaveBeenCalled();
    });

    test('rejects unreadable context JSON', async () => {
      mockReadFileSync.mockImplementation(() => 'not json');

      await runCommand({ issue: 42, factoryWorker: contextPath });

      expect(process.exitCode).toBe(1);
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('could not read'));
      expect(mockWriteFileSync).not.toHaveBeenCalled();
    });

    test('requires --issue', async () => {
      await runCommand({ factoryWorker: contextPath });

      expect(process.exitCode).toBe(1);
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('--factory-worker requires --issue'));
      expect(mockReadFileSync).not.toHaveBeenCalled();
    });

    test('cannot be combined with queue worker artifacts', async () => {
      stubContext();

      await runCommand({ issue: 42, factoryWorker: contextPath, queueContext: '/tmp/q.json', queueResult: '/tmp/r.json' });

      expect(process.exitCode).toBe(1);
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('--queue-context'));
      expect(mockWriteFileSync).not.toHaveBeenCalled();
    });
  });

  test('dry-run session preview does not sync assets or refresh generated context', async () => {
    mockContextNeedsRefresh.mockReturnValue(true);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Flat issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Flat issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ dryRun: true, validate: true });

    expect(mockSyncAgentAssets).not.toHaveBeenCalled();
    expect(mockLog.dry).toHaveBeenCalledWith(
      'Would stop because project context is stale and auto_merge is disabled',
    );
    expect(mockLog.dry).not.toHaveBeenCalledWith('Would sync agent assets before run');
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  test('--skip-epic tolerates malformed label entries when filtering epics', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Runnable issue', body: 'Body', labels: [undefined, { name: 'ready' }] as any },
      { number: 195, title: 'Parent Epic', body: '- [ ] #42', labels: [{ name: 'epic' }] as any },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Runnable issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ skipEpic: true, dryRun: true });

    expect(mockProcessIssue).toHaveBeenCalledTimes(1);
    expect(mockProcessIssue).toHaveBeenCalledWith(
      42,
      'Runnable issue',
      'Body',
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({ issueLabels: expect.any(Array) }),
    );
  });

  test('automation policy pauses blocked-label issues before agent execution', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      automationPolicy: {
        requireLabels: [],
        blockLabels: ['do-not-automate'],
        allowedPaths: [],
        protectedPaths: [],
        allowedCommands: [],
        requireHumanFor: [],
        maxActiveSessions: 0,
        maxPausedSessions: 0,
        maxIssuesPerSession: 0,
        maxSessionMinutes: 0,
        maxSessionCostUsd: 0,
        maxIssueCostUsd: 0,
      },
      ...overrides,
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Unsafe issue', body: 'Body', labels: ['ready', 'do-not-automate'] },
    ]);

    await runCommand({ skipEpic: true });

    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockLabelIssue).toHaveBeenCalledWith('owner/repo', 42, 'needs-human-input', 'ready');
    expect(mockCommentIssue).toHaveBeenCalledWith('owner/repo', 42, expect.stringContaining('blocked label'));
    expect(mockRecordSessionPolicyDecision).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      stage: 'issue_start',
      issueNum: 42,
    }));
    expect(mockSaveResult).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      issueNum: 42,
      status: 'waiting',
      waitingStatus: 'human_input_requested',
    }));
  });

  test('--epics dry-run previews non-epic labels as warnings without mutating', async () => {
    const issues = new Map([
      [205, { number: 205, title: 'First Epic', body: '- [ ] #305', labels: ['epic'], state: 'OPEN' }],
      [214, { number: 214, title: 'Not Yet Labeled', body: '- [ ] #314', labels: ['ready'], state: 'OPEN' }],
    ]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);

    await runCommand({ epics: '205,214', dryRun: true });

    expect(mockLog.dry).toHaveBeenCalledWith('  1. #205 First Epic');
    expect(mockLog.dry).toHaveBeenCalledWith(expect.stringContaining('  2. #214 Not Yet Labeled (warning: Issue #214 is not labeled'));
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockUpdateEpicChecklist).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('--epics rejects incompatible targeting flags before processing', async () => {
    await runCommand({ epics: '205,166', epic: 205, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();
    expect(mockGetIssueWithComments).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
  });

  test('--epics rejects invalid queued issues before processing the first epic', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 205,
      title: 'Not an epic',
      body: '- [ ] #305',
      labels: ['ready'],
      state: 'OPEN',
    });

    await runCommand({ epics: '205' });

    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('--epics processes each epic sequentially and writes a successful queue manifest', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      skipPostSessionReview: true,
      autoMerge: false,
      ...overrides,
    }) as any);

    const issues = new Map([
      [205, { number: 205, title: 'First Epic', body: 'Touches `src/lib/session.ts`.\n- [ ] #305 First child', labels: ['epic'], state: 'OPEN' }],
      [166, { number: 166, title: 'Second Epic', body: 'Depends on #205. Also touches `src/lib/session.ts`.\n- [ ] #266 Second child', labels: ['epic'], state: 'OPEN' }],
      [214, { number: 214, title: 'Third Epic', body: '- [ ] #314 Third child', labels: ['epic'], state: 'OPEN' }],
      [305, { number: 305, title: 'First child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
      [266, { number: 266, title: 'Second child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
      [314, { number: 314, title: 'Third child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
    ]);
    const childByEpic = new Map([[205, 305], [166, 266], [214, 314]]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);
    mockGetEpicSubIssues.mockImplementation((_repo: string, epicNum: number) => [{
      number: childByEpic.get(epicNum) ?? 0,
      checked: true,
      lineIndex: 0,
    }]);
    mockCreateSession.mockImplementation((_config: any, options: any = {}) => ({
      name: `session/epic-${options.epicNum}`,
      branch: `session/epic-${options.epicNum}`,
      resultsDir: `/tmp/sessions/epic-${options.epicNum}`,
      logsDir: `/tmp/sessions/epic-${options.epicNum}/logs`,
      results: [],
      epic: options.epicNum,
      queue: options.queue,
    }));
    mockProcessIssue.mockImplementation(async (issueNum: number, title: string) => ({
      issueNum,
      title,
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    }));
    mockFinalizeSession.mockImplementation(async (session: any) => `https://github.com/owner/repo/pull/${session.epic}`);

    await runCommand({ epics: '205,166,214' });

    expect(mockCreateSession.mock.calls.map((call) => call[1]?.epicNum)).toEqual([205, 166, 214]);
    const queueContexts = mockCreateSession.mock.calls.map((call) => (call[1] as any)?.queue);
    expect(queueContexts).toEqual([
      expect.objectContaining({
        queueIndex: 1,
        queueTotal: 3,
        currentEpic: expect.objectContaining({ number: 205, title: 'First Epic' }),
        nextEpic: expect.objectContaining({ number: 166, title: 'Second Epic' }),
        branchAncestryMode: 'stacked',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        dependencyWarnings: expect.arrayContaining(['Later queued epic #166 declares a dependency on this epic.']),
        overlapWarnings: expect.arrayContaining(['Epics #205 and #166 both mention src/lib/session.ts.']),
      }),
      expect.objectContaining({
        queueIndex: 2,
        previousEpic: expect.objectContaining({ number: 205, title: 'First Epic', sessionPrUrl: 'https://github.com/owner/repo/pull/205' }),
        nextEpic: expect.objectContaining({ number: 214, title: 'Third Epic' }),
        previousSessionBranch: 'session/epic-205',
        previousSessionPrUrl: 'https://github.com/owner/repo/pull/205',
        branchAncestryMode: 'stacked',
        branchedFromBranch: 'session/epic-205',
        dependsOnSessionBranch: 'session/epic-205',
        rebaseOntoBranch: 'master',
        dependencyWarnings: expect.arrayContaining(['Epic #166 declares a dependency on queued epic #205.']),
        overlapWarnings: expect.arrayContaining(['Epics #205 and #166 both mention src/lib/session.ts.']),
      }),
      expect.objectContaining({
        queueIndex: 3,
        previousSessionBranch: 'session/epic-166',
        previousSessionPrUrl: 'https://github.com/owner/repo/pull/166',
        branchAncestryMode: 'stacked',
        branchedFromBranch: 'session/epic-166',
        dependsOnSessionBranch: 'session/epic-166',
      }),
    ]);
    expect(mockCreateSession.mock.calls.map((call) => call[0])).toEqual([
      expect.objectContaining({ autoMerge: true, mergeTo: '' }),
      expect.objectContaining({ autoMerge: true, mergeTo: '' }),
      expect.objectContaining({ autoMerge: true, mergeTo: '' }),
    ]);
    expect(mockProcessIssue.mock.calls.map((call) => call[0])).toEqual([305, 266, 314]);
    expect(mockFinalizeSession).toHaveBeenCalledTimes(3);

    const manifest = JSON.parse(String(mockWriteFileSync.mock.calls.at(-1)?.[1]));
    expect(manifest).toEqual(expect.objectContaining({
      epicIds: [205, 166, 214],
      status: 'success',
      stopReason: null,
    }));
    expect(manifest.epics.map((entry: any) => ({
      epicNumber: entry.epicNumber,
      status: entry.status,
      sessionBranch: entry.sessionBranch,
      sessionPrUrl: entry.sessionPrUrl,
      branchAncestryMode: entry.branchAncestryMode,
      branchedFromBranch: entry.branchedFromBranch,
      dependsOnSessionBranch: entry.dependsOnSessionBranch,
      dependsOnSessionPrUrl: entry.dependsOnSessionPrUrl,
      nextSessionPrUrl: entry.nextSessionPrUrl,
    }))).toEqual([
      {
        epicNumber: 205,
        status: 'success',
        sessionBranch: 'session/epic-205',
        sessionPrUrl: 'https://github.com/owner/repo/pull/205',
        branchAncestryMode: 'stacked',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        dependsOnSessionPrUrl: null,
        nextSessionPrUrl: 'https://github.com/owner/repo/pull/166',
      },
      {
        epicNumber: 166,
        status: 'success',
        sessionBranch: 'session/epic-166',
        sessionPrUrl: 'https://github.com/owner/repo/pull/166',
        branchAncestryMode: 'stacked',
        branchedFromBranch: 'session/epic-205',
        dependsOnSessionBranch: 'session/epic-205',
        dependsOnSessionPrUrl: 'https://github.com/owner/repo/pull/205',
        nextSessionPrUrl: 'https://github.com/owner/repo/pull/214',
      },
      {
        epicNumber: 214,
        status: 'success',
        sessionBranch: 'session/epic-214',
        sessionPrUrl: 'https://github.com/owner/repo/pull/214',
        branchAncestryMode: 'stacked',
        branchedFromBranch: 'session/epic-166',
        dependsOnSessionBranch: 'session/epic-166',
        dependsOnSessionPrUrl: 'https://github.com/owner/repo/pull/166',
        nextSessionPrUrl: null,
      },
    ]);
    expect(manifest.epics[0].dependencyWarnings).toEqual(expect.arrayContaining([
      'Later queued epic #166 declares a dependency on this epic.',
    ]));
    expect(manifest.epics[1].dependencyWarnings).toEqual(expect.arrayContaining([
      'Epic #166 declares a dependency on queued epic #205.',
    ]));
    expect(manifest.epics[1].overlapWarnings).toEqual(expect.arrayContaining([
      'Epics #205 and #166 both mention src/lib/session.ts.',
    ]));
    expect(mockFinalizeSession.mock.calls.map((call) => (call[0] as any).queue?.queueIndex)).toEqual([1, 2, 3]);
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('--epics can run independent queue branches without ancestry dependencies', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      skipPostSessionReview: true,
      autoMerge: false,
      ...overrides,
    }) as any);

    const issues = new Map([
      [205, { number: 205, title: 'First Epic', body: '- [ ] #305 First child', labels: ['epic'], state: 'OPEN' }],
      [166, { number: 166, title: 'Second Epic', body: '- [ ] #266 Second child', labels: ['epic'], state: 'OPEN' }],
      [305, { number: 305, title: 'First child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
      [266, { number: 266, title: 'Second child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
    ]);
    const childByEpic = new Map([[205, 305], [166, 266]]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);
    mockGetEpicSubIssues.mockImplementation((_repo: string, epicNum: number) => [{
      number: childByEpic.get(epicNum) ?? 0,
      checked: true,
      lineIndex: 0,
    }]);
    mockCreateSession.mockImplementation((_config: any, options: any = {}) => ({
      name: `session/epic-${options.epicNum}`,
      branch: `session/epic-${options.epicNum}`,
      resultsDir: `/tmp/sessions/epic-${options.epicNum}`,
      logsDir: `/tmp/sessions/epic-${options.epicNum}/logs`,
      results: [],
      epic: options.epicNum,
      queue: options.queue,
    }));
    mockProcessIssue.mockImplementation(async (issueNum: number, title: string) => ({
      issueNum,
      title,
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    }));
    mockFinalizeSession.mockImplementation(async (session: any) => `https://github.com/owner/repo/pull/${session.epic}`);

    await runCommand({ epics: '205,166', queueBranchMode: 'independent' });

    const queueContexts = mockCreateSession.mock.calls.map((call) => (call[1] as any)?.queue);
    expect(queueContexts).toEqual([
      expect.objectContaining({
        queueIndex: 1,
        branchAncestryMode: 'independent',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        previousSessionBranch: null,
      }),
      expect.objectContaining({
        queueIndex: 2,
        branchAncestryMode: 'independent',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        dependsOnSessionPrUrl: null,
        previousSessionBranch: 'session/epic-205',
        previousSessionPrUrl: 'https://github.com/owner/repo/pull/205',
      }),
    ]);

    const manifest = JSON.parse(String(mockWriteFileSync.mock.calls.at(-1)?.[1]));
    expect(manifest.branchAncestryMode).toBe('independent');
    expect(manifest.epics.map((entry: any) => ({
      epicNumber: entry.epicNumber,
      branchAncestryMode: entry.branchAncestryMode,
      branchedFromBranch: entry.branchedFromBranch,
      dependsOnSessionBranch: entry.dependsOnSessionBranch,
      dependsOnSessionPrUrl: entry.dependsOnSessionPrUrl,
    }))).toEqual([
      {
        epicNumber: 205,
        branchAncestryMode: 'independent',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        dependsOnSessionPrUrl: null,
      },
      {
        epicNumber: 166,
        branchAncestryMode: 'independent',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        dependsOnSessionPrUrl: null,
      },
    ]);
    expect(mockFinalizeSession.mock.calls.map((call) => (call[0] as any).queue?.branchAncestryMode)).toEqual(['independent', 'independent']);
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('--epics stops on the first failed epic and records the stop reason in the manifest', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      skipPostSessionReview: true,
      autoCapture: false,
      ...overrides,
    }) as any);

    const issues = new Map([
      [205, { number: 205, title: 'First Epic', body: '- [ ] #305 First child', labels: ['epic'], state: 'OPEN' }],
      [166, { number: 166, title: 'Second Epic', body: '- [ ] #266 Second child', labels: ['epic'], state: 'OPEN' }],
      [214, { number: 214, title: 'Third Epic', body: '- [ ] #314 Third child', labels: ['epic'], state: 'OPEN' }],
      [305, { number: 305, title: 'First child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
      [266, { number: 266, title: 'Second child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
      [314, { number: 314, title: 'Third child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
    ]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);
    mockGetEpicSubIssues.mockReturnValue([{ number: 305, checked: true, lineIndex: 0 }]);
    mockCreateSession.mockImplementation((_config: any, options: any = {}) => ({
      name: `session/epic-${options.epicNum}`,
      branch: `session/epic-${options.epicNum}`,
      resultsDir: `/tmp/sessions/epic-${options.epicNum}`,
      logsDir: `/tmp/sessions/epic-${options.epicNum}/logs`,
      results: [],
      epic: options.epicNum,
    }));
    mockProcessIssue.mockImplementation(async (issueNum: number, title: string) => ({
      issueNum,
      title,
      status: issueNum === 266 ? 'failure' : 'success',
      testsPassing: issueNum !== 266,
      verifyPassing: issueNum !== 266,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
      ...(issueNum === 266 ? { failureReason: 'transient' as const } : {}),
    }));
    mockFinalizeSession.mockImplementation(async (session: any) => `https://github.com/owner/repo/pull/${session.epic}`);

    await runCommand({ epics: '205,166,214' });

    expect(mockProcessIssue.mock.calls.map((call) => call[0])).toEqual([305, 266]);
    expect(mockCreateSession.mock.calls.map((call) => call[1]?.epicNum)).toEqual([205, 166]);
    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();
    expect(mockGenerateSessionSummary).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'session/epic-166',
      results: [expect.objectContaining({ issueNum: 266, status: 'failure' })],
    }));
    expect(mockRepairSessionLearningArtifacts).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'session/epic-166',
      issues: [expect.objectContaining({ issueNum: 266, status: 'failure' })],
    }));
    expect(mockRepairSessionSummaryArtifact).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'session/epic-166',
    }));

    const manifest = JSON.parse(String(mockWriteFileSync.mock.calls.at(-1)?.[1]));
    expect(manifest.status).toBe('stopped');
    expect(manifest.stopReason).toBe('Epic #166 stopped: transient-agent-stop');
    expect(manifest.epics.map((entry: any) => [entry.epicNumber, entry.status])).toEqual([
      [205, 'success'],
      [166, 'failure'],
      [214, 'pending'],
    ]);
    expect(manifest.epics[1].failures).toEqual([
      expect.objectContaining({ code: 'transient-stop', issueNum: 266 }),
    ]);
  });

  test('--epics stops when an epic remains incomplete after processing eligible children', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      skipPostSessionReview: true,
      ...overrides,
    }) as any);

    const issues = new Map([
      [205, { number: 205, title: 'First Epic', body: '- [ ] #305 Ready child\n- [ ] #306 Blocked child', labels: ['epic'], state: 'OPEN' }],
      [166, { number: 166, title: 'Second Epic', body: '- [ ] #266 Second child', labels: ['epic'], state: 'OPEN' }],
      [305, { number: 305, title: 'Ready child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
      [306, { number: 306, title: 'Blocked child', body: 'Body', labels: ['blocked'], state: 'OPEN' }],
      [266, { number: 266, title: 'Second child', body: 'Body', labels: ['ready'], state: 'OPEN' }],
    ]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => (issues.get(issueNum) as any) ?? null);
    mockCreateSession.mockImplementation((_config: any, options: any = {}) => ({
      name: `session/epic-${options.epicNum}`,
      branch: `session/epic-${options.epicNum}`,
      resultsDir: `/tmp/sessions/epic-${options.epicNum}`,
      logsDir: `/tmp/sessions/epic-${options.epicNum}/logs`,
      results: [],
      epic: options.epicNum,
    }));
    mockProcessIssue.mockResolvedValue({
      issueNum: 305,
      title: 'Ready child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });
    mockFinalizeSession.mockImplementation(async (session: any) => `https://github.com/owner/repo/pull/${session.epic}`);

    await runCommand({ epics: '205,166' });

    expect(mockProcessIssue.mock.calls.map((call) => call[0])).toEqual([305]);
    expect(mockCreateSession.mock.calls.map((call) => call[1]?.epicNum)).toEqual([205]);
    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();

    const manifest = JSON.parse(String(mockWriteFileSync.mock.calls.at(-1)?.[1]));
    expect(manifest.status).toBe('stopped');
    expect(manifest.stopReason).toBe('Epic #205 stopped: epic-incomplete');
    expect(manifest.epics.map((entry: any) => [entry.epicNumber, entry.status])).toEqual([
      [205, 'failure'],
      [166, 'pending'],
    ]);
    expect(manifest.epics[0].failures).toEqual([
      expect.objectContaining({ code: 'epic-incomplete', issueNum: 205 }),
    ]);
  });

  test('--verify-only creates and completes a dedicated verify session without normal issue processing', async () => {
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [x] #201 Build child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockGetMergedPRForIssue.mockReturnValue('https://github.com/owner/repo/pull/501');
    mockGetMergedPRMetadata.mockReturnValue({
      url: 'https://github.com/owner/repo/pull/501',
      mergeCommitSha: 'a4670c1f3ac86c916a0f4f5d4dc6f7150d15b5c3',
      mergedAt: '2026-08-14T11:00:00.000Z',
    });

    await runCommand({ verifyOnly: 195 });

    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockCreateVerifySession).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false }), 195);
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();
    expect(mockGetEpicSubIssues).toHaveBeenCalledWith('owner/repo', 195);
    expect(mockResolveCommitSha).toHaveBeenCalledWith('owner/repo', 'master');
    expect(mockVerifyEpic).toHaveBeenCalledWith(
      expect.objectContaining({
        verificationTarget: expect.objectContaining({
          ref: 'master',
          sha: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
        }),
        mergedPRs: [expect.objectContaining({
          mergeCommitSha: 'a4670c1f3ac86c916a0f4f5d4dc6f7150d15b5c3',
        })],
      }),
      expect.any(Object),
      expect.stringContaining('/verify-195-'),
      expect.objectContaining({ telemetryDir: expect.stringContaining('verify-195-') }),
    );
    expect(mockWriteEpicVerificationAuditArtifact).toHaveBeenCalledWith(
      expect.stringContaining('/verify-195-'),
      expect.objectContaining({ agent: { resume: false, memoryMode: 'fresh' } }),
    );
    expect(mockRecordEpicVerificationAudit).not.toHaveBeenCalled();
    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'verify-195-1786797296000' }),
      'completed',
      'completed',
      {
        verification: {
          epicNumber: 195,
          status: 'pass',
          verdict: 'pass',
          closedEpic: true,
        },
      },
    );
  });

  test('--verify-only marks its manifest failed when verification throws', async () => {
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) return { number: 195, title: 'Parent Epic', body: '- [x] #201 Build child', labels: ['epic'] };
      if (issueNum === 201) return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockVerifyEpic.mockRejectedValueOnce(new Error('verification agent unavailable'));

    await expect(runCommand({ verifyOnly: 195 })).rejects.toThrow('verification agent unavailable');

    const verifySession = mockCreateVerifySession.mock.results[0]?.value;
    expect(mockRecordSessionError).toHaveBeenCalledWith(verifySession, {
      issueNum: 195,
      stage: 'verify',
      message: 'verification agent unavailable',
    });
    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(
      verifySession,
      'failed',
      'failed',
      {
        verification: {
          epicNumber: 195,
          status: 'failure',
          verdict: null,
          closedEpic: false,
        },
      },
    );
  });

  test('--verify-only fails without spawning the verifier when the base ref cannot be pinned', async () => {
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [x] #201 Build child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockResolveCommitSha.mockReturnValue(null);

    await runCommand({ verifyOnly: 195 });

    expect(process.exitCode).toBe(1);
    expect(mockVerifyEpic).not.toHaveBeenCalled();
    expect(mockWriteEpicVerificationAuditArtifact).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        pinnedRef: 'master',
        pinnedSha: null,
        inspectedRef: null,
        verdict: 'unavailable',
        error: expect.stringContaining('Could not resolve'),
      }),
    );
  });

  test('--verify-only fails instead of reporting success when the verified epic does not close', async () => {
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [x] #201 Build child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockCloseIssue.mockReturnValue(false);

    await runCommand({ verifyOnly: 195 });

    expect(process.exitCode).toBe(1);
    expect(mockLog.success).not.toHaveBeenCalledWith('Epic #195 verified and closed');
    expect(mockLog.error).toHaveBeenCalledWith('Epic #195 passed verification but could not be closed');
  });

  test('--verify-only fails instead of reporting success when the verified epic does not close', async () => {
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: '- [x] #201 Build child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockGetEpicSubIssues.mockReturnValue([{ number: 201, checked: true, lineIndex: 0 }]);
    mockCloseIssue.mockReturnValue(false);

    await runCommand({ verifyOnly: 195 });

    expect(process.exitCode).toBe(1);
    expect(mockLog.success).not.toHaveBeenCalledWith('Epic #195 verified and closed');
    expect(mockLog.error).toHaveBeenCalledWith('Epic #195 passed verification but could not be closed');
  });

  test('--issue dry-run processes exactly the requested standalone issue', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 42,
      title: 'Target issue',
      body: 'Target body',
      labels: ['ready'],
      state: 'OPEN',
    });
    mockListEpics.mockReturnValue([]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Target issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ issue: 42, dryRun: true });

    expect(mockGetIssueWithComments).toHaveBeenCalledWith('owner/repo', 42);
    expect(mockPollIssues).not.toHaveBeenCalled();
    expect(mockProcessIssue).toHaveBeenCalledTimes(1);
    expect(mockProcessIssue).toHaveBeenCalledWith(
      42,
      'Target issue',
      'Target body',
      expect.objectContaining({ dryRun: true }),
      expect.any(Object),
      expect.objectContaining({ issueLabels: ['ready'] }),
    );
    expect(mockCreateSession).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      epicNum: undefined,
      milestone: undefined,
    }));
    expect(mockLog.dry).toHaveBeenCalledWith('Resolved --issue #42: Target issue');
    expect(mockLog.dry).toHaveBeenCalledWith(expect.stringContaining("Issue #42 is eligible: open, labeled 'ready', not blocked"));
    expect(mockUpdateEpicChecklist).not.toHaveBeenCalled();
  });

  test('--issue passes one parent epic context and updates only that checklist item', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      skipPostSessionReview: true,
      ...overrides,
    }) as any);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 42) {
        return {
          number: 42,
          title: 'Target child',
          body: 'Child body',
          labels: ['ready'],
          state: 'OPEN',
        };
      }
      return null;
    });
    mockListEpics.mockReturnValue([{
      number: 293,
      title: 'Parent Epic',
      body: `## Goal
Coordinate hosted work.

## Acceptance Criteria
- [ ] Child agents get parent context

## Checklist
- [ ] #42 Target child
- [ ] #43 Other child`,
      labels: ['epic'],
      state: 'OPEN',
    }]);
    let capturedEpicContext: any;
    mockProcessIssue.mockImplementation(async (_issueNum: number, _title: string, _body: string, _config: any, _session: any, options: any) => {
      capturedEpicContext = JSON.parse(JSON.stringify(options.epicContext));
      return {
        issueNum: 42,
        title: 'Target child',
        status: 'success',
        testsPassing: true,
        verifyPassing: true,
        verifySkipped: false,
        duration: 60,
        filesChanged: 5,
      };
    });

    await runCommand({ issue: 42 });

    expect(mockPollIssues).not.toHaveBeenCalled();
    expect(mockGetIssueWithComments.mock.calls.map((call) => call[1])).toEqual([42]);
    expect(mockCreateSession).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      epicNum: 293,
      epicTitle: 'Parent Epic',
    }));
    expect(mockProcessIssue).toHaveBeenCalledTimes(1);
    expect(capturedEpicContext).toEqual(expect.objectContaining({
      number: 293,
      title: 'Parent Epic',
      bodySummary: expect.stringContaining('Coordinate hosted work'),
      acceptanceCriteria: expect.arrayContaining(['- [ ] Child agents get parent context']),
    }));
    expect(capturedEpicContext.subIssues).toEqual([
      { issueNum: 42, title: 'Target child', checked: false },
      { issueNum: 43, title: 'Other child', checked: false },
    ]);
    expect(mockUpdateEpicChecklist).toHaveBeenCalledTimes(1);
    expect(mockUpdateEpicChecklist).toHaveBeenCalledWith('owner/repo', 293, 42, true);
  });

  test('--issue reports a delegated epic checklist update failure', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 42,
      title: 'Target child',
      body: 'Child body',
      labels: ['ready'],
      state: 'OPEN',
    });
    mockListEpics.mockReturnValue([{
      number: 293,
      title: 'Parent Epic',
      body: '- [ ] #42 Target child',
      labels: ['epic'],
      state: 'OPEN',
    }]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Target child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });
    mockUpdateEpicChecklist.mockReturnValue(false);

    await runCommand({ issue: 42 });

    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringContaining('Epic #293 checklist update failed for sub-issue #42'),
    );
    expect(process.exitCode).toBe(1);
  });

  test('--issue rejects parent epic misuse with --epic guidance', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 293,
      title: 'Parent Epic',
      body: '- [ ] #42',
      labels: ['ready', 'epic'],
      state: 'OPEN',
    });

    await runCommand({ issue: 293, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith('Issue #293 is labeled \'epic\'. Use alpha-loop run --epic 293 instead.');
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('--issue rejects blocked issues before session creation', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 42,
      title: 'Blocked issue',
      body: 'Body',
      labels: ['ready', 'blocked'],
      state: 'OPEN',
    });

    await runCommand({ issue: 42, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith('Issue #42 is blocked. Remove the \'blocked\' label before running --issue.');
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('--issue rejects closed issues before session creation', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 42,
      title: 'Closed issue',
      body: 'Body',
      labels: ['ready'],
      state: 'CLOSED',
    });

    await runCommand({ issue: 42, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith('Issue #42 is closed. Reopen it before running --issue.');
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('--issue rejects missing issues before session creation', async () => {
    mockGetIssueWithComments.mockReturnValue(null);

    await runCommand({ issue: 42, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith('Could not fetch issue #42. Check the issue number and repository before running --issue.');
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('--issue rejects ambiguous multi-parent child issues before mutation', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 42,
      title: 'Target child',
      body: 'Child body',
      labels: ['ready'],
      state: 'OPEN',
    });
    mockListEpics.mockReturnValue([
      { number: 293, title: 'Hosted Epic', body: '- [ ] #42 Target child', labels: ['epic'], state: 'OPEN' },
      { number: 294, title: 'Other Epic', body: '- [ ] #42 Target child', labels: ['epic'], state: 'OPEN' },
    ]);

    await runCommand({ issue: 42, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('Issue #42 is referenced by multiple open parent epics'));
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockUpdateEpicChecklist).not.toHaveBeenCalled();
  });

  test('--issue exits nonzero when the targeted issue pipeline fails', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 42,
      title: 'Target issue',
      body: 'Target body',
      labels: ['ready'],
      state: 'OPEN',
    });
    mockListEpics.mockReturnValue([]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Target issue',
      status: 'failure',
      testsPassing: false,
      verifyPassing: false,
      verifySkipped: false,
      duration: 60,
      filesChanged: 0,
    });

    await runCommand({ issue: 42, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith('Issue #42 failed during processing');
  });

  test.each([
    [{ issue: 42, epic: 293, dryRun: true }, '--epic'],
    [{ issue: 42, epics: '293,294', dryRun: true }, '--epics'],
    [{ issue: 42, verifyOnly: 293, dryRun: true }, '--verify-only'],
  ])('--issue rejects incompatible flag %s before fetching issues', async (options, flag) => {
    await runCommand(options as any);

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining(`--issue cannot be combined with ${flag}`));
    expect(mockGetIssueWithComments).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('processes all matching issues and exits', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Test issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({});

    expect(mockProcessIssue).toHaveBeenCalledWith(
      42, 'Test issue', 'Body',
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
    );
    expect(mockRepairSessionLearningArtifacts).not.toHaveBeenCalled();
    expect(mockRepairSessionSummaryArtifact).not.toHaveBeenCalled();
    expect(mockLog.info).toHaveBeenCalledWith('Skipping parent learning artifact repair; issue learnings are committed in child PRs');
    expect(mockFinalizeSession).toHaveBeenCalled();
  });

  test('runs one full-suite session gate for effective changed scope', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: true,
      testScope: 'changed',
      changedTestCommand: 'pnpm jest --findRelatedTests {files}',
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Test issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({});

    expect(mockRunFullSuiteGate).toHaveBeenCalledTimes(1);
    expect(mockRunFullSuiteGate).toHaveBeenCalledWith(expect.objectContaining({
      issues: [{ number: 42, title: 'Test issue' }],
      worktreePath: '/tmp/session-20260330-143000',
    }));
    expect(mockExec.mock.calls.some(([cmd, options]) => (
      String(cmd).startsWith('git checkout') && options?.cwd === process.cwd()
    ))).toBe(false);
    expect(mockRunFullSuiteGate.mock.invocationCallOrder[0]).toBeLessThan(
      mockFinalizeSession.mock.invocationCallOrder[0],
    );
  });

  test('does not add a session gate when changed scope falls back to full runs', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: true,
      testScope: 'changed',
      changedTestCommand: '',
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Test issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({});

    expect(mockRunFullSuiteGate).not.toHaveBeenCalled();
  });

  test('does not add a session gate when auto-merge is disabled', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: false,
      testScope: 'changed',
      changedTestCommand: 'pnpm jest --findRelatedTests {files}',
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Test issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({});

    expect(mockRunFullSuiteGate).not.toHaveBeenCalled();
  });

  test('marks the session failed when the end-of-session full suite cannot be fixed', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: true,
      testScope: 'changed',
      changedTestCommand: 'pnpm jest --findRelatedTests {files}',
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Test issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });
    mockRunFullSuiteGate.mockResolvedValue({ testsPassing: false, testOutput: 'still failing' });

    await runCommand({});

    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(
      expect.any(Object),
      'failed',
      'failed',
      expect.any(Object),
    );
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('full test suite failed'));
  });

  test('one SIGINT aborts the active issue, skips the remaining queue, and finalizes once', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: true,
      skipPostSessionReview: true,
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Interrupted issue', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Must not start', body: 'Body', labels: ['ready'] },
    ]);

    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    mockProcessIssue.mockImplementation((_issueNum, _title, _body, _config, _session, options) => {
      notifyStarted();
      const signal = (options as { signal: AbortSignal }).signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const run = runCommand({});
    await started;
    process.emit('SIGINT');
    await run;

    expect(mockProcessIssue).toHaveBeenCalledTimes(1);
    expect((mockProcessIssue.mock.calls[0][5] as { signal: AbortSignal }).signal.aborted).toBe(true);
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      worktreePath: '/tmp/session-20260330-143000',
    }));
    expect(mockFinalizeSession).toHaveBeenCalledTimes(1);
  });

  test('one SIGINT aborts the active batch and never starts the next batch', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: true,
      batch: true,
      batchSize: 1,
      skipPostSessionReview: true,
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Interrupted batch', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Must not start', body: 'Body', labels: ['ready'] },
    ]);

    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    mockProcessBatch.mockImplementation((_issues, _config, _session, options) => {
      notifyStarted();
      const signal = options?.signal;
      if (!signal) throw new Error('expected run cancellation signal');
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const run = runCommand({ batch: true, batchSize: 1 });
    await started;
    process.emit('SIGINT');
    await run;

    expect(mockProcessBatch).toHaveBeenCalledTimes(1);
    expect(mockProcessBatch.mock.calls[0][0].map((issue) => issue.number)).toEqual([42]);
    expect(mockProcessBatch.mock.calls[0][3]?.signal?.aborted).toBe(true);
    expect(mockFinalizeSession).toHaveBeenCalledTimes(1);
  });

  test('runs post-session review inside the dedicated session worktree', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: true,
      skipPostSessionReview: false,
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Review issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Review issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 1,
      filesChanged: 1,
    });

    await runCommand({});

    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/tmp/session-20260330-143000',
    }));
    expect(mockExec.mock.calls.some(([cmd, options]) => (
      String(cmd).startsWith('git checkout') && options?.cwd === process.cwd()
    ))).toBe(false);
  });

  test('fails the session when post-session review omits its gate artifact', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      autoMerge: true,
      maxTestRetries: 1,
      skipPostSessionReview: false,
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Review issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Review issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 1,
      filesChanged: 1,
    });
    mockReadGateResult.mockReturnValue({
      passed: false,
      summary: 'Gate agent did not write a valid result file',
      findings: [{
        severity: 'critical',
        description: 'Missing gate artifact',
        fixed: false,
      }],
    });

    await runCommand({});

    expect(process.exitCode).toBe(1);
    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(
      expect.anything(),
      'failed',
      'failed',
      expect.anything(),
    );
    expect(mockLog.error).toHaveBeenCalledWith(
      'Post-session review failed: Gate agent did not write a valid result file',
    );
  });

  test.each([true, false])('quick mode passes current lease permission %s to its shared worktree', async permission => {
    mockAllowDestructive.mockReturnValue(permission);
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({ ...overrides, quick: true, autoMerge: true }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'First issue', body: 'Body A', labels: ['ready'] },
      { number: 43, title: 'Second issue', body: 'Body B', labels: ['ready'] },
    ]);
    mockSetupWorktree.mockResolvedValue({ path: '/tmp/quick-shared', branch: 'agent/issue-42', resumed: false });
    mockProcessIssue.mockImplementation(async (issueNum: number, title: string) => ({
      issueNum,
      title,
      status: 'success' as const,
      testsPassing: true,
      verifyPassing: false,
      verifySkipped: true,
      duration: 30,
      filesChanged: 2,
    }));
    mockFinalizeQuickRun.mockResolvedValue({
      testsPassing: true,
      testOutput: 'All tests passed',
      prUrl: 'https://github.com/owner/repo/pull/9',
      merged: true,
    });

    await runCommand({});

    // One shared worktree, created once
    expect(mockSetupWorktree).toHaveBeenCalledTimes(1);
    expect(mockAllowDestructive).toHaveBeenCalledWith(expect.objectContaining({ quick: true }), 42);
    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({ issueNum: 42, allowDestructive: permission }));
    const recheck = mockSetupWorktree.mock.calls[0][0].checkDestructivePermission;
    expect(recheck?.()).toBe(permission);
    mockAllowDestructive.mockReturnValue(!permission);
    expect(recheck?.()).toBe(!permission);

    // Both issues processed with the shared quick worktree
    expect(mockProcessIssue).toHaveBeenCalledTimes(2);
    for (const call of mockProcessIssue.mock.calls) {
      expect(call[5]).toEqual(expect.objectContaining({
        quickWorktree: { path: '/tmp/quick-shared', branch: 'agent/issue-42' },
      }));
    }

    // Deferred test + PR pass runs once with both issues
    expect(mockFinalizeQuickRun).toHaveBeenCalledTimes(1);
    expect(mockFinalizeQuickRun).toHaveBeenCalledWith(expect.objectContaining({
      issues: [
        { number: 42, title: 'First issue', labels: ['ready'] },
        { number: 43, title: 'Second issue', labels: ['ready'] },
      ],
      worktreePath: '/tmp/quick-shared',
      worktreeBranch: 'agent/issue-42',
    }));

    // One learning extraction for the whole run, not one per issue
    expect(mockExtractLearnings).toHaveBeenCalledTimes(1);
    expect(mockExtractLearnings).toHaveBeenCalledWith(expect.objectContaining({
      issueNum: 42,
      status: 'success',
      testOutput: 'All tests passed',
    }));
    expect(mockFinalizeSession).toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  test('quick mode records a failure and keeps the session failed when the finalize pass fails tests', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({ ...overrides, quick: true, autoMerge: true }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'First issue', body: 'Body A', labels: ['ready'] },
    ]);
    mockSetupWorktree.mockResolvedValue({ path: '/tmp/quick-shared', branch: 'agent/issue-42', resumed: false });
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'First issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: false,
      verifySkipped: true,
      duration: 30,
      filesChanged: 2,
    });
    mockFinalizeQuickRun.mockResolvedValue({
      testsPassing: false,
      testOutput: 'TESTS FAILED',
      prUrl: 'https://github.com/owner/repo/pull/9',
      merged: false,
    });

    await runCommand({});

    expect(mockFinalizeQuickRun).toHaveBeenCalledTimes(1);
    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(expect.any(Object), 'failed', 'failed', expect.any(Object));

    // Results handed to finalizeSession must be demoted — a failed finalize
    // pass shipped nothing, so nothing may claim success (or "Closes #N").
    const finalizedSession = mockFinalizeSession.mock.calls[0][0] as any;
    const demoted = finalizedSession.results.find((r: any) => r.issueNum === 42);
    expect(demoted.status).toBe('failure');
    expect(demoted.testsPassing).toBe(false);
    expect(mockSaveResult).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      issueNum: 42,
      status: 'failure',
    }));
  });

  test('quick mode un-flips the epic checklist when the finalize pass fails', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({ ...overrides, quick: true, autoMerge: true }) as any);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 900) {
        return { number: 900, title: 'Quick epic', body: '- [ ] #901 Child issue', labels: ['epic'], state: 'OPEN' } as any;
      }
      if (issueNum === 901) {
        return { number: 901, title: 'Child issue', body: 'Body', labels: ['ready'], state: 'OPEN' } as any;
      }
      return null;
    });
    mockSetupWorktree.mockResolvedValue({ path: '/tmp/quick-shared', branch: 'agent/issue-901', resumed: false });
    mockProcessIssue.mockResolvedValue({
      issueNum: 901,
      title: 'Child issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: false,
      verifySkipped: true,
      duration: 30,
      filesChanged: 2,
    });
    mockFinalizeQuickRun.mockResolvedValue({
      testsPassing: false,
      testOutput: 'TESTS FAILED',
      prUrl: 'https://github.com/owner/repo/pull/77',
      merged: false,
    });

    await runCommand({ epic: 900 });

    // Flipped on per-issue success, un-flipped when the deferred pass failed —
    // the epic must never claim work whose code never reached the branch.
    expect(mockUpdateEpicChecklist.mock.calls).toEqual([
      ['owner/repo', 900, 901, true],
      ['owner/repo', 900, 901, false],
    ]);

    // And the demotion itself — the mechanism that stops finalizeSession from
    // emitting "Closes #901" — must hold independently of the checklist.
    const finalizedSession = mockFinalizeSession.mock.calls[0][0] as any;
    const demoted = finalizedSession.results.find((r: any) => r.issueNum === 901);
    expect(demoted.status).toBe('failure');
    expect(demoted.testsPassing).toBe(false);
  });


  test('continues other eligible work when one issue is waiting for human feedback', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Needs clarification', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Still eligible', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue
      .mockResolvedValueOnce({
        issueNum: 42,
        title: 'Needs clarification',
        status: 'waiting',
        waitingStatus: 'human_input_requested',
        waitingReason: 'Need a decision',
        humanInputQuestion: 'Which option should be used?',
        testsPassing: false,
        verifyPassing: false,
        verifySkipped: true,
        duration: 10,
        filesChanged: 0,
      })
      .mockResolvedValueOnce({
        issueNum: 43,
        title: 'Still eligible',
        status: 'success',
        testsPassing: true,
        verifyPassing: true,
        verifySkipped: false,
        duration: 60,
        filesChanged: 5,
      });

    await runCommand({ dryRun: true });

    expect(mockProcessIssue.mock.calls.map((call) => call[0])).toEqual([42, 43]);
    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(expect.any(Object), 'human_input_requested', 'human_input_requested', expect.any(Object));
    expect(process.exitCode).toBeUndefined();
  });

  test('repairs session learning artifacts only when auto-merge uses a session branch', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) =>
      makeConfig({ ...overrides, autoMerge: true, skipPostSessionReview: true }) as any,
    );
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Test issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({});

    expect(mockRepairSessionLearningArtifacts).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'session/20260330-143000',
      sessionLogsDir: '/tmp/sessions/logs',
      issues: [expect.objectContaining({ issueNum: 42, title: 'Test issue', status: 'success', duration: 60 })],
    }));
    expect(mockRepairSessionSummaryArtifact).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: 'session/20260330-143000',
    }));
    expect(mockFinalizeSession).toHaveBeenCalled();
  });

  test('starts the next sequential issue while background work is pending and drains before summary and finalization', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) =>
      makeConfig({ ...overrides, autoMerge: true, skipPostSessionReview: true }) as any,
    );
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'First issue', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Second issue', body: 'Body', labels: ['ready'] },
    ]);

    let resolveBackground!: () => void;
    const backgroundGate = new Promise<void>((resolve) => { resolveBackground = resolve; });
    let signalSecondIssueStarted!: () => void;
    const secondIssueStarted = new Promise<void>((resolve) => { signalSecondIssueStarted = resolve; });
    let artifactReady = false;
    let summarySawArtifact = false;
    let finalizeSawArtifact = false;

    mockProcessIssue.mockImplementation(async (issueNum: number, title: string, _body, _config, session) => {
      if (issueNum === 42) {
        const promise = backgroundGate.then(() => { artifactReady = true; });
        void promise.catch(() => undefined);
        (session.pendingBackgroundTasks ??= []).push({ issueNum, stage: 'learn', promise });
      } else {
        signalSecondIssueStarted();
      }
      return {
        issueNum,
        title,
        status: 'success',
        testsPassing: true,
        verifyPassing: true,
        verifySkipped: false,
        duration: 60,
        filesChanged: 5,
      };
    });
    mockGenerateSessionSummary.mockImplementation(async () => {
      summarySawArtifact = artifactReady;
      return null;
    });
    mockFinalizeSession.mockImplementation(async () => {
      finalizeSawArtifact = artifactReady;
      return null;
    });

    const runPromise = runCommand({});
    await secondIssueStarted;

    expect(artifactReady).toBe(false);
    expect(mockGenerateSessionSummary).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();

    resolveBackground();
    await runPromise;

    expect(summarySawArtifact).toBe(true);
    expect(finalizeSawArtifact).toBe(true);
    expect(mockProcessIssue.mock.calls.map((call) => call[0])).toEqual([42, 43]);
  });

  test('records rejected background tasks without changing successful issue results', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) =>
      makeConfig({ ...overrides, autoMerge: true, skipPostSessionReview: true }) as any,
    );
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Successful issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockImplementation(async (issueNum: number, title: string, _body, _config, session) => {
      const promise = Promise.reject(new Error('learning agent failed'));
      void promise.catch(() => undefined);
      (session.pendingBackgroundTasks ??= []).push({ issueNum, stage: 'learn', promise });
      return {
        issueNum,
        title,
        status: 'success',
        testsPassing: true,
        verifyPassing: true,
        verifySkipped: false,
        duration: 60,
        filesChanged: 5,
      };
    });

    await runCommand({});

    expect(mockRecordSessionBackgroundTaskError).toHaveBeenCalledWith(expect.any(Object), {
      issueNum: 42,
      stage: 'learn',
      message: 'learning agent failed',
    });
    expect(mockTransitionSessionStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        results: [expect.objectContaining({ issueNum: 42, status: 'success' })],
      }),
      'completed',
      'completed',
      expect.any(Object),
    );
  });

  test('processes a single epic scheduled in the requested milestone', async () => {
    mockListEpics.mockReturnValue([
      {
        number: 195,
        title: 'Scheduled Epic',
        body: '- [ ] #201 Build scheduled child',
        labels: ['epic'],
        milestone: 'Sprint 1',
      },
    ]);
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 201) {
        return { number: 201, title: 'Build scheduled child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockProcessIssue.mockResolvedValue({
      issueNum: 201,
      title: 'Build scheduled child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ milestone: 'Sprint 1', dryRun: true });

    expect(mockListEpics).toHaveBeenCalledWith('owner/repo', { milestone: 'Sprint 1' });
    expect(mockPollIssues).not.toHaveBeenCalled();
    expect(mockCreateSession).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      epicNum: 195,
      epicTitle: 'Scheduled Epic',
      milestone: undefined,
    }));
    expect(mockProcessIssue).toHaveBeenCalledWith(
      201,
      'Build scheduled child',
      'Child body',
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
    );
  });

  test('surfaces multiple epics scheduled in a milestone and exits with guidance', async () => {
    mockListEpics.mockReturnValue([
      { number: 195, title: 'First Epic', body: '- [ ] #201', labels: ['epic'], milestone: 'Sprint 1' },
      { number: 196, title: 'Second Epic', body: '- [ ] #202', labels: ['epic'], milestone: 'Sprint 1' },
    ]);

    await runCommand({ milestone: 'Sprint 1', dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('falls back to flat milestone flow when no epics are scheduled and filters epic parents', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Flat issue', body: 'Body', labels: ['ready'] },
      { number: 195, title: 'Parent Epic', body: '- [ ] #42', labels: ['ready', 'epic'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Flat issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ milestone: 'Sprint 1', dryRun: true });

    expect(mockListEpics).toHaveBeenCalledWith('owner/repo', { milestone: 'Sprint 1' });
    expect(mockPollIssues).toHaveBeenCalledWith('owner/repo', 'ready', 100, expect.objectContaining({
      milestone: 'Sprint 1',
    }));
    expect(mockProcessIssue).toHaveBeenCalledTimes(1);
    expect(mockProcessIssue).toHaveBeenCalledWith(
      42,
      'Flat issue',
      'Body',
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
    );
  });

  test('--skip-epic preserves flat milestone flow without epic discovery', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Flat issue', body: 'Body', labels: ['ready'] },
      { number: 195, title: 'Parent Epic', body: '- [ ] #42', labels: ['ready', 'epic'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Flat issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ milestone: 'Sprint 1', skipEpic: true, dryRun: true });

    expect(mockListEpics).not.toHaveBeenCalled();
    expect(mockPollIssues).toHaveBeenCalledWith('owner/repo', 'ready', 100, expect.objectContaining({
      milestone: 'Sprint 1',
    }));
    expect(mockProcessIssue).toHaveBeenCalledTimes(1);
  });

  test('--epic overrides milestone-targeted epic discovery', async () => {
    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Forced Epic', body: '- [ ] #201 Build forced child', labels: ['epic'] };
      }
      if (issueNum === 201) {
        return { number: 201, title: 'Build forced child', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockProcessIssue.mockResolvedValue({
      issueNum: 201,
      title: 'Build forced child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ milestone: 'Sprint 1', epic: 195, dryRun: true });

    expect(mockListEpics).not.toHaveBeenCalled();
    expect(mockPollIssues).not.toHaveBeenCalled();
    expect(mockCreateSession).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      epicNum: 195,
      milestone: undefined,
    }));
    expect(mockProcessIssue).toHaveBeenCalledWith(
      201,
      'Build forced child',
      'Child body',
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
    );
  });

  test('--epic rejects issues that are not labeled epic', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 195,
      title: 'Unlabeled tracker',
      body: '- [ ] #201',
      labels: ['ready'],
    });

    await runCommand({ epic: 195, dryRun: true });

    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockPollIssues).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('--verify-only rejects issues that are not labeled epic', async () => {
    mockGetIssueWithComments.mockReturnValue({
      number: 195,
      title: 'Unlabeled tracker',
      body: '- [x] #201',
      labels: ['ready'],
    });

    await runCommand({ verifyOnly: 195 });

    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('exits cleanly when no issues found', async () => {
    mockPollIssues.mockReturnValue([]);

    await runCommand({});

    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockFinalizeSession).toHaveBeenCalled();
  });

  test('passes CLI options to config as overrides', async () => {
    mockPollIssues.mockReturnValue([]);

    await runCommand({
      dryRun: true,
      model: 'sonnet',
      skipTests: true,
      autoMerge: true,
    });

    expect(mockLoadConfig).toHaveBeenCalledWith(expect.objectContaining({
      dryRun: true,
      model: 'sonnet',
      skipTests: true,
      autoMerge: true,
    }));
  });

  test('exits when repo is not configured', async () => {
    mockLoadConfig.mockReturnValue(makeConfig({ repo: '' }) as any);

    await runCommand({});

    expect(process.exitCode).toBe(1);
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('checks prerequisites before fetching issues', async () => {
    mockPollIssues.mockReturnValue([]);

    await runCommand({});

    // Should check for gh, git, claude
    expect(mockExec).toHaveBeenCalledWith('command -v "gh"');
    expect(mockExec).toHaveBeenCalledWith('command -v "git"');
    expect(mockExec).toHaveBeenCalledWith('command -v "claude"');
  });

  test('aborts on expired agent OAuth before creating any session state', async () => {
    mockProbeAgentLiveness.mockResolvedValue({
      ok: false,
      duration: 250,
      failure: {
        kind: 'authentication',
        fingerprint: 'authentication:oauth-session-expired',
        diagnostic: 'OAuth session expired and could not be refreshed',
        durationMs: 250,
      },
    });

    await runCommand({ skipEpic: true });

    expect(process.exitCode).toBe(1);
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('OAuth session expired'));
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockEnsureSessionWorktree).not.toHaveBeenCalled();
    expect(mockPollIssues).not.toHaveBeenCalled();
    expect(mockProcessIssue).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();
    expect(mockExec.mock.invocationCallOrder.at(-1)).toBeLessThan(
      mockProbeAgentLiveness.mock.invocationCallOrder[0],
    );
  });

  test('dry runs validate required binaries without invoking the agent liveness probe', async () => {
    await runCommand({ skipEpic: true, dryRun: true });

    expect(mockExec).toHaveBeenCalledWith('command -v "gh"');
    expect(mockExec).toHaveBeenCalledWith('command -v "git"');
    expect(mockExec).toHaveBeenCalledWith('command -v "claude"');
    expect(mockProbeAgentLiveness).not.toHaveBeenCalled();
  });

  test('checks the backing CLI for local-agent aliases', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      agent: 'lmstudio',
      model: 'local-model',
      ...overrides,
    }) as any);

    await runCommand({ skipEpic: true });

    expect(mockExec).toHaveBeenCalledWith('command -v "claude"');
    expect(mockExec).not.toHaveBeenCalledWith('command -v "lmstudio"');
    expect(mockProbeAgentLiveness).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'lmstudio',
      model: 'local-model',
    }));
  });

  test('checks and probes the effective implementation agent override', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      agent: 'claude',
      model: 'opus',
      pipeline: { implement: { agent: 'codex', model: 'gpt-5.4' } },
      ...overrides,
    }) as any);

    await runCommand({ skipEpic: true });

    expect(mockExec).toHaveBeenCalledWith('command -v "codex"');
    expect(mockExec).not.toHaveBeenCalledWith('command -v "claude"');
    expect(mockProbeAgentLiveness).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'codex',
      model: 'gpt-5.4',
    }));
  });

  test('stops the sequential queue and suppresses a zero-success session PR when auth is lost', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'First issue', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Second issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'First issue',
      status: 'failure',
      failureReason: 'agent-unavailable',
      agentFailure: {
        kind: 'authentication',
        fingerprint: 'authentication:oauth-session-expired',
        diagnostic: 'OAuth session expired and could not be refreshed',
        durationMs: 300,
      },
      testsPassing: false,
      verifyPassing: false,
      verifySkipped: false,
      duration: 0,
      filesChanged: 0,
    });

    await runCommand({ skipEpic: true });

    expect(mockProcessIssue).toHaveBeenCalledTimes(1);
    expect(mockProcessIssue).toHaveBeenCalledWith(42, expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());
    expect(mockFinalizeSession).not.toHaveBeenCalled();
    expect(mockRecordSessionError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      issueNum: 42,
      message: expect.stringContaining('OAuth session expired'),
    }));
    expect(process.exitCode).toBe(1);
  });

  test('stops the batch queue and suppresses empty-session finalization when auth is lost', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      batch: true,
      batchSize: 1,
      ...overrides,
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'First issue', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Second issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessBatch.mockResolvedValue([{
      issueNum: 42,
      title: 'First issue',
      status: 'failure',
      failureReason: 'agent-unavailable',
      agentFailure: {
        kind: 'authentication',
        fingerprint: 'authentication:oauth-session-expired',
        diagnostic: 'OAuth session expired and could not be refreshed',
        durationMs: 300,
      },
      testsPassing: false,
      verifyPassing: false,
      verifySkipped: false,
      duration: 0,
      filesChanged: 0,
    }]);

    await runCommand({ skipEpic: true, batch: true, batchSize: 1 });

    expect(mockProcessBatch).toHaveBeenCalledTimes(1);
    expect(mockFinalizeSession).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test('finalizes prior successes without invoking more agents when auth is lost mid-session', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'First issue', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Second issue', body: 'Body', labels: ['ready'] },
      { number: 44, title: 'Unattempted issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue
      .mockResolvedValueOnce({
        issueNum: 42,
        title: 'First issue',
        status: 'success',
        testsPassing: true,
        verifyPassing: true,
        verifySkipped: false,
        duration: 60,
        filesChanged: 2,
      })
      .mockResolvedValueOnce({
        issueNum: 43,
        title: 'Second issue',
        status: 'failure',
        failureReason: 'agent-unavailable',
        agentFailure: {
          kind: 'authentication',
          fingerprint: 'authentication:oauth-session-expired',
          diagnostic: 'OAuth session expired and could not be refreshed',
          durationMs: 300,
        },
        testsPassing: false,
        verifyPassing: false,
        verifySkipped: false,
        duration: 0,
        filesChanged: 0,
      });
    mockFinalizeSession.mockResolvedValue('https://github.com/owner/repo/pull/500');

    await runCommand({ skipEpic: true });

    expect(mockProcessIssue).toHaveBeenCalledTimes(2);
    expect(mockFinalizeSession).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(mockEmitLifecycleEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.failed',
      context: expect.objectContaining({
        prUrl: 'https://github.com/owner/repo/pull/500',
        metadata: expect.objectContaining({ successCount: 1, issueCount: 2 }),
      }),
    }));
    expect(process.exitCode).toBe(1);
  });

  test('quick mode re-queues unshipped builds and skips deferred finalization after auth loss', async () => {
    mockLoadConfig.mockImplementation((overrides: any = {}) => makeConfig({
      ...overrides,
      quick: true,
      autoMerge: true,
    }) as any);
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Built but unshipped', body: 'Body', labels: ['ready'] },
      { number: 43, title: 'Auth failure', body: 'Body', labels: ['ready'] },
      { number: 44, title: 'Unattempted issue', body: 'Body', labels: ['ready'] },
    ]);
    mockSetupWorktree.mockResolvedValue({
      path: '/tmp/quick-shared',
      branch: 'agent/issue-42',
      resumed: false,
    });
    mockProcessIssue
      .mockResolvedValueOnce({
        issueNum: 42,
        title: 'Built but unshipped',
        status: 'success',
        testsPassing: true,
        verifyPassing: false,
        verifySkipped: true,
        duration: 30,
        filesChanged: 2,
      })
      .mockResolvedValueOnce({
        issueNum: 43,
        title: 'Auth failure',
        status: 'failure',
        failureReason: 'agent-unavailable',
        agentFailure: {
          kind: 'authentication',
          fingerprint: 'authentication:oauth-session-expired',
          diagnostic: 'OAuth session expired and could not be refreshed',
          durationMs: 300,
        },
        testsPassing: false,
        verifyPassing: false,
        verifySkipped: false,
        duration: 0,
        filesChanged: 0,
      });

    await runCommand({ skipEpic: true });

    expect(mockProcessIssue).toHaveBeenCalledTimes(2);
    expect(mockFinalizeQuickRun).not.toHaveBeenCalled();
    expect(mockFinalizeSession).not.toHaveBeenCalled();
    expect(mockLabelIssue).toHaveBeenCalledWith('owner/repo', 42, 'ready', 'in-progress');
    expect(mockSaveResult).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      issueNum: 42,
      status: 'failure',
      failureReason: 'agent-unavailable',
    }));
    expect(mockCleanupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      worktreePath: '/tmp/quick-shared',
      preserveIfCommits: true,
    }));
    expect(mockRecordSessionError).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      issueNum: 43,
    }));
    expect(process.exitCode).toBe(1);
  });

  test('passes compact parent epic context to sub-issue processing for --epic runs', async () => {
    const epicBody = `## Goal
Ship the epic as a coordinated set of sub-issues.

## Acceptance Criteria
- [ ] Parent agents understand the epic
- [ ] Sibling ordering is visible

## Checklist
- [x] #188 Add epic issue template during init
- [ ] #189 Inject parent epic context into sub-issue agents`;

    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: epicBody, labels: ['epic'] };
      }
      if (issueNum === 189) {
        return { number: 189, title: 'Child Issue', body: 'Child body', labels: ['ready'] };
      }
      return null;
    });
    mockProcessIssue.mockResolvedValue({
      issueNum: 189,
      title: 'Child Issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({ epic: 195, dryRun: true });

    expect(mockGetIssueWithComments.mock.calls.filter((call) => call[1] === 195)).toHaveLength(1);
    const options = mockProcessIssue.mock.calls[0][5] as any;
    expect(options.epicContext).toEqual(expect.objectContaining({
      number: 195,
      title: 'Parent Epic',
      bodySummary: expect.stringContaining('Ship the epic'),
      acceptanceCriteria: expect.arrayContaining(['- [ ] Parent agents understand the epic']),
    }));
    expect(options.epicContext.subIssues).toEqual([
      { issueNum: 188, title: 'Add epic issue template during init', checked: true },
      { issueNum: 189, title: 'Inject parent epic context into sub-issue agents', checked: false },
    ]);
  });

  test('passes parent epic context to batch processing for --epic batch runs', async () => {
    const epicBody = `## Goal
Coordinate batch children.

## Acceptance Criteria
- [ ] Batch agents understand the epic

## Checklist
- [ ] #189 First child
- [ ] #190 Second child`;

    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: epicBody, labels: ['epic'] };
      }
      if (issueNum === 189) {
        return { number: 189, title: 'First child', body: 'First body', labels: ['ready'] };
      }
      if (issueNum === 190) {
        return { number: 190, title: 'Second child', body: 'Second body', labels: ['ready'] };
      }
      return null;
    });
    mockProcessBatch.mockResolvedValue([
      { issueNum: 189, title: 'First child', status: 'success', testsPassing: true, verifyPassing: true, verifySkipped: true, duration: 30, filesChanged: 1 },
      { issueNum: 190, title: 'Second child', status: 'success', testsPassing: true, verifyPassing: true, verifySkipped: true, duration: 30, filesChanged: 1 },
    ]);

    await runCommand({ epic: 195, dryRun: true, batch: true });

    const options = mockProcessBatch.mock.calls[0][3] as any;
    expect(options.epicContext).toEqual(expect.objectContaining({
      number: 195,
      title: 'Parent Epic',
      bodySummary: expect.stringContaining('Coordinate batch children'),
    }));
    expect(mockProcessIssue).not.toHaveBeenCalled();
  });

  test('stops an epic batch queue after a transient setup failure', async () => {
    const epicBody = `## Ordered Sub-Issues
- [ ] #189 First child
- [ ] #190 Second child`;

    mockGetIssueWithComments.mockImplementation((_repo: string, issueNum: number) => {
      if (issueNum === 195) {
        return { number: 195, title: 'Parent Epic', body: epicBody, labels: ['epic'] };
      }
      if (issueNum === 189) {
        return { number: 189, title: 'First child', body: 'First body', labels: ['ready'] };
      }
      if (issueNum === 190) {
        return { number: 190, title: 'Second child', body: 'Second body', labels: ['ready'] };
      }
      return null;
    });
    mockProcessBatch.mockResolvedValueOnce([
      {
        issueNum: 189,
        title: 'First child',
        status: 'failure',
        failureReason: 'transient',
        testsPassing: false,
        verifyPassing: false,
        verifySkipped: false,
        duration: 1,
        filesChanged: 0,
      },
    ]);

    await runCommand({ epic: 195, dryRun: true, batch: true, batchSize: 1 });

    expect(mockProcessBatch).toHaveBeenCalledTimes(1);
    expect(mockProcessBatch.mock.calls[0][0].map((issue) => issue.number)).toEqual([189]);
  });

  test('does not pass epic context for flat runs', async () => {
    mockPollIssues.mockReturnValue([
      { number: 42, title: 'Test issue', body: 'Body', labels: ['ready'] },
    ]);
    mockProcessIssue.mockResolvedValue({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 5,
    });

    await runCommand({});

    const flatOptions = mockProcessIssue.mock.calls[0][5] as Record<string, unknown> | undefined;
    expect(flatOptions?.epicContext).toBeUndefined();
  });
});
