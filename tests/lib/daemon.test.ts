import fs, { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  acquireDaemonLock,
  createDaemonScheduler,
  daemonLockPath,
  DaemonLockError,
  enabledDaemonTickKinds,
  refreshDaemonLock,
  releaseDaemonLock,
  pruneTerminalSessions,
  runDaemonLoop,
  runDaemonTick,
  type DaemonActions,
} from '../../src/lib/daemon.js';
import { DEFAULT_DAEMON_CONFIG, DEFAULT_FACTORY_CONFIG, resolveFactoryPaths, type Config, type DaemonConfig } from '../../src/lib/config.js';
import { acquireLease, type LeasePayload } from '../../src/lib/lease.js';
import { log } from '../../src/lib/logger.js';
import { sessionManifestPath, type DurableSessionManifest } from '../../src/lib/session.js';

function makeDaemon(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  return {
    ...DEFAULT_DAEMON_CONFIG,
    ...overrides,
    lock: {
      ...DEFAULT_DAEMON_CONFIG.lock,
      ...(overrides.lock ?? {}),
    },
  };
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    repo: 'owner/repo',
    repoOwner: 'owner',
    project: 0,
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
    maxIssues: 0,
    maxSessionDuration: 0,
    milestone: '',
    autoMerge: true,
    mergeGate: { requireChecks: true, timeoutSeconds: 900, onTimeout: 'block' },
    mergeTo: '',
    autoCleanup: true,
    runFull: false,
    verbose: false,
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
    evalIncludeAgentPrompts: true,
    evalIncludeSkills: true,
    sessionRetention: { pausedWorktreeDays: 0, completedWorktreeDays: 30 },
    events: { includePromptText: false, redact: [], destinations: {} },
    automationPolicy: {
      requireLabels: [],
      blockLabels: ['do-not-automate', 'needs-human-input'],
      allowedPaths: [],
      protectedPaths: [],
      allowedCommands: [],
      requireHumanFor: [],
      maxActiveSessions: 1,
      maxPausedSessions: 10,
      maxIssuesPerSession: 0,
      maxSessionMinutes: 0,
      maxSessionCostUsd: 0,
      maxIssueCostUsd: 0,
    },
    preferEpics: false,
    daemon: makeDaemon(),
    ...overrides,
  };
}

function makeManifest(overrides: Partial<DurableSessionManifest> = {}): DurableSessionManifest {
  const now = '2026-05-30T12:00:00.000Z';
  return {
    version: 1,
    sessionId: 'session-waiting',
    name: 'session/waiting',
    issueNumber: 1,
    issueNumbers: [1],
    parentEpicNumber: null,
    branch: 'session/waiting',
    baseBranch: 'master',
    prUrl: null,
    sessionPrUrl: null,
    status: 'human_input_requested',
    stage: 'human_input_requested',
    labels: ['ready'],
    feedback: {
      currentStatus: 'human_input_requested',
      question: 'Which CTA?',
      resumeInstructions: 'Reply with the selected CTA.',
      qaChecklist: [],
      prUrl: null,
      previewUrl: null,
      classification: null,
      followUpIssueNumber: null,
      followUpIssueUrl: null,
      transitionHistory: [],
      events: [],
      updatedAt: now,
    },
    harness: {
      agent: 'claude',
      model: 'opus',
      reviewModel: 'opus',
      command: 'claude',
      testCommand: 'pnpm test',
    },
    command: 'claude',
    worktree: null,
    lastKnownBranch: 'session/waiting',
    currentIssue: { issueNum: 1, title: 'Waiting issue' },
    issues: [{ issueNum: 1, title: 'Waiting issue', status: 'human_input_requested', stage: 'human_input_requested' }],
    prompts: [],
    promptPath: null,
    promptHash: null,
    transcripts: [],
    transcriptPath: null,
    logs: {
      sessionDir: '.alpha-loop/sessions/session/waiting',
      logsDir: '.alpha-loop/sessions/session/waiting/logs',
      traceDir: '.alpha-loop/traces/session-waiting',
      files: [],
    },
    screenshots: [],
    previewUrl: null,
    timestamps: {
      createdAt: now,
      startedAt: now,
      updatedAt: now,
    },
    lastEventId: null,
    policyDecisions: [],
    errors: [],
    ...overrides,
  };
}

