import { createSession, createVerifySession, ensureSessionWorktree, saveResult, getPreviousResult, finalizeSession, writeCrashMarker, loadCrashMarkers, clearCrashMarker, recordEpicVerificationAudit, writeEpicVerificationAuditArtifact } from '../../src/lib/session';
import type { EpicVerificationAudit } from '../../src/lib/session';
import type { PipelineResult } from '../../src/lib/pipeline';
import type { BranchAncestryMode, QueueSessionContext } from '../../src/lib/epic-queue';

jest.mock('../../src/lib/shell', () => ({
  exec: jest.fn(),
  formatTimestamp: jest.fn().mockReturnValue('20260101-000000'),
  shellQuote: (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`,
}));

jest.mock('../../src/lib/worktree', () => ({
  allowDestructiveWorktreeSetup: jest.fn(),
  setupWorktree: jest.fn(),
}));

// node:fs is mocked below, so run the cross-process git lock inline.
jest.mock('../../src/lib/lease', () => ({
  ...jest.requireActual('../../src/lib/lease'),
  withFileLockSync: jest.fn((_path: string, fn: () => unknown) => fn()),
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

jest.mock('../../src/lib/github', () => ({
  createPR: jest.fn(),
  updateProjectStatus: jest.fn(() => true),
}));

jest.mock('../../src/lib/learning', () => ({
  repairSessionLearningArtifacts: jest.fn(),
  repairSessionSummaryArtifact: jest.fn(),
}));

jest.mock('node:fs', () => ({
  mkdirSync: jest.fn(),
  writeFileSync: jest.fn(),
  existsSync: jest.fn(),
  readdirSync: jest.fn(),
  readFileSync: jest.fn(),
  unlinkSync: jest.fn(),
  renameSync: jest.fn(),
}));

import { exec } from '../../src/lib/shell';
import { allowDestructiveWorktreeSetup, setupWorktree } from '../../src/lib/worktree';
import { createPR } from '../../src/lib/github';
import { repairSessionLearningArtifacts, repairSessionSummaryArtifact } from '../../src/lib/learning';
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, unlinkSync, renameSync } from 'node:fs';
import type { Config } from '../../src/lib/config';

const mockExec = exec as jest.MockedFunction<typeof exec>;
const mockAllowDestructive = jest.mocked(allowDestructiveWorktreeSetup);
const mockSetupWorktree = setupWorktree as jest.MockedFunction<typeof setupWorktree>;
const mockCreatePR = createPR as jest.MockedFunction<typeof createPR>;
const mockMkdirSync = mkdirSync as jest.MockedFunction<typeof mkdirSync>;
const mockWriteFileSync = writeFileSync as jest.MockedFunction<typeof writeFileSync>;
const mockExistsSync = existsSync as jest.MockedFunction<typeof existsSync>;
const mockReaddirSync = readdirSync as jest.MockedFunction<typeof readdirSync>;
const mockReadFileSync = readFileSync as jest.MockedFunction<typeof readFileSync>;
const mockUnlinkSync = unlinkSync as jest.MockedFunction<typeof unlinkSync>;
const mockRenameSync = renameSync as jest.MockedFunction<typeof renameSync>;
const mockRepairSessionLearningArtifacts = repairSessionLearningArtifacts as jest.MockedFunction<typeof repairSessionLearningArtifacts>;
const mockRepairSessionSummaryArtifact = repairSessionSummaryArtifact as jest.MockedFunction<typeof repairSessionSummaryArtifact>;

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
    mergeGate: { requireChecks: true, timeoutSeconds: 900, onTimeout: 'block' },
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
    pricing: {},
    pipeline: {},
    ...overrides,
  };
}

function makeQueueContext(overrides: Partial<QueueSessionContext> = {}): QueueSessionContext {
  const mode: BranchAncestryMode = overrides.branchAncestryMode ?? 'stacked';
  const previousSessionBranch = overrides.previousSessionBranch ?? 'session/epic-205-first';
  const dependsOnSessionBranch = overrides.dependsOnSessionBranch
    ?? (mode === 'stacked' ? previousSessionBranch : null);

  return {
    queueId: 'queue-20260521T101112Z',
    queueIndex: 2,
    queueTotal: 3,
    currentEpic: { number: 166, title: 'Second Epic' },
    previousEpic: {
      number: 205,
      title: 'First Epic',
      sessionBranch: 'session/epic-205-first',
      sessionPrUrl: 'https://github.com/owner/repo/pull/205',
    },
    nextEpic: { number: 214, title: 'Third Epic' },
    previousSessionBranch,
    previousSessionPrUrl: 'https://github.com/owner/repo/pull/205',
    branchAncestryMode: mode,
    branchedFromBranch: mode === 'stacked' ? 'session/epic-205-first' : 'master',
    dependsOnSessionBranch,
    dependsOnSessionPrUrl: mode === 'stacked' ? 'https://github.com/owner/repo/pull/205' : null,
    rebaseOntoBranch: mode === 'stacked' ? 'master' : null,
    dependencyWarnings: ['Epic #166 declares a dependency on queued epic #205.'],
    overlapWarnings: ['Epics #166 and #214 both mention src/lib/session.ts.'],
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAllowDestructive.mockReturnValue(true);
  mockExec.mockReturnValue({ stdout: '', stderr: '', exitCode: 0 });
  mockExistsSync.mockReturnValue(false);
  mockReaddirSync.mockReturnValue([]);
  mockReadFileSync.mockReturnValue('');
  mockSetupWorktree.mockImplementation(async (options) => ({
    path: options.worktreePath ?? '/project/.worktrees/session-test',
    branch: options.branch ?? `agent/issue-${options.issueNum}`,
    resumed: false,
  }));
});

describe('createSession', () => {
  test.each(['missing', 'lost during setup'])('refuses a resumed session reset when the issue lease is %s', async scenario => {
    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, { issueNum: 42, slugOverride: 'issue-42-test' });
    mockAllowDestructive.mockReturnValue(scenario !== 'missing');
    mockSetupWorktree.mockImplementation(async options => {
      mockAllowDestructive.mockReturnValue(false);
      return { path: options.worktreePath!, branch: options.branch!, resumed: true };
    });

    await expect(ensureSessionWorktree(session, config)).rejects.toThrow(/issue #42.*lease/);
    expect(mockExec.mock.calls.some(([cmd]) => /git (reset|commit|push)/.test(cmd))).toBe(false);
    expect(session.worktreePath).toBeUndefined();
    // A failed attempt must not cache the checkout and bypass the guard on retry.
    await expect(ensureSessionWorktree(session, config)).rejects.toThrow(/lease/);
  });

  test('allows a resumed session reset while the issue lease is still owned', async () => {
    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, { issueNum: 42, slugOverride: 'issue-42-test' });
    mockSetupWorktree.mockImplementation(async options => ({
      path: options.worktreePath!, branch: options.branch!, resumed: true,
    }));

    await ensureSessionWorktree(session, config);

    expect(mockExec).toHaveBeenCalledWith("git reset --hard 'origin/master'", { cwd: session.worktreePath });
  });

  test.each([true, false])('checks the target issue lease for session setup (permission %s)', async permission => {
    const config = makeConfig();
    const session = createSession(config, { issueNum: 42, parentEpicNum: 454, slugOverride: 'issue-42-test' });
    mockAllowDestructive.mockReturnValue(permission);
    await ensureSessionWorktree(session, config);
    expect(mockAllowDestructive).toHaveBeenCalledWith(config, 42);
    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({ issueNum: 42, allowDestructive: permission }));
    const recheck = mockSetupWorktree.mock.calls[0][0].checkDestructivePermission;
    expect(recheck?.()).toBe(permission);
    mockAllowDestructive.mockReturnValue(!permission);
    expect(recheck?.()).toBe(!permission);
  });

  test('generates session name with timestamp format', () => {
    const session = createSession(makeConfig());

    expect(session.name).toMatch(/^session\/\d{8}-\d{6}$/);
    expect(session.branch).toBe(session.name);
    expect(session.results).toEqual([]);
  });

  test('creates results and logs directories', () => {
    createSession(makeConfig());

    expect(mockMkdirSync).toHaveBeenCalledWith(
      expect.stringContaining('.alpha-loop/sessions/session/'),
      { recursive: true },
    );
    expect(mockMkdirSync).toHaveBeenCalledWith(
      expect.stringContaining('/logs'),
      { recursive: true },
    );
  });

  test('writes durable session manifest for non-dry-run targeted sessions', () => {
    createSession(makeConfig(), {
      issueNum: 284,
      issueTitle: 'Persist resumable session state',
      parentEpicNum: 293,
      parentEpicTitle: 'Hosted Alpha Loop',
    });

    const manifestWrite = mockWriteFileSync.mock.calls.find((call) => String(call[0]).endsWith('session.json.tmp'));
    expect(manifestWrite).toBeDefined();
    const manifest = JSON.parse(String(manifestWrite?.[1]));
    expect(manifest).toEqual(expect.objectContaining({
      version: 1,
      issueNumber: 284,
      issueNumbers: [284],
      parentEpicNumber: 293,
      status: 'running',
      stage: 'created',
      branch: 'session/20260101-000000',
    }));
    expect(manifest.feedback).toEqual(expect.objectContaining({
      currentStatus: 'running',
      transitionHistory: [],
      events: [],
    }));
    expect(manifest.harness).toEqual(expect.objectContaining({
      agent: 'claude',
      model: 'opus',
      command: 'claude',
      testCommand: 'pnpm test',
    }));
    expect(mockRenameSync).toHaveBeenCalledWith(
      expect.stringContaining('session.json.tmp'),
      expect.stringContaining('session.json'),
    );
  });

  test('persists epic verification audit metadata in the durable manifest', () => {
    const session = createSession(makeConfig(), { epicNum: 397, epicTitle: 'Pinned verification' });
    const initialWrite = mockWriteFileSync.mock.calls.find((call) => String(call[0]).endsWith('session.json.tmp'));
    const initialManifest = String(initialWrite?.[1]);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(initialManifest);
    const audit: EpicVerificationAudit = {
      epicNumber: 397,
      pinnedRef: 'session/epic-397-pinned-verification',
      pinnedSha: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
      inspectedRef: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
      resolvedAt: '2026-08-14T12:00:00.000Z',
      mergedPRs: [{
        issueNum: 398,
        url: 'https://github.com/owner/repo/pull/501',
        mergeCommitSha: 'a4670c1f3ac86c916a0f4f5d4dc6f7150d15b5c3',
      }],
      verdict: 'pass',
      verifiedAt: '2026-08-14T12:01:00.000Z',
      agent: { resume: false, memoryMode: 'fresh' },
    };

    recordEpicVerificationAudit(session, audit);

    const updatedWrite = mockWriteFileSync.mock.calls.at(-1);
    expect(String(updatedWrite?.[0])).toContain('session.json.tmp');
    expect(JSON.parse(String(updatedWrite?.[1])).epicVerification).toEqual(audit);
  });

  test('writes the standalone verify-only audit artifact atomically', () => {
    const audit = {
      epicNumber: 397,
      pinnedRef: 'master',
      pinnedSha: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
      inspectedRef: '34670c1f3ac86c916a0f4f5d4dc6f7150d15b5c2',
      resolvedAt: '2026-08-14T12:00:00.000Z',
      mergedPRs: [],
      verdict: 'pass',
      verifiedAt: '2026-08-14T12:01:00.000Z',
      agent: { resume: false, memoryMode: 'fresh' },
    } satisfies EpicVerificationAudit;

    const artifactPath = writeEpicVerificationAuditArtifact('/tmp/verify-397', audit);

    expect(artifactPath).toBe('/tmp/verify-397/epic-verification.json');
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      '/tmp/verify-397/epic-verification.json.tmp',
      `${JSON.stringify(audit, null, 2)}\n`,
    );
    expect(mockRenameSync).toHaveBeenCalledWith(
      '/tmp/verify-397/epic-verification.json.tmp',
      '/tmp/verify-397/epic-verification.json',
    );
  });

  test('uses mergeTo as branch name when provided', () => {
    const session = createSession(makeConfig({ mergeTo: 'my-branch' }));
    expect(session.branch).toBe('my-branch');
  });

  test('creates session branch in a dedicated worktree when autoMerge is enabled', async () => {
    const config = makeConfig({
      autoMerge: true,
      setupCommand: 'python -m venv .venv',
    });
    const session = createSession(config);

    await ensureSessionWorktree(session, config);

    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      branch: session.branch,
      worktreePath: expect.stringContaining('.worktrees/session-20260101-000000'),
      skipInstall: false,
      setupCommand: 'python -m venv .venv',
    }));
    expect(mockExec).toHaveBeenCalledWith(
      expect.stringContaining('git commit --allow-empty'),
      { cwd: expect.stringContaining('.worktrees/session-20260101-000000') },
    );
    expect(mockExec.mock.calls.some(([cmd, options]) => String(cmd).includes('git checkout') && options?.cwd === process.cwd())).toBe(false);
  });

  test('runs the session git commands under the repo git lock, but not setupWorktree', async () => {
    const { withFileLockSync } = jest.requireMock('../../src/lib/lease') as { withFileLockSync: jest.Mock };
    let insideLock = false;
    const lockedCommands: string[] = [];
    withFileLockSync.mockImplementation((_path: string, fn: () => unknown) => {
      insideLock = true;
      try {
        return fn();
      } finally {
        insideLock = false;
      }
    });
    mockExec.mockImplementation((cmd: string) => {
      if (insideLock) lockedCommands.push(cmd);
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    let setupRanInsideLock: boolean | null = null;
    mockSetupWorktree.mockImplementation(async (options) => {
      setupRanInsideLock = insideLock;
      return { path: options.worktreePath ?? '/project/.worktrees/session-test', branch: options.branch ?? 'x', resumed: false };
    });
    const config = makeConfig({ autoMerge: true });
    const session = createSession(config);

    await ensureSessionWorktree(session, config);

    expect(withFileLockSync).toHaveBeenCalledWith(
      expect.stringContaining('.alpha-loop/locks/git.lock'),
      expect.any(Function),
    );
    expect(lockedCommands).toEqual(expect.arrayContaining([
      'git fetch origin',
      expect.stringContaining('git ls-remote --heads origin'),
      expect.stringContaining('git commit --allow-empty'),
      expect.stringContaining('git push origin'),
    ]));
    expect(setupRanInsideLock).toBe(false);
  });

  test('commits prepared generated files before pushing and opening the draft PR', async () => {
    const events: string[] = [];
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.startsWith('git ls-remote --heads')) return { stdout: '', stderr: '', exitCode: 0 };
      if (cmd.startsWith('git diff --cached --quiet --')) return { stdout: '', stderr: '', exitCode: 1 };
      if (cmd.startsWith('git commit')) events.push('commit');
      if (cmd.startsWith('git push')) events.push('push');
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockImplementation(() => {
      events.push('pr');
      return 'https://github.com/owner/repo/pull/408';
    });
    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, { epicNum: 408, epicTitle: 'Refresh Context' });

    await ensureSessionWorktree(session, config, {
      prepare: async (worktreePath) => {
        events.push(`prepare:${worktreePath}`);
        return {
          commitMessage: 'chore: refresh project context',
          paths: ['.alpha-loop/context.md', 'AGENTS.md'],
        };
      },
    });

    expect(events).toEqual([
      expect.stringMatching(/^prepare:.*session-epic-408-refresh-context$/),
      'commit',
      'push',
      'pr',
    ]);
    expect(mockExec).toHaveBeenCalledWith(
      "git commit -m 'chore: refresh project context' -- '.alpha-loop/context.md' 'AGENTS.md'",
      { cwd: expect.stringContaining('.worktrees/session-epic-408-refresh-context') },
    );
    expect(mockExec.mock.calls.some(([cmd]) => String(cmd).includes('git commit --allow-empty'))).toBe(false);
  });

  test('does not publish a new session branch when preparation fails', async () => {
    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, { epicNum: 408, epicTitle: 'Refresh Context' });

    await expect(ensureSessionWorktree(session, config, {
      prepare: () => { throw new Error('invalid generated markdown'); },
    })).rejects.toThrow('invalid generated markdown');

    expect(mockExec.mock.calls.some(([cmd]) => String(cmd).startsWith('git push origin'))).toBe(false);
    expect(mockCreatePR).not.toHaveBeenCalled();
  });

  test('pushes prepared context onto an existing resumed session branch without opening another PR', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.startsWith('git ls-remote --heads')) {
        return { stdout: 'abc refs/heads/session/epic-408-refresh-context', stderr: '', exitCode: 0 };
      }
      if (cmd.startsWith('git diff --cached --quiet --')) return { stdout: '', stderr: '', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockSetupWorktree.mockImplementation(async (options) => ({
      path: options.worktreePath ?? '/project/.worktrees/session-test',
      branch: options.branch ?? `agent/issue-${options.issueNum}`,
      resumed: true,
    }));
    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, { epicNum: 408, epicTitle: 'Refresh Context' });

    await ensureSessionWorktree(session, config, {
      prepare: () => ({
        commitMessage: 'chore: refresh project context',
        paths: ['.alpha-loop/context.md'],
      }),
    });

    expect(mockExec).toHaveBeenCalledWith(
      "git commit -m 'chore: refresh project context' -- '.alpha-loop/context.md'",
      { cwd: expect.stringContaining('.worktrees/session-epic-408-refresh-context') },
    );
    expect(mockExec).toHaveBeenCalledWith(
      "git push origin 'session/epic-408-refresh-context'",
      { cwd: expect.stringContaining('.worktrees/session-epic-408-refresh-context') },
    );
    expect(mockCreatePR).not.toHaveBeenCalled();
  });

  test('does not create session branch in dryRun mode', () => {
    createSession(makeConfig({ autoMerge: true, dryRun: true }));

    // Should NOT attempt to create branch
    const checkoutCalls = (mockExec as jest.Mock).mock.calls.filter(
      (call: string[]) => call[0]?.includes('git checkout -b'),
    );
    expect(checkoutCalls).toHaveLength(0);
    expect(mockMkdirSync).not.toHaveBeenCalled();
  });

  test('generates epic-scoped session name when epicNum and epicTitle are provided', () => {
    const session = createSession(makeConfig(), { epicNum: 165, epicTitle: 'Hybrid Routing' });

    expect(session.name).toBe('session/epic-165-hybrid-routing');
    expect(session.branch).toBe('session/epic-165-hybrid-routing');
  });

  test('sets session.epic to the epicNum', () => {
    const session = createSession(makeConfig(), { epicNum: 165, epicTitle: 'Hybrid Routing' });
    expect(session.epic).toBe(165);
  });

  test('generates epic-scoped session name with only epicNum when epicTitle is absent', () => {
    const session = createSession(makeConfig(), { epicNum: 42 });
    expect(session.name).toBe('session/epic-42');
  });

  test('slugOverride names the session and takes precedence over epic naming', () => {
    const session = createSession(makeConfig(), {
      slugOverride: 'issue-512-add-factory-mode',
      issueNum: 512,
      issueTitle: 'Add factory mode',
      parentEpicNum: 165,
      parentEpicTitle: 'Hybrid Routing',
      epicNum: 165,
      epicTitle: 'Hybrid Routing',
    });

    expect(session.name).toBe('session/issue-512-add-factory-mode');
    expect(session.branch).toBe('session/issue-512-add-factory-mode');
    expect(session.resultsDir).toContain('.alpha-loop/sessions/session/issue-512-add-factory-mode');
    // Epic metadata is still recorded.
    expect(session.epic).toBe(165);
    expect(session.parentEpicNum).toBe(165);
    expect(session.currentIssueNum).toBe(512);
  });

  test('slugOverride takes precedence over milestone and timestamp naming', () => {
    const session = createSession(makeConfig(), { slugOverride: 'issue-7-x', milestone: 'v1' });
    expect(session.name).toBe('session/issue-7-x');
  });

  test('blank slugOverride falls back to normal naming', () => {
    const session = createSession(makeConfig(), { slugOverride: '  ', epicNum: 42 });
    expect(session.name).toBe('session/epic-42');
  });

  test('rejects a slugOverride that could escape the sessions directory', () => {
    expect(() => createSession(makeConfig(), { slugOverride: '../../etc' })).toThrow('Invalid session slug override');
    expect(() => createSession(makeConfig(), { slugOverride: 'a/b' })).toThrow('Invalid session slug override');
    expect(() => createSession(makeConfig(), { slugOverride: 'issue..1' })).toThrow('Invalid session slug override');
  });

  test('slugifies epicTitle correctly (lowercase, hyphens)', () => {
    const session = createSession(makeConfig(), { epicNum: 7, epicTitle: 'Multi-Word Title With Spaces!' });
    expect(session.name).toBe('session/epic-7-multi-word-title-with-spaces');
  });

  test('draft PR title uses Epic #<N>: <title> format when autoMerge is enabled', async () => {
    // autoMerge triggers draft PR creation
    mockExec.mockImplementation((cmd: string) => {
      // branch doesn't exist so it gets created
      if (cmd.includes('rev-parse --verify')) return { stdout: '', stderr: '', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, { epicNum: 165, epicTitle: 'Hybrid Routing' });
    await ensureSessionWorktree(session, config);

    expect(mockCreatePR).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Epic #165: Hybrid Routing',
      }),
    );
  });

  test('creates stacked queue session worktree from the previous session branch and annotates draft PR body', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('rev-parse --verify')) return { stdout: '', stderr: '', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/166');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, {
      epicNum: 166,
      epicTitle: 'Second Epic',
      queue: makeQueueContext(),
    });
    await ensureSessionWorktree(session, config);

    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      baseBranch: 'session/epic-205-first',
      branch: 'session/epic-166-second-epic',
      worktreePath: expect.stringContaining('.worktrees/session-epic-166-second-epic'),
    }));
    const body = mockCreatePR.mock.calls[0][0].body;
    expect(body).toContain('## Execution Queue');
    expect(body).toContain('**Position:** 2 of 3');
    expect(body).toContain('**Previous queued epic:** #205 - First Epic ([session PR](https://github.com/owner/repo/pull/205))');
    expect(body).toContain('Merge [the previous session PR](https://github.com/owner/repo/pull/205) first; after it lands on master, rebase `session/epic-166-second-epic` onto `master` before final review/merge.');
  });

  test('creates independent queue session worktree from base branch and explains no ancestry dependency in draft PR body', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('rev-parse --verify')) return { stdout: '', stderr: '', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/166');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config, {
      epicNum: 166,
      epicTitle: 'Second Epic',
      queue: makeQueueContext({
        branchAncestryMode: 'independent',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        dependsOnSessionPrUrl: null,
        rebaseOntoBranch: null,
      }),
    });
    await ensureSessionWorktree(session, config);

    expect(mockSetupWorktree).toHaveBeenCalledWith(expect.objectContaining({
      baseBranch: 'master',
      branch: 'session/epic-166-second-epic',
      worktreePath: expect.stringContaining('.worktrees/session-epic-166-second-epic'),
    }));
    const body = mockCreatePR.mock.calls[0][0].body;
    expect(body).toContain('**Branch ancestry:** independent');
    expect(body).toContain('**Depends on:** None - no branch ancestry dependency was created.');
    expect(body).toContain('No branch ancestry dependency was created; this branch starts from `master`.');
  });

  test('keeps two interleaved epic sessions isolated without changing the main checkout HEAD', async () => {
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.startsWith('git ls-remote --heads')) return { stdout: '', stderr: '', exitCode: 0 };
      if (cmd === 'git diff --cached --quiet') return { stdout: '', stderr: '', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/371');
    const config = makeConfig({ autoMerge: true });
    const first = createSession(config, { epicNum: 371, epicTitle: 'Worktree Only' });
    const second = createSession(config, { epicNum: 372, epicTitle: 'Parallel Epics' });

    await Promise.all([
      ensureSessionWorktree(first, config),
      ensureSessionWorktree(second, config),
    ]);

    expect(first.worktreePath).toContain('.worktrees/session-epic-371-worktree-only');
    expect(second.worktreePath).toContain('.worktrees/session-epic-372-parallel-epics');
    expect(first.worktreePath).not.toBe(second.worktreePath);

    first.results.push({ issueNum: 471, title: 'First child', status: 'success', testsPassing: true, verifyPassing: true, verifySkipped: false, duration: 10, filesChanged: 1 });
    second.results.push({ issueNum: 472, title: 'Second child', status: 'success', testsPassing: true, verifyPassing: true, verifySkipped: false, duration: 10, filesChanged: 1 });
    await Promise.all([finalizeSession(first, config), finalizeSession(second, config)]);

    const sessionPaths = new Set([first.worktreePath, second.worktreePath]);
    const headMutations = mockExec.mock.calls.filter(([cmd]) => /git (checkout|commit|pull|rebase|reset)/.test(String(cmd)));
    expect(headMutations.length).toBeGreaterThan(0);
    expect(headMutations.every(([, options]) => sessionPaths.has(options?.cwd))).toBe(true);
    expect(headMutations.some(([, options]) => options?.cwd === process.cwd())).toBe(false);
  });
});

describe('createVerifySession', () => {
  test('creates a flat verify session with a durable running manifest and trace references', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-15T12:34:56.000Z'));

    try {
      const session = createVerifySession(makeConfig(), 396);

      expect(session.name).toBe('verify-396-1786797296000');
      expect(session.resultsDir).toContain('.alpha-loop/sessions/verify-396-1786797296000');
      expect(session.logsDir).toBe(`${session.resultsDir}/logs`);
      expect(session.worktreePath).toBeUndefined();

      const manifestWrite = mockWriteFileSync.mock.calls.find((call) => String(call[0]).endsWith('session.json.tmp'));
      expect(manifestWrite).toBeDefined();
      const manifest = JSON.parse(String(manifestWrite?.[1]));
      expect(manifest).toEqual(expect.objectContaining({
        name: session.name,
        parentEpicNumber: 396,
        status: 'running',
        stage: 'verify',
        worktree: null,
        verification: {
          epicNumber: 396,
          status: 'running',
          verdict: null,
          closedEpic: false,
        },
      }));
      expect(manifest.logs.traceDir).toBe('.alpha-loop/traces/verify-396-1786797296000');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('saveResult', () => {
  test('writes result JSON to correct path', () => {
    const session = createSession(makeConfig());
    const result: PipelineResult = {
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 120,
      filesChanged: 5,
    };

    saveResult(session, result);

    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining('result-42.json'),
      expect.stringContaining('"issueNum": 42'),
    );
  });

  test('clears a stale crash marker after writing a result', () => {
    const session = createSession(makeConfig());
    const result: PipelineResult = {
      issueNum: 42,
      title: 'Recovered issue',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 120,
      filesChanged: 5,
    };
    mockExistsSync.mockImplementation((filePath: any) => String(filePath).endsWith('crash-42.json'));

    saveResult(session, result);

    expect(mockUnlinkSync).toHaveBeenCalledWith(expect.stringContaining('crash-42.json'));
  });
});

describe('crash markers', () => {
  test('writes crash marker JSON to the session directory', () => {
    const session = createSession(makeConfig());

    writeCrashMarker(session, {
      issueNum: 216,
      step: 'review',
      branch: 'agent/issue-216',
      hasCommits: true,
      error: 'review crashed',
      timestamp: '2026-05-25T23:59:00.000Z',
      recoverable: true,
    });

    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining('crash-216.json'),
      expect.stringContaining('"step": "review"'),
    );
  });

  test('loads valid markers and ignores invalid marker files', () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(['crash-216.json', 'crash-bad.json', 'result-216.json'] as any);
    mockReadFileSync.mockImplementation((filePath: any) => {
      if (String(filePath).endsWith('crash-216.json')) {
        return JSON.stringify({
          issueNum: 216,
          step: 'review',
          branch: 'agent/issue-216',
          hasCommits: true,
          error: 'review crashed',
          timestamp: '2026-05-25T23:59:00.000Z',
          recoverable: true,
        });
      }
      return '{';
    });

    expect(loadCrashMarkers('/tmp/session')).toEqual([{
      issueNum: 216,
      step: 'review',
      branch: 'agent/issue-216',
      hasCommits: true,
      error: 'review crashed',
      timestamp: '2026-05-25T23:59:00.000Z',
      recoverable: true,
    }]);
  });

  test('clears a crash marker by issue number', () => {
    mockExistsSync.mockReturnValue(true);

    clearCrashMarker('/tmp/session', 216);

    expect(mockUnlinkSync).toHaveBeenCalledWith('/tmp/session/crash-216.json');
  });
});

describe('getPreviousResult', () => {
  test('returns null when no results exist', () => {
    const session = createSession(makeConfig());
    expect(getPreviousResult(session)).toBeNull();
  });

  test('returns formatted string for last result', () => {
    const session = createSession(makeConfig());
    session.results.push({
      issueNum: 42,
      title: 'Test issue',
      status: 'success',
      prUrl: 'https://github.com/owner/repo/pull/1',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 120,
      filesChanged: 5,
    });

    const prev = getPreviousResult(session);
    expect(prev).toContain('#42');
    expect(prev).toContain('Test issue');
    expect(prev).toContain('PASSING');
    expect(prev).toContain('Build on what was already done');
  });
});

describe('finalizeSession', () => {
  test('returns null when autoMerge is false', async () => {
    const session = createSession(makeConfig());
    session.results.push({ issueNum: 1, title: 'T', status: 'success', testsPassing: true, verifyPassing: true, verifySkipped: false, duration: 10, filesChanged: 1 });

    const result = await finalizeSession(session, makeConfig({ autoMerge: false }));
    expect(result).toBeNull();
  });

  test('returns null when no issues were processed', async () => {
    const session = createSession(makeConfig());

    const result = await finalizeSession(session, makeConfig({ autoMerge: true }));
    expect(result).toBeNull();
  });

  test('logs dry run message in dry run mode', async () => {
    const session = createSession(makeConfig());
    session.results.push({ issueNum: 1, title: 'T', status: 'success', testsPassing: true, verifyPassing: true, verifySkipped: false, duration: 10, filesChanged: 1 });

    const result = await finalizeSession(session, makeConfig({ autoMerge: true, dryRun: true }));
    expect(result).toBeNull();
  });

  test('creates session PR with correct body', async () => {
    mockExistsSync.mockReturnValue(true);
    // git diff --cached --quiet returns non-zero (changes exist)
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('diff --cached --quiet')) {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config);
    session.results.push({
      issueNum: 1,
      title: 'First issue',
      status: 'success',
      prUrl: 'https://github.com/owner/repo/pull/1',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 3,
    });

    const result = await finalizeSession(session, config);

    expect(result).toBe('https://github.com/owner/repo/pull/99');
    expect(mockRepairSessionLearningArtifacts).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: session.name,
      sessionLogsDir: session.logsDir,
      issues: [expect.objectContaining({ issueNum: 1, title: 'First issue', status: 'success', duration: 60 })],
    }));
    expect(mockRepairSessionSummaryArtifact).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: session.name,
    }));
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      repo: 'owner/repo',
      base: 'master',
      title: expect.stringContaining('Session:'),
      body: expect.stringContaining('#1: First issue'),
    }));
    expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.not.stringContaining('## Execution Queue'),
    }));
  });

  test('lists auto-committed issues in final session PR body and manifest', async () => {
    mockExistsSync.mockReturnValue(true);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('diff --cached --quiet')) {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config);
    session.results.push({
      issueNum: 229,
      title: 'Surface auto commit fallback',
      status: 'success',
      prUrl: 'https://github.com/owner/repo/pull/229',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 60,
      filesChanged: 2,
      autoCommittedByPipeline: true,
      autoCommittedPaths: ['src/lib/pipeline.ts', 'tests/lib/pipeline.test.ts'],
    });

    await finalizeSession(session, config);

    const body = mockCreatePR.mock.calls.at(-1)![0].body;
    expect(body).toContain('### Auto-Committed By Pipeline');
    expect(body).toContain('#229: Surface auto commit fallback ([PR](https://github.com/owner/repo/pull/229))');
    expect(body).toContain('`src/lib/pipeline.ts`, `tests/lib/pipeline.test.ts`');

    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining('session-session-20260101-000000.json'),
      expect.stringContaining('"autoCommittedByPipeline": true'),
    );
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining('session-session-20260101-000000.json'),
      expect.stringContaining('"autoCommittedPaths"'),
    );
  });

  test('adds merge order and queue risk notes to final stacked queue session PR body', async () => {
    mockExistsSync.mockReturnValue(true);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('diff --cached --quiet')) {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/166');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(makeConfig(), {
      epicNum: 166,
      epicTitle: 'Second Epic',
      queue: makeQueueContext(),
    });
    session.results.push({
      issueNum: 266,
      title: 'Second child',
      status: 'success',
      prUrl: 'https://github.com/owner/repo/pull/266',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 120,
      filesChanged: 4,
    });

    await finalizeSession(session, config);

    const body = mockCreatePR.mock.calls[0][0].body;
    expect(body).toContain('## Execution Queue');
    expect(body).toContain('**Queue:** queue-20260521T101112Z');
    expect(body).toContain('**Parent epic:** #166 - Second Epic');
    expect(body).toContain('**Next queued epic:** #214 - Third Epic');
    expect(body).toContain('Merge [the previous session PR](https://github.com/owner/repo/pull/205) first; after it lands on master, rebase `session/epic-166-second-epic` onto `master` before final review/merge.');
    expect(body).toContain('Dependency: Epic #166 declares a dependency on queued epic #205.');
    expect(body).toContain('File overlap: Epics #166 and #214 both mention src/lib/session.ts.');
    expect(body).toContain('Closes #266');
  });

  test('adds independent branch guidance to final queue session PR body', async () => {
    mockExistsSync.mockReturnValue(true);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('diff --cached --quiet')) {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/166');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(makeConfig(), {
      epicNum: 166,
      epicTitle: 'Second Epic',
      queue: makeQueueContext({
        branchAncestryMode: 'independent',
        branchedFromBranch: 'master',
        dependsOnSessionBranch: null,
        dependsOnSessionPrUrl: null,
        rebaseOntoBranch: null,
      }),
    });
    session.results.push({
      issueNum: 266,
      title: 'Second child',
      status: 'success',
      testsPassing: true,
      verifyPassing: true,
      verifySkipped: false,
      duration: 120,
      filesChanged: 4,
    });

    await finalizeSession(session, config);

    const body = mockCreatePR.mock.calls[0][0].body;
    expect(body).toContain('**Branch ancestry:** independent');
    expect(body).toContain('Review this PR in queue order, but it can merge independently once ready.');
    expect(body).toContain('No branch ancestry dependency was created; this branch starts from `master`.');
  });

  test('puts failed issues in collapsed details section', async () => {
    mockExistsSync.mockReturnValue(true);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('diff --cached --quiet')) {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      if (cmd.includes('ls-remote')) {
        return { stdout: 'abc123\trefs/heads/session/20260101-000000', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config);
    session.results.push(
      { issueNum: 1, title: 'Success issue', status: 'success', prUrl: 'https://github.com/owner/repo/pull/1', testsPassing: true, verifyPassing: true, verifySkipped: false, duration: 60, filesChanged: 3 },
      { issueNum: 2, title: 'Failed issue', status: 'failure', failureReason: 'permanent', testsPassing: false, verifyPassing: false, verifySkipped: false, duration: 30, filesChanged: 0 },
    );

    await finalizeSession(session, config);

    const body = mockCreatePR.mock.calls[0][0].body;
    expect(body).toContain('Closes #1');
    expect(body).not.toContain('Closes #2');
    expect(body).toContain('<details>');
    expect(body).toContain('Failed Issues (1)');
    expect(body).toContain('#2: Failed issue');
  });

  test('omits transient failures from PR body and notes re-queue', async () => {
    mockExistsSync.mockReturnValue(true);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('diff --cached --quiet')) {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      if (cmd.includes('ls-remote')) {
        return { stdout: 'abc123\trefs/heads/session/20260101-000000', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config);
    session.results.push(
      { issueNum: 1, title: 'Success issue', status: 'success', prUrl: 'https://github.com/owner/repo/pull/1', testsPassing: true, verifyPassing: true, verifySkipped: false, duration: 60, filesChanged: 3 },
      { issueNum: 2, title: 'Rate limited issue', status: 'failure', failureReason: 'transient', testsPassing: false, verifyPassing: false, verifySkipped: false, duration: 5, filesChanged: 0 },
    );

    await finalizeSession(session, config);

    const body = mockCreatePR.mock.calls[0][0].body;
    expect(body).toContain('Closes #1');
    expect(body).not.toContain('#2: Rate limited');
    expect(body).toContain('re-queued due to agent rate limits');
    // Title should only count completed issues (not transient)
    const title = mockCreatePR.mock.calls[0][0].title;
    expect(title).toContain('1/1 succeeded');
  });

  test('shows recovered issues separately from natural successes in final session PR body', async () => {
    mockExistsSync.mockReturnValue(true);
    mockExec.mockImplementation((cmd: string) => {
      if (cmd.includes('diff --cached --quiet')) {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');

    const config = makeConfig({ autoMerge: true });
    const session = createSession(config);
    session.results.push(
      { issueNum: 1, title: 'Success issue', status: 'success', prUrl: 'https://github.com/owner/repo/pull/1', testsPassing: true, verifyPassing: true, verifySkipped: false, duration: 60, filesChanged: 3 },
      { issueNum: 2, title: 'Recovered issue', status: 'failure', recoveryMode: 'resume', failureReason: 'transient', prUrl: 'https://github.com/owner/repo/pull/2', testsPassing: false, verifyPassing: false, verifySkipped: true, duration: 0, filesChanged: 2 },
    );

    await finalizeSession(session, config);

    const finalPrCall = mockCreatePR.mock.calls.at(-1)![0];
    const title = finalPrCall.title;
    const body = finalPrCall.body;
    expect(title).toContain('1/1 succeeded, 1 recovered');
    expect(body).toContain('1 succeeded, 0 failed, 0 waiting, 1 recovered');
    expect(body).toContain('### Recovered Issues');
    expect(body).toContain('#2: Recovered issue — RECOVERED BY RESUME');
    expect(body).toContain('Closes #1');
    expect(body).not.toContain('Closes #2');
  });

  describe('diverged session branch reconciliation', () => {
    function makeFinalizableSession(config: Config) {
      const session = createSession(config);
      session.worktreePath = '/project/.worktrees/session-20260101-000000';
      session.results.push({
        issueNum: 1,
        title: 'First issue',
        status: 'success',
        prUrl: 'https://github.com/owner/repo/pull/1',
        testsPassing: true,
        verifyPassing: true,
        verifySkipped: false,
        duration: 60,
        filesChanged: 3,
      });
      // Only inspect exec calls made by finalizeSession itself
      mockExec.mockClear();
      return session;
    }

    /**
     * Simulate a session branch that diverged from origin: the pull conflicts,
     * and (unless rebaseSucceeds) the rebase conflicts too, stranding the
     * checkout on a detached HEAD until the finalizer aborts it.
     */
    function mockDivergedRemote(opts: { rebaseSucceeds?: boolean; detachedAfterAbort?: boolean } = {}) {
      mockExec.mockImplementation((cmd: string) => {
        if (cmd.startsWith('git pull origin')) {
          return { stdout: '', stderr: 'CONFLICT (content): e2e/request-stage-board.spec.ts', exitCode: 1 };
        }
        if (cmd.startsWith('git rebase "origin/')) {
          return opts.rebaseSucceeds
            ? { stdout: '', stderr: '', exitCode: 0 }
            : { stdout: '', stderr: 'CONFLICT (content): e2e/request-stage-board.spec.ts', exitCode: 1 };
        }
        if (cmd.startsWith('git symbolic-ref')) {
          // Detached HEAD after the aborted rebase unless told otherwise
          return opts.detachedAfterAbort === false
            ? { stdout: 'refs/heads/session/20260101-000000', stderr: '', exitCode: 0 }
            : { stdout: '', stderr: '', exitCode: 1 };
        }
        if (cmd.includes('diff --cached --quiet')) {
          return { stdout: '', stderr: '', exitCode: 1 }; // learnings staged
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      });
    }

    test('aborts a conflicted rebase and restores the session branch checkout', async () => {
      mockExistsSync.mockReturnValue(true);
      mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');
      const config = makeConfig({ autoMerge: true });
      const session = makeFinalizableSession(config);
      mockDivergedRemote();

      await finalizeSession(session, config);

      const calls = mockExec.mock.calls.map((call) => String(call[0]));
      const mergeAbortIdx = calls.indexOf('git merge --abort');
      const rebaseIdx = calls.findIndex((cmd) => cmd.startsWith('git rebase "origin/'));
      const rebaseAbortIdx = calls.indexOf('git rebase --abort');

      // Conflicted pull's merge is aborted before the rebase attempt
      expect(mergeAbortIdx).toBeGreaterThan(-1);
      expect(mergeAbortIdx).toBeLessThan(rebaseIdx);
      // Conflicted rebase is always aborted — never left in progress
      expect(rebaseAbortIdx).toBeGreaterThan(rebaseIdx);
      // Detached HEAD is restored inside the session worktree.
      const checkoutCalls = calls.filter((cmd) => cmd === `git checkout "${session.branch}"`);
      expect(checkoutCalls).toHaveLength(1);
      expect(calls.lastIndexOf(`git checkout "${session.branch}"`)).toBeGreaterThan(rebaseAbortIdx);
    });

    test('leaves the checkout alone when the rebase abort reattaches HEAD', async () => {
      mockExistsSync.mockReturnValue(true);
      mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');
      const config = makeConfig({ autoMerge: true });
      const session = makeFinalizableSession(config);
      mockDivergedRemote({ detachedAfterAbort: false });

      await finalizeSession(session, config);

      const calls = mockExec.mock.calls.map((call) => String(call[0]));
      const checkoutCalls = calls.filter((cmd) => cmd === `git checkout "${session.branch}"`);
      expect(checkoutCalls).toHaveLength(0);
    });

    test('commits learnings locally but never pushes when the branch stays diverged', async () => {
      mockExistsSync.mockReturnValue(true);
      mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');
      const config = makeConfig({ autoMerge: true });
      const session = makeFinalizableSession(config);
      mockDivergedRemote();

      const result = await finalizeSession(session, config);

      expect(result).toBe('https://github.com/owner/repo/pull/99');
      const calls = mockExec.mock.calls.map((call) => String(call[0]));
      expect(calls.some((cmd) => cmd.startsWith('git commit'))).toBe(true);
      expect(calls.some((cmd) => cmd.startsWith('git push'))).toBe(false);
      expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({ skipPush: true }));
    });

    test('pushes learnings when the pull fails but the rebase reconciles', async () => {
      mockExistsSync.mockReturnValue(true);
      mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');
      const config = makeConfig({ autoMerge: true });
      const session = makeFinalizableSession(config);
      mockDivergedRemote({ rebaseSucceeds: true });

      await finalizeSession(session, config);

      const calls = mockExec.mock.calls.map((call) => String(call[0]));
      expect(calls).not.toContain('git rebase --abort');
      expect(calls).toContain(`git push origin "${session.branch}"`);
      expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({ skipPush: false }));
    });

    test('skips pull entirely when no remote session branch exists', async () => {
      mockExistsSync.mockReturnValue(true);
      mockCreatePR.mockReturnValue('https://github.com/owner/repo/pull/99');
      const config = makeConfig({ autoMerge: true });
      const session = makeFinalizableSession(config);
      mockExec.mockImplementation((cmd: string) => {
        if (cmd.startsWith('git rev-parse --verify --quiet "origin/')) {
          return { stdout: '', stderr: '', exitCode: 1 }; // remote branch missing
        }
        if (cmd.includes('diff --cached --quiet')) {
          return { stdout: '', stderr: '', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      });

      await finalizeSession(session, config);

      const calls = mockExec.mock.calls.map((call) => String(call[0]));
      expect(calls.some((cmd) => cmd.startsWith('git pull'))).toBe(false);
      expect(calls).toContain(`git push origin "${session.branch}"`);
      expect(mockCreatePR).toHaveBeenCalledWith(expect.objectContaining({ skipPush: false }));
    });
  });
});