function writeManifest(root: string, manifest: DurableSessionManifest): string {
  const dir = join(root, '.alpha-loop', 'sessions', manifest.name);
  const path = sessionManifestPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
  return path;
}

function makeActions(overrides: Partial<DaemonActions> = {}): DaemonActions {
  return {
    triage: jest.fn().mockResolvedValue(undefined),
    pollFeedback: jest.fn().mockResolvedValue({ status: 'processed', processed: 0 }),
    pollIssues: jest.fn().mockReturnValue([]),
    runIssue: jest.fn().mockResolvedValue({ status: 'success', issueNumber: 1 }),
    resumeIssue: jest.fn().mockResolvedValue(false),
    emitEvent: jest.fn().mockResolvedValue({ event: {}, deliveries: [] }),
    ...overrides,
  };
}

let originalCwd: string;
let tempDir: string;

beforeEach(() => {
  originalCwd = process.cwd();
  tempDir = mkdtempSync(join(tmpdir(), 'alpha-loop-daemon-'));
  process.chdir(tempDir);
});

afterEach(() => {
  jest.useRealTimers();
  process.chdir(originalCwd);
  rmSync(tempDir, { recursive: true, force: true });
});

describe('daemon mode selection', () => {
  it('enables the expected ticks for each daemon mode', () => {
    expect(enabledDaemonTickKinds('triage-only')).toEqual(['triage', 'health']);
    expect(enabledDaemonTickKinds('feedback-only')).toEqual(['feedback', 'resume', 'health']);
    expect(enabledDaemonTickKinds('run-only')).toEqual(['run', 'health']);
    expect(enabledDaemonTickKinds('full')).toEqual(['triage', 'feedback', 'resume', 'run', 'health']);
  });
});

describe('daemon — factory exclusion', () => {
  const now = new Date('2026-11-05T10:00:00Z');

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(log, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  function seedFactory(config: Config, patch: Partial<LeasePayload> = {}, raw?: string) {
    const lease = acquireLease(resolveFactoryPaths(config).stateDir, 'factory', {
      owner: 'factory-supervisor', now, aliveOverridesTtl: true,
    })!;
    const original = raw ?? JSON.stringify({ ...lease.payload, pid: 4242, ...patch });
    writeFileSync(lease.path, original);
    return { path: lease.path, original };
  }

  it.each(['default', 'relative', 'absolute'])('refuses a live factory at a %s path before work and releases only its own lock', async (pathKind) => {
    const daemon = makeDaemon();
    const config = makeConfig({
      daemon,
      ...(pathKind === 'default' ? {} : {
        factory: { ...DEFAULT_FACTORY_CONFIG, stateDir: pathKind === 'relative' ? 'custom/factory' : join(tempDir, 'custom/factory') },
      }),
    });
    const lease = seedFactory(config);
    const actions = makeActions();
    const isPidAlive = jest.fn(() => {
      expect(existsSync(daemonLockPath(daemon))).toBe(true);
      return true;
    });

    await expect(runDaemonLoop(config, daemon, actions, {
      onceTick: true, now: () => now, isPidAlive, installSignalHandlers: false,
    })).rejects.toMatchObject({
      name: 'DaemonLockError', path: lease.path,
      message: `Cannot start alpha-loop daemon: alpha-loop factory is already running (pid 4242). Lock: ${lease.path}`,
    });

    expect(isPidAlive).toHaveBeenCalledWith(4242);
    expect(actions.triage).not.toHaveBeenCalled();
    expect(actions.pollIssues).not.toHaveBeenCalled();
    expect(actions.emitEvent).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    expect(existsSync(daemonLockPath(daemon))).toBe(false);
    expect(readFileSync(lease.path, 'utf-8')).toBe(lease.original);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each(['config', 'option'])('checks the factory even when daemon locking is disabled by %s', async (disabledBy) => {
    const daemon = makeDaemon({ lock: { ...DEFAULT_DAEMON_CONFIG.lock, enabled: disabledBy !== 'config' } });
    const config = makeConfig({ daemon });
    const lease = seedFactory(config);
    const actions = makeActions();

    await expect(runDaemonLoop(config, daemon, actions, {
      onceTick: true, now: () => now, isPidAlive: () => true, installSignalHandlers: false,
      ...(disabledBy === 'option' ? { acquireLock: false } : {}),
    })).rejects.toBeInstanceOf(DaemonLockError);

    expect(actions.emitEvent).not.toHaveBeenCalled();
    expect(existsSync(daemonLockPath(daemon))).toBe(false);
    expect(readFileSync(lease.path, 'utf-8')).toBe(lease.original);
  });

  it('respects a live supervisor beyond its TTL', async () => {
    const daemon = makeDaemon();
    const config = makeConfig({ daemon });
    const lease = seedFactory(config, { ttlSeconds: 60, refreshedAt: new Date(now.getTime() - 120_000).toISOString() });

    await expect(runDaemonLoop(config, daemon, makeActions(), {
      onceTick: true, now: () => now, isPidAlive: () => true, installSignalHandlers: false,
    })).rejects.toMatchObject({ path: lease.path });

    expect(readFileSync(lease.path, 'utf-8')).toBe(lease.original);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('does not probe a remote supervisor PID and respects its unexpired TTL', async () => {
    const daemon = makeDaemon();
    const config = makeConfig({ daemon });
    const lease = seedFactory(config, { hostname: 'remote-factory-host', ttlSeconds: 60 });
    const isPidAlive = jest.fn(() => false);

    await expect(runDaemonLoop(config, daemon, makeActions(), {
      onceTick: true, now: () => now, isPidAlive, installSignalHandlers: false,
    })).rejects.toMatchObject({ path: lease.path });

    expect(isPidAlive).not.toHaveBeenCalled();
    expect(readFileSync(lease.path, 'utf-8')).toBe(lease.original);
  });

  it.each([
    { name: 'dead owner', patch: {}, alive: false },
    { name: 'expired TTL', patch: { aliveOverridesTtl: false, ttlSeconds: 60, refreshedAt: '2026-11-05T09:00:00Z' }, alive: true },
    { name: 'expired remote supervisor', patch: { hostname: 'remote-factory-host', ttlSeconds: 60, refreshedAt: '2026-11-05T09:00:00Z' }, alive: true },
    { name: 'invalid JSON', patch: {}, alive: true, raw: '{broken' },
    { name: 'incomplete payload', patch: {}, alive: true, raw: '{}' },
  ])('reports a $name once across ticks and leaves it untouched', async ({ patch, alive, raw }) => {
    const daemon = makeDaemon({ mode: 'triage-only', triageIntervalSeconds: 1, healthIntervalSeconds: 1, idleSleepSeconds: 1 });
    const config = makeConfig({ daemon });
    const lease = seedFactory(config, patch, raw);
    const actions = makeActions();
    let clock = now.getTime();

    const result = await runDaemonLoop(config, daemon, actions, {
      maxTicks: 4, now: () => new Date(clock), isPidAlive: () => alive, installSignalHandlers: false,
      sleep: async (ms) => { clock += ms; },
    });

    expect(result.ticksRun).toBe(4);
    expect(actions.triage).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(`Ignoring stale factory lock: ${lease.path}`);
    expect(readFileSync(lease.path, 'utf-8')).toBe(lease.original);
    expect(existsSync(daemonLockPath(daemon))).toBe(false);
  });

  it('starts silently when no factory lease exists', async () => {
    const daemon = makeDaemon();
    const config = makeConfig({ daemon });
    const actions = makeActions();
    const isPidAlive = jest.fn(() => false);

    await runDaemonLoop(config, daemon, actions, {
      onceTick: true, now: () => now, isPidAlive, installSignalHandlers: false,
    });

    expect(actions.triage).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(isPidAlive).not.toHaveBeenCalled();
    expect(existsSync(resolveFactoryPaths(config).stateDir)).toBe(false);
  });

  it.each(['EACCES', 'EIO'])('refuses to work when reading the factory lease fails with %s', async (code) => {
    const daemon = makeDaemon();
    const config = makeConfig({ daemon });
    const lease = seedFactory(config);
    const actions = makeActions();
    const error = Object.assign(new Error(`${code}: cannot read ${lease.path}`), { code, path: lease.path });
    const read = fs.readFileSync;
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
      if (path === lease.path) throw error;
      return read(path, options);
    });

    await expect(runDaemonLoop(config, daemon, actions, {
      onceTick: true, now: () => now, isPidAlive: () => true, installSignalHandlers: false,
    })).rejects.toBe(error);

    expect(actions.triage).not.toHaveBeenCalled();
    expect(actions.pollIssues).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    expect(existsSync(daemonLockPath(daemon))).toBe(false);
    readSpy.mockRestore();
    expect(readFileSync(lease.path, 'utf-8')).toBe(lease.original);
  });
});

describe('daemon locking', () => {
  it('prevents a second live daemon from acquiring the same repo lock', () => {
    const daemon = makeDaemon({ lock: { ...DEFAULT_DAEMON_CONFIG.lock, path: join(tempDir, '.alpha-loop', 'daemon.lock') } });
    const config = makeConfig({ daemon });
    const lock = acquireDaemonLock(config, daemon, {
      now: new Date('2026-05-30T12:00:00.000Z'),
      isPidAlive: () => true,
    });

    expect(() => acquireDaemonLock(config, daemon, {
      now: new Date('2026-05-30T12:00:01.000Z'),
      isPidAlive: () => true,
    })).toThrow(/already running/);

    expect(releaseDaemonLock(lock)).toBe(true);
    expect(existsSync(daemonLockPath(daemon))).toBe(false);
  });

  it('replaces stale repo locks before starting', () => {
    const daemon = makeDaemon({ lock: { ...DEFAULT_DAEMON_CONFIG.lock, path: join(tempDir, '.alpha-loop', 'daemon.lock') } });
    const lockPath = daemonLockPath(daemon);
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({
      version: 1,
      repo: 'owner/repo',
      cwd: tempDir,
      pid: 999999,
      hostname: 'host',
      startedAt: '2026-05-29T12:00:00.000Z',
      updatedAt: '2026-05-29T12:00:00.000Z',
      token: 'stale',
    }, null, 2) + '\n');

    const lock = acquireDaemonLock(makeConfig({ daemon }), daemon, {
      now: new Date('2026-05-30T12:00:00.000Z'),
      isPidAlive: () => false,
    });

    expect(lock.token).not.toBe('stale');
    expect(JSON.parse(readFileSync(lockPath, 'utf-8')).token).toBe(lock.token);
  });

  it('does not delete a fresh lock another daemon created while this one judged the old lock stale', () => {
    const daemon = makeDaemon({ lock: { ...DEFAULT_DAEMON_CONFIG.lock, path: join(tempDir, '.alpha-loop', 'daemon.lock') } });
    const lockPath = daemonLockPath(daemon);
    const lockBody = (token: string, pid: number) => JSON.stringify({
      version: 1,
      repo: 'owner/repo',
      cwd: tempDir,
      pid,
      hostname: 'host',
      startedAt: '2026-05-30T12:00:00.000Z',
      updatedAt: '2026-05-30T12:00:00.000Z',
      token,
    }, null, 2) + '\n';
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, lockBody('stale', 999999));

    // While we decide the stale lock is dead, a rival daemon reclaims it and
    // writes its own fresh lock (the TOCTOU window the old unlink fell into).
    let rivalWrote = false;
    expect(() => acquireDaemonLock(makeConfig({ daemon }), daemon, {
      now: new Date('2026-05-30T12:00:00.000Z'),
      isPidAlive: (pid) => {
        if (pid === 999999 && !rivalWrote) {
          rivalWrote = true;
          writeFileSync(lockPath, lockBody('rival', 4242));
        }
        return pid !== 999999;
      },
    })).toThrow(/Could not reclaim the stale daemon lock/);

    expect(JSON.parse(readFileSync(lockPath, 'utf-8')).token).toBe('rival');
  });

  it('throws DaemonLockError when a stale lock cannot be reclaimed', () => {
    const daemon = makeDaemon({ lock: { ...DEFAULT_DAEMON_CONFIG.lock, path: join(tempDir, '.alpha-loop', 'daemon.lock') } });
    const lockPath = daemonLockPath(daemon);
    // A directory at the lock path defeats both the unlink and the wx
    // re-create, simulating losing the reclaim race to another daemon —
    // acquire must still fail with DaemonLockError, not a raw fs error.
    mkdirSync(lockPath, { recursive: true });

    expect(() => acquireDaemonLock(makeConfig({ daemon }), daemon, {
      now: new Date('2026-05-30T12:00:00.000Z'),
      isPidAlive: () => false,
    })).toThrow(/Could not reclaim the stale daemon lock/);
  });

  it('refreshes held repo locks so active daemons are not treated as stale', () => {
    const daemon = makeDaemon({ lock: { ...DEFAULT_DAEMON_CONFIG.lock, path: join(tempDir, '.alpha-loop', 'daemon.lock') } });
    const config = makeConfig({ daemon });
    const lock = acquireDaemonLock(config, daemon, {
      now: new Date('2026-05-30T12:00:00.000Z'),
      isPidAlive: () => true,
    });

    expect(refreshDaemonLock(lock, new Date('2026-05-30T12:05:00.000Z'))).toBe(true);

    const payload = JSON.parse(readFileSync(daemonLockPath(daemon), 'utf-8'));
    expect(payload.token).toBe(lock.token);
    expect(payload.updatedAt).toBe('2026-05-30T12:05:00.000Z');
  });
});

describe('daemon scheduling', () => {
  it('waits for configured intervals using fake timers', async () => {
    jest.useFakeTimers();
    let nowMs = 0;
    const daemon = makeDaemon({
      mode: 'triage-only',
      triageIntervalSeconds: 10,
      healthIntervalSeconds: 100,
      idleSleepSeconds: 1,
      lock: { ...DEFAULT_DAEMON_CONFIG.lock, enabled: false },
    });
    const config = makeConfig({ daemon });
    const scheduler = createDaemonScheduler(daemon, nowMs, { markEnabledTicksRun: true });
    const actions = makeActions();

    const promise = runDaemonLoop(config, daemon, actions, {
      maxTicks: 1,
      now: () => new Date(nowMs),
      nowMs: () => nowMs,
      scheduler,
      acquireLock: false,
      installSignalHandlers: false,
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(actions.triage).not.toHaveBeenCalled();
    expect(actions.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'daemon.idle' }));

    nowMs = 10_000;
    await jest.advanceTimersByTimeAsync(1000);
    await promise;

    expect(actions.triage).toHaveBeenCalledTimes(1);
  });
});

describe('daemon manifest behavior', () => {
  it('skips a waiting issue and runs the next eligible ready issue', async () => {
    writeManifest(tempDir, makeManifest());
    const daemon = makeDaemon({ mode: 'run-only' });
    const config = makeConfig({ daemon });
    const actions = makeActions({
      pollIssues: jest.fn().mockReturnValue([
        { number: 1, title: 'Waiting issue', body: 'Body', labels: ['ready'] },
        { number: 2, title: 'Eligible issue', body: 'Body', labels: ['ready'] },
      ]),
    });

    await runDaemonTick(config, daemon, 'run', actions);

    expect(actions.runIssue).toHaveBeenCalledTimes(1);
    expect(actions.runIssue).toHaveBeenCalledWith(config, expect.objectContaining({ number: 2 }));
    expect(actions.emitEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'daemon.work.skipped',
      context: expect.objectContaining({
        metadata: expect.objectContaining({ issueNumber: 1 }),
      }),
    }));
    expect(actions.emitEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'daemon.work.selected',
      context: expect.objectContaining({
        metadata: expect.objectContaining({ issueNumber: 2 }),
      }),
    }));
  });

  it('recovers resume-requested sessions from durable manifests', async () => {
    writeManifest(tempDir, makeManifest({
      sessionId: 'session-resume',
      name: 'session/resume',
      issueNumber: 5,
      issueNumbers: [5],
      status: 'resume_requested',
      stage: 'resume_requested',
      feedback: {
        ...makeManifest().feedback,
        currentStatus: 'resume_requested',
      },
      currentIssue: { issueNum: 5, title: 'Resume issue' },
      issues: [{ issueNum: 5, title: 'Resume issue', status: 'resume_requested', stage: 'resume_requested' }],
    }));
    const daemon = makeDaemon({ mode: 'feedback-only' });
    const config = makeConfig({ daemon });
    const actions = makeActions({
      resumeIssue: jest.fn().mockResolvedValue(true),
    });

    await runDaemonTick(config, daemon, 'resume', actions);

    expect(actions.resumeIssue).toHaveBeenCalledWith(config, 5, expect.arrayContaining(['resume_requested']));
    expect(actions.emitEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'daemon.resume.requested',
    }));
  });

  it('checks automation policy before resuming a manifest session', async () => {
    writeManifest(tempDir, makeManifest({
      sessionId: 'session-blocked-resume',
      name: 'session/blocked-resume',
      issueNumber: 6,
      issueNumbers: [6],
      status: 'resume_requested',
      stage: 'resume_requested',
      feedback: {
        ...makeManifest().feedback,
        currentStatus: 'resume_requested',
      },
      currentIssue: { issueNum: 6, title: 'Blocked resume' },
      issues: [{ issueNum: 6, title: 'Blocked resume', status: 'resume_requested', stage: 'resume_requested' }],
    }));
    const daemon = makeDaemon({ mode: 'feedback-only' });
    const config = makeConfig({ daemon });
    const actions = makeActions({
      getIssue: jest.fn().mockReturnValue({ number: 6, title: 'Blocked resume', body: '', labels: ['ready', 'do-not-automate'] }),
      resumeIssue: jest.fn().mockResolvedValue(true),
    });

    await runDaemonTick(config, daemon, 'resume', actions);

    expect(actions.resumeIssue).not.toHaveBeenCalled();
    expect(actions.emitEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'daemon.work.skipped',
      context: expect.objectContaining({
        metadata: expect.objectContaining({
          issueNumber: 6,
          reason: expect.stringContaining('blocked label'),
        }),
      }),
    }));
  });
});

describe('daemon tick resilience', () => {
  it('continues running after a single failing tick instead of crashing', async () => {
    const daemon = makeDaemon({
      mode: 'triage-only',
      lock: { ...DEFAULT_DAEMON_CONFIG.lock, enabled: false },
    });
    const config = makeConfig({ daemon });
    const actions = makeActions({
      triage: jest.fn().mockRejectedValueOnce(new Error('triage blip')).mockResolvedValue(undefined),
    });

    const result = await runDaemonLoop(config, daemon, actions, {
      maxTicks: 2,
      acquireLock: false,
      installSignalHandlers: false,
      sleep: jest.fn().mockResolvedValue(undefined),
    });

    expect(actions.triage).toHaveBeenCalledTimes(1);
    expect(result.ticksRun).toBe(2);
    // The failed tick is reported but the health tick still runs.
    expect(actions.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'daemon.failed' }));
    expect(actions.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'daemon.health' }));
  });

  it('does not crash when a required event destination throws', async () => {
    const daemon = makeDaemon({ mode: 'triage-only', lock: { ...DEFAULT_DAEMON_CONFIG.lock, enabled: false } });
    const config = makeConfig({ daemon });
    const actions = makeActions({
      // A destination that always throws must not take the loop down.
      emitEvent: jest.fn().mockRejectedValue(new Error('required webhook down')),
    });

    const result = await runDaemonLoop(config, daemon, actions, {
      maxTicks: 2,
      acquireLock: false,
      installSignalHandlers: false,
      sleep: jest.fn().mockResolvedValue(undefined),
    });

    expect(result.ticksRun).toBe(2);
    expect(actions.triage).toHaveBeenCalledTimes(1);
  });

  it('gives up after too many consecutive tick failures (circuit breaker)', async () => {
    let nowMs = 0;
    const daemon = makeDaemon({
      mode: 'run-only',
      runIntervalSeconds: 1,
      healthIntervalSeconds: 1_000_000,
      lock: { ...DEFAULT_DAEMON_CONFIG.lock, enabled: false },
    });
    const config = makeConfig({ daemon });
    const actions = makeActions({
      runIssue: jest.fn().mockRejectedValue(new Error('boom')),
      pollIssues: jest.fn().mockReturnValue([{ number: 1, title: 'X', body: '', labels: ['ready'] }]),
    });

    await expect(
      runDaemonLoop(config, daemon, actions, {
        scheduler: { lastRunAtMs: { health: 0 } },
        now: () => new Date(nowMs),
        nowMs: () => nowMs,
        sleep: jest.fn(async () => { nowMs += 2000; }),
        acquireLock: false,
        installSignalHandlers: false,
        maxConsecutiveTickFailures: 3,
      }),
    ).rejects.toThrow('boom');

    expect(actions.runIssue).toHaveBeenCalledTimes(3);
  });
});

describe('daemon session retention', () => {
  it('prunes old terminal sessions but preserves active, paused, and recent ones', () => {
    const root = join(tempDir, '.alpha-loop', 'sessions');
    const now = new Date('2026-06-01T00:00:00.000Z');
    const old = '2026-05-01T00:00:00.000Z';
    const recent = '2026-05-31T00:00:00.000Z';

    writeManifest(tempDir, makeManifest({
      sessionId: 'old-done', name: 'session/old-done', status: 'completed',
      feedback: { ...makeManifest().feedback, currentStatus: 'completed' },
      timestamps: { createdAt: old, startedAt: old, updatedAt: old },
    }));
    writeManifest(tempDir, makeManifest({
      sessionId: 'recent-done', name: 'session/recent-done', status: 'completed',
      feedback: { ...makeManifest().feedback, currentStatus: 'completed' },
      timestamps: { createdAt: recent, startedAt: recent, updatedAt: recent },
    }));
    writeManifest(tempDir, makeManifest({
      sessionId: 'old-active', name: 'session/old-active', status: 'running',
      feedback: { ...makeManifest().feedback, currentStatus: 'running' },
      timestamps: { createdAt: old, startedAt: old, updatedAt: old },
    }));
    writeManifest(tempDir, makeManifest({
      sessionId: 'old-paused', name: 'session/old-paused', status: 'human_input_requested',
      feedback: { ...makeManifest().feedback, currentStatus: 'human_input_requested' },
      timestamps: { createdAt: old, startedAt: old, updatedAt: old },
    }));

    const result = pruneTerminalSessions({ retentionDays: 7, now, root });

    expect(result.scanned).toBe(4);
    expect(result.removed).toHaveLength(1);
    expect(existsSync(join(root, 'session', 'old-done'))).toBe(false);
    expect(existsSync(join(root, 'session', 'recent-done'))).toBe(true);
    expect(existsSync(join(root, 'session', 'old-active'))).toBe(true);
    expect(existsSync(join(root, 'session', 'old-paused'))).toBe(true);
  });

  it('does nothing when retention is disabled (0 days)', () => {
    const root = join(tempDir, '.alpha-loop', 'sessions');
    writeManifest(tempDir, makeManifest({
      sessionId: 'old-done', name: 'session/old-done', status: 'completed',
      feedback: { ...makeManifest().feedback, currentStatus: 'completed' },
      timestamps: { createdAt: '2020-01-01T00:00:00.000Z', startedAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z' },
    }));

    const result = pruneTerminalSessions({ retentionDays: 0, root });

    expect(result).toEqual({ removed: [], scanned: 0 });
    expect(existsSync(join(root, 'session', 'old-done'))).toBe(true);
  });
});

describe('daemon graceful shutdown', () => {
  it('records stopped state and releases the repo lock without mutating paused manifests', async () => {
    const manifestPath = writeManifest(tempDir, makeManifest());
    const before = readFileSync(manifestPath, 'utf-8');
    const daemon = makeDaemon({
      mode: 'run-only',
      lock: { ...DEFAULT_DAEMON_CONFIG.lock, enabled: true, path: join(tempDir, '.alpha-loop', 'daemon.lock') },
    });
    const config = makeConfig({ daemon });
    const actions = makeActions();

    const result = await runDaemonLoop(config, daemon, actions, {
      maxTicks: 1,
      installSignalHandlers: false,
    });

    expect(result.ticksRun).toBe(1);
    expect(existsSync(daemonLockPath(daemon))).toBe(false);
    const state = JSON.parse(readFileSync(join(tempDir, '.alpha-loop', 'daemon-state.json'), 'utf-8'));
    expect(state.status).toBe('stopped');
    expect(readFileSync(manifestPath, 'utf-8')).toBe(before);
  });
});
