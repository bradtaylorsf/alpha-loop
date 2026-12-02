/**
 * Process Issue Pipeline — the 12-step orchestration for a single issue.
 */
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { log } from './logger.js';
import { exec, shellQuote } from './shell.js';
import { gitLockPath, withFileLockSync } from './lease.js';
import { spawnAgent, buildEndpointEnv, classifyAgentFailure } from './agent.js';
import type { AgentOptions } from './agent.js';
import {
  classifyToolError,
  classifyToolErrors,
  EscalationTracker,
  defaultEscalationStatePath,
  appendEscalationEventToTrace,
} from './escalation.js';
import type { EscalationEvent } from './escalation.js';
import { allowDestructiveWorktreeSetup, setupWorktree, cleanupWorktree, worktreeHasCommits } from './worktree.js';
import {
  assignIssue,
  labelIssue,
  commentIssue,
  createPR,
  createIssue,
  mergePR,
  updateProjectStatus,
  getIssueComments,
  type Comment,
} from './github.js';
import {
  buildIssuePlanPrompt,
  buildImplementPrompt,
  buildReviewPrompt,
  buildAssumptionsPrompt,
  buildBatchPlanPrompt,
  buildBatchImplementPrompt,
  buildBatchReviewPrompt,
  formatEpicPromptContext,
  type BatchIssue,
  type EpicPromptContext,
} from './prompts.js';
import { isChangedTestScopeEnabled, resolveTestCommand, runTests } from './testing.js';
import type { TestRunOptions } from './testing.js';
import { runVerify } from './verify.js';
import { extractLearnings, getLearningContext } from './learning.js';
import {
  enqueueSessionBackgroundTask,
  saveResult,
  getPreviousResult,
  loadSessionManifest,
  writeCrashMarker,
  recordSessionCleanup,
  recordSessionError,
  recordSessionIssue,
  recordSessionLogFile,
  recordSessionPrompt,
  recordSessionPolicyDecision,
  recordSessionStage,
  recordSessionTranscript,
  recordSessionWebAppArtifacts,
  recordSessionWorktree,
  transitionHumanFeedbackSessionStatus,
  updateSessionManifest,
  ensureSessionWorktree,
} from './session.js';
import {
  classifyFeedback,
  formatHumanInputComment,
  formatNewScopeComment,
  formatQaRequestComment,
  githubLabelChangesForStatus,
  normalizeFeedbackClassification,
  normalizeHumanFeedbackStatus,
  type FeedbackClassification,
  type HumanFeedbackSessionStatus,
} from './session-state.js';
import {
  writeTrace,
  writeTraceMetadata,
  writeTraceToSubdir,
  writeRunManifest,
  writeConfigSnapshot,
  writeScores,
  persistIssueScores,
  writeCosts,
  persistStepCosts,
  computeScores,
  computeCosts,
  runDir,
} from './traces.js';
import type { StepCost, PipelineResultForScores } from './traces.js';
import { estimateCost, getFallbackPolicy, resolveRoutingStage, resolveStepConfig, selectRoutingProfile } from './config.js';
import type { Config, PipelineStepName, RoutingStageName, RoutingEndpointType } from './config.js';
import type { AgentFailure, AgentResult } from './agent.js';
import type { SessionContext } from './session.js';
import { buildStageTelemetry, writeStageTelemetry } from './telemetry.js';
import { emitLifecycleEvent } from './events.js';
import {
  decisionAllowed,
  evaluateCommandPolicy,
  evaluateCostPolicy,
  evaluateDiffPolicy,
  evaluateRuntimePolicy,
  formatAutomationPolicyComment,
  parseDiffNameOnly,
  type AutomationPolicyDecision,
} from './automation-policy.js';
import {
  buildWebAppQaChecklist,
  formatWebAppPRSection,
  normalizeWebAppProfile,
  resolveWebAppPreviewUrl,
  type WebAppPRContext,
  type WebAppProfile,
  type WebAppPreviewResolution,
  type WebAppVerificationSummary,
} from './web-app-profile.js';
import { conventionalBatchTitle, conventionalTitle } from './conventional-commits.js';

async function refreshSessionWorktree(
  session: SessionContext,
  config: Config,
  projectDir: string,
): Promise<void> {
  const sessionWorktreePath = await ensureSessionWorktree(session, config);
  if (!sessionWorktreePath) return;
  // The fetch mutates the shared .git refs; serialize it with parallel workers.
  withFileLockSync(gitLockPath(projectDir), () => exec('git fetch origin', { cwd: projectDir }));
  exec(`git pull origin ${shellQuote(session.branch)} --no-edit --autostash`, { cwd: sessionWorktreePath });
}

/** Max diff size to include in learning analysis. */
const MAX_DIFF_CHARS = 10_000;

/**
 * Build a StepCost entry from an AgentResult.
 * Uses parsed cost/tokens if available. Output-length token estimates remain
 * explicitly estimated and are never priced as though they were measured.
 */
function buildStepCost(
  step: string,
  issueNum: number,
  agentResult: AgentResult,
  config: Config,
): StepCost {
  const model = agentResult.model || 'unknown';
  if (agentResult.inputTokens != null && agentResult.outputTokens != null) {
    const estimatedCost = agentResult.costUsd ?? estimateCost(
      model,
      agentResult.inputTokens,
      agentResult.outputTokens,
      config.pricing,
    );
    return {
      step,
      issueNum,
      model,
      input_tokens: agentResult.inputTokens,
      output_tokens: agentResult.outputTokens,
      cost_usd: estimatedCost,
      token_source: 'reported',
      cost_source: agentResult.costUsd != null
        ? 'reported'
        : (estimatedCost == null ? 'unmeasured' : 'priced'),
    };
  }
  // Fallback: estimate tokens from output length (chars / 4 ≈ tokens)
  const estimatedOutputTokens = Math.round(agentResult.output.length / 4);
  const estimatedInputTokens = Math.round(estimatedOutputTokens * 1.3);
  return {
    step,
    issueNum,
    model,
    input_tokens: estimatedInputTokens,
    output_tokens: estimatedOutputTokens,
    cost_usd: agentResult.costUsd ?? null,
    token_source: 'estimated',
    cost_source: agentResult.costUsd != null ? 'reported' : 'unmeasured',
  };
}

function sumStepCosts(stepCosts: StepCost[]): number | null {
  if (stepCosts.some((step) => step.cost_usd == null)) return null;
  return stepCosts.reduce((sum, step) => sum + (step.cost_usd ?? 0), 0);
}

function agentForStep(config: Config, step: PipelineStepName): Pick<AgentOptions, 'agent' | 'model'> {
  const resolved = resolveStepConfig(config, step);
  return {
    agent: resolved.agent as AgentOptions['agent'],
    model: resolved.model,
  };
}

/** Record a prompt trace to the prompts/ subdirectory. */
function tracePath(session: string, subdir: string, filename: string): string {
  return relative(process.cwd(), join(runDir(session), subdir, filename));
}

function tracePrompt(session: SessionContext | string, issueNum: number, step: string, prompt: string): void {
  const sessionName = typeof session === 'string' ? session : session.name;
  const filename = `issue-${issueNum}-${step}.md`;
  try {
    writeTraceToSubdir(sessionName, 'prompts', filename, prompt);
    if (typeof session !== 'string') {
      recordSessionPrompt(session, {
        issueNum,
        stage: step,
        path: tracePath(sessionName, 'prompts', filename),
        prompt,
      });
    }
  } catch { /* non-fatal */ }
}

/** Record an agent output trace to the outputs/ subdirectory. */
function traceOutput(session: SessionContext | string, issueNum: number, step: string, output: string): void {
  const sessionName = typeof session === 'string' ? session : session.name;
  const filename = `issue-${issueNum}-${step}.log`;
  try {
    writeTraceToSubdir(sessionName, 'outputs', filename, output);
    if (typeof session !== 'string') {
      recordSessionTranscript(session, {
        issueNum,
        stage: step,
        path: tracePath(sessionName, 'outputs', filename),
      });
    }
  } catch { /* non-fatal */ }
}

function updateSessionManifestForPr(session: SessionContext, prUrl: string): void {
  updateSessionManifest(session, {
    prUrl,
    sessionPrUrl: session.sessionPrUrl ?? null,
  });
}

/** Record a diff trace to the diffs/ subdirectory. */
function traceDiff(session: string, issueNum: number, step: string, diff: string): void {
  try {
    writeTraceToSubdir(session, 'diffs', `issue-${issueNum}-${step}.patch`, diff);
  } catch { /* non-fatal */ }
}

/** Record a test output trace to the tests/ subdirectory. */
function traceTest(session: string, issueNum: number, attempt: number, output: string): void {
  try {
    writeTraceToSubdir(session, 'tests', `issue-${issueNum}-test-${attempt}.txt`, output);
  } catch { /* non-fatal */ }
}

/** Record a verify output trace to the verify/ subdirectory. */
function traceVerify(session: string, issueNum: number, attempt: number, output: string): void {
  try {
    writeTraceToSubdir(session, 'verify', `issue-${issueNum}-verify-${attempt}.txt`, output);
  } catch { /* non-fatal */ }
}

/** Patterns that indicate a transient agent error (re-queue, don't mark as failed). */
const TRANSIENT_ERROR_PATTERNS = [
  /usage limit/i,
  /rate limit/i,
  /too many requests/i,
  /quota exceeded/i,
  /capacity/i,
  /try again/i,
];

/** Sentinel appended by agent.ts when the process is killed for exceeding the timeout. */
const TIMEOUT_SENTINEL = '[TIMEOUT]';

/** Watchdog after Claude stream-json result events for resumed fix stages. */
const RESUMED_FIX_RESULT_GRACE_MS = 60 * 1000;

/**
 * Check if agent output indicates a transient error (usage limits, rate limits).
 * These issues should be re-queued, not marked as permanently failed.
 *
 * Only scans the last portion of the output to avoid false positives from
 * code the agent wrote (e.g. an exceptions.py containing "rate limit").
 * Timeouts are never classified as transient — they indicate the task
 * exceeded the configured time limit and should fail permanently.
 */
function isTransientError(output: string): boolean {
  // Timeouts are not transient — the agent ran out of time, not a rate limit
  if (output.includes(TIMEOUT_SENTINEL)) return false;

  // Only scan the last 2000 chars to avoid matching code the agent wrote
  const tail = output.slice(-2000);
  return TRANSIENT_ERROR_PATTERNS.some((p) => p.test(tail));
}

/**
 * Structured plan output from the planning agent.
 * Controls which pipeline steps run and how.
 */
export type IssuePlan = {
  summary: string;
  files: string[];
  implementation: string;
  testing: {
    needed: boolean;
    reason: string;
  };
  verification: {
    needed: boolean;
    instructions?: string;
    reason: string;
    /** Verification method: playwright (default), cli, api, boot, or script. */
    method?: 'playwright' | 'cli' | 'api' | 'boot' | 'script';
    /** Shell command for script/cli/boot/api verification methods. */
    command?: string;
  };
  qa?: {
    needed: boolean;
    checklist: string[];
    reason: string;
    previewUrl?: string;
  };
};

/**
 * Structured gate result written by review/verify agents as JSON files.
 * The orchestrator reads these to decide: continue or loop back to implementer.
 */
export type GateResult = {
  passed: boolean;
  summary: string;
  findings: Array<{
    severity: 'critical' | 'warning' | 'info';
    description: string;
    fixed: boolean;
    file?: string;
  }>;
};

/** Default gate result when an agent does not write a valid result. */
const DEFAULT_GATE: GateResult = {
  passed: false,
  summary: 'Gate agent did not write a valid result file',
  findings: [{
    severity: 'critical',
    description: 'The gate result artifact is missing or invalid; the gate cannot be verified.',
    fixed: false,
  }],
};

/** Default plan when planning fails or is skipped. */
const DEFAULT_PLAN: IssuePlan = {
  summary: '',
  files: [],
  implementation: '',
  testing: { needed: true, reason: 'Default: run project test command' },
  verification: { needed: false, reason: 'Default: skip verification unless plan requests it' },
  qa: { needed: false, checklist: [], reason: 'Default: no human QA handoff requested' },
};

/**
 * Read and validate a plan JSON file written by the planning agent.
 * Falls back to DEFAULT_PLAN if the file doesn't exist or is invalid.
 */
function readPlan(planFile: string): IssuePlan {
  try {
    if (!existsSync(planFile)) return DEFAULT_PLAN;

    const raw = readFileSync(planFile, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    const verificationRaw = parsed.verification as any;
    const qaRaw = parsed.qa as any;
    const validMethods = ['playwright', 'cli', 'api', 'boot', 'script'];
    const verifyMethod = validMethods.includes(verificationRaw?.method) ? verificationRaw.method : undefined;

    return {
      summary: String(parsed.summary ?? ''),
      files: Array.isArray(parsed.files) ? parsed.files.map(String) : [],
      implementation: String(parsed.implementation ?? ''),
      testing: {
        needed: (parsed.testing as any)?.needed !== false,
        reason: String((parsed.testing as any)?.reason ?? 'No reason given'),
      },
      verification: {
        needed: verificationRaw?.needed === true,
        instructions: verificationRaw?.instructions || undefined,
        reason: String(verificationRaw?.reason ?? 'No reason given'),
        method: verifyMethod,
        command: verificationRaw?.command ? String(verificationRaw.command) : undefined,
      },
      qa: {
        needed: qaRaw?.needed === true,
        checklist: Array.isArray(qaRaw?.checklist) ? qaRaw.checklist.map(String).filter(Boolean) : [],
        reason: String(qaRaw?.reason ?? 'No reason given'),
        previewUrl: qaRaw?.previewUrl ? String(qaRaw.previewUrl) : undefined,
      },
    };
  } catch {
    return DEFAULT_PLAN;
  }
}

/**
 * Read and validate a gate result JSON file written by review/verify agents.
 * Falls back to DEFAULT_GATE if the file doesn't exist or is invalid.
 */
export function readGateResult(gateFile: string): GateResult {
  try {
    if (!existsSync(gateFile)) return DEFAULT_GATE;

    const raw = readFileSync(gateFile, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    return {
      passed: parsed.passed === true,
      summary: String(parsed.summary ?? ''),
      findings: Array.isArray(parsed.findings)
        ? (parsed.findings as Array<Record<string, unknown>>).map((f) => ({
            severity: (['critical', 'warning', 'info'].includes(String(f.severity)) ? f.severity : 'info') as 'critical' | 'warning' | 'info',
            description: String(f.description ?? ''),
            fixed: f.fixed === true,
            file: f.file ? String(f.file) : undefined,
          }))
        : [],
    };
  } catch {
    return DEFAULT_GATE;
  }
}

/**
 * Move a JSON file from worktree to session logs dir (for inspection).
 * Deletes the source file from the worktree. Non-fatal on failure.
 */
function moveToSessionLogs(src: string, dest: string): void {
  try {
    if (!existsSync(src)) return;
    const content = readFileSync(src, 'utf-8');
    writeFileSync(dest, content);
    unlinkSync(src);
  } catch { /* non-fatal */ }
}

/**
 * Format gate findings into a prompt section for the implementer.
 */
export function formatGateFindings(gate: GateResult, gateType: string): string {
  const unfixed = gate.findings.filter((f) => !f.fixed);
  if (unfixed.length === 0) return '';

  const lines = [`## ${gateType} Findings (MUST FIX)`, '', gate.summary, ''];
  for (const f of unfixed) {
    const fileRef = f.file ? ` (${f.file})` : '';
    lines.push(`- [${f.severity.toUpperCase()}]${fileRef} ${f.description}`);
  }
  return lines.join('\n');
}

export type PipelineRecoveryMode = 'resume' | 'manual';

export type PipelineResult = {
  issueNum: number;
  title: string;
  status: 'success' | 'failure' | 'waiting';
  /** Canonical session state when status is waiting. */
  waitingStatus?: HumanFeedbackSessionStatus;
  waitingReason?: string;
  humanInputQuestion?: string;
  resumeInstructions?: string;
  qaChecklist?: string[];
  feedbackClassification?: FeedbackClassification;
  followUpIssueNumber?: number;
  followUpIssueUrl?: string;
  /** Set when the result was synthesized after out-of-band recovery instead of produced by the normal pipeline. */
  recoveryMode?: PipelineRecoveryMode;
  /** Set when the pipeline committed dirty work left behind by a successful implementation agent. */
  autoCommittedByPipeline?: boolean;
  /** Paths included in the pipeline-authored fallback commit. */
  autoCommittedPaths?: string[];
  /** Web/app preview URL discovered for review or QA handoff. */
  previewUrl?: string;
  /** Screenshot artifact paths captured during web/app verification. */
  screenshots?: string[];
  /** Web/app browser verification artifact path. */
  browserResultPath?: string;
  /** Web/app verification JSON artifact path. */
  webAppArtifactPath?: string;
  /** Browser console errors captured during web/app verification. */
  consoleErrors?: string[];
  /** Failed network requests captured during web/app verification. */
  networkErrors?: string[];
  /** Why the issue failed; unavailable agents are re-queued and stop the owning session. */
  failureReason?: 'transient' | 'permanent' | 'agent-unavailable';
  /** Sanitized CLI failure metadata used by the owning session's fatal-error guard. */
  agentFailure?: AgentFailure;
  prUrl?: string;
  testsPassing: boolean;
  verifyPassing: boolean;
  verifySkipped: boolean;
  duration: number;
  filesChanged: number;
  /** Structured escalation events recorded while processing this issue. */
  escalationEvents?: EscalationEvent[];
  /** Automation policy decision that paused or blocked this issue, when applicable. */
  policyDecision?: AutomationPolicyDecision;
};

export function isRecoveredResult<T extends { recoveryMode?: PipelineRecoveryMode }>(
  result: T,
): result is T & { recoveryMode: PipelineRecoveryMode } {
  return result.recoveryMode !== undefined;
}

export type PipelineResumeStage = 'implementation' | 'verification' | 'clarification';

export type PipelineOptions = {
  epicContext?: EpicPromptContext;
  /** Labels from the source issue, used to derive release-safe commit and PR titles. */
  issueLabels?: string[];
  /** Abort the active agent stage when the owning run receives a signal. */
  signal?: AbortSignal;
  resumeContext?: string;
  resumeStage?: PipelineResumeStage;
  existingPrUrl?: string | null;
  savedWorktree?: {
    path?: string | null;
    branch?: string | null;
  };
  /**
   * Quick mode: run only plan + implement + commit in the given shared
   * worktree. Tests, review, verify, learnings, PR, and merge are deferred
   * to a single end-of-run pass (finalizeQuickRun).
   */
  quickWorktree?: {
    path: string;
    branch: string;
  };
};

function throwIfPipelineAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  const error = new Error('Pipeline aborted by the owning session');
  error.name = 'AbortError';
  throw error;
}

function unavailableAgentFailure(result: AgentResult): AgentFailure | undefined {
  if (result.exitCode === 0) return undefined;
  const failure = agentFailureForResult(result);
  return failure?.kind === 'authentication' || failure?.kind === 'spawn'
    ? failure
    : undefined;
}

const INSTANT_AGENT_FAILURE_MS = 5_000;

function agentFailureForResult(result: AgentResult): AgentFailure | undefined {
  return result.exitCode === 0
    ? undefined
    : result.failure ?? classifyAgentFailure(result.exitCode, result.output, result.duration);
}

function matchingInstantAgentFailure(
  previous: AgentFailure | undefined,
  current: AgentFailure | undefined,
): AgentFailure | undefined {
  if (!previous || !current) return undefined;
  if (previous.durationMs >= INSTANT_AGENT_FAILURE_MS || current.durationMs >= INSTANT_AGENT_FAILURE_MS) {
    return undefined;
  }
  return previous.fingerprint === current.fingerprint ? current : undefined;
}

const PAUSE_REQUEST_FILE = 'alpha-loop-pause-request.json';

type PauseRequestType = 'human_input' | 'qa' | 'feedback' | 'new_scope';

type PauseRequest = {
  type: PauseRequestType;
  status?: HumanFeedbackSessionStatus;
  reason: string;
  question?: string;
  resumeInstructions?: string;
  qaChecklist: string[];
  prUrl?: string;
  previewUrl?: string;
  feedback?: string;
  classification?: FeedbackClassification;
  summary?: string;
  followUp?: {
    title?: string;
    body?: string;
    labels?: string[];
    milestone?: string;
  };
};

type PauseSessionInput = {
  issueNum: number;
  title: string;
  config: Config;
  session: SessionContext;
  request: PauseRequest;
  startTime: number;
  projectDir: string;
  worktreePath: string;
  worktreeBranch: string;
  testsPassing?: boolean;
  verifyPassing?: boolean;
  verifySkipped?: boolean;
  filesChanged?: number;
  prUrl?: string;
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).map((item) => item.trim()).filter(Boolean) : [];
}

function normalizePauseRequest(raw: unknown): PauseRequest | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const rawType = String(data.type ?? data.kind ?? 'human_input').trim().toLowerCase().replace(/[-\s]+/g, '_');
  const type = (['human_input', 'qa', 'feedback', 'new_scope'].includes(rawType) ? rawType : 'human_input') as PauseRequestType;
  const status = normalizeHumanFeedbackStatus(String(data.status ?? '')) ?? undefined;
  const classification = normalizeFeedbackClassification(String(data.classification ?? '')) ?? undefined;
  const followUpRaw = data.followUp ?? data.follow_up;
  const followUp = followUpRaw && typeof followUpRaw === 'object'
    ? followUpRaw as Record<string, unknown>
    : undefined;

  return {
    type,
    status,
    reason: String(data.reason ?? data.summary ?? 'Agent requested a human feedback pause'),
    question: data.question ? String(data.question) : undefined,
    resumeInstructions: data.resumeInstructions || data.resume_instructions
      ? String(data.resumeInstructions ?? data.resume_instructions)
      : undefined,
    qaChecklist: stringArray(data.qaChecklist ?? data.qa_checklist ?? data.checklist),
    prUrl: data.prUrl || data.pr_url ? String(data.prUrl ?? data.pr_url) : undefined,
    previewUrl: data.previewUrl || data.preview_url ? String(data.previewUrl ?? data.preview_url) : undefined,
    feedback: data.feedback ? String(data.feedback) : undefined,
    classification,
    summary: data.summary ? String(data.summary) : undefined,
    followUp: followUp ? {
      title: followUp.title ? String(followUp.title) : undefined,
      body: followUp.body ? String(followUp.body) : undefined,
      labels: stringArray(followUp.labels),
      milestone: followUp.milestone ? String(followUp.milestone) : undefined,
    } : undefined,
  };
}

function readPauseRequest(worktreePath: string, session: SessionContext, issueNum: number, stage: string): PauseRequest | null {
  const requestPath = join(worktreePath, PAUSE_REQUEST_FILE);
  if (!existsSync(requestPath)) return null;

  try {
    const request = normalizePauseRequest(JSON.parse(readFileSync(requestPath, 'utf-8')));
    moveToSessionLogs(requestPath, join(session.logsDir, `pause-issue-${issueNum}-${stage}.json`));
    return request;
  } catch (err) {
    log.warn(`Ignoring invalid ${PAUSE_REQUEST_FILE}: ${err instanceof Error ? err.message : err}`);
    moveToSessionLogs(requestPath, join(session.logsDir, `pause-issue-${issueNum}-${stage}.invalid.json`));
    return null;
  }
}

function statusForPauseRequest(request: PauseRequest): HumanFeedbackSessionStatus {
  if (request.status === 'human_input_requested' || request.status === 'qa_requested') return request.status;
  if (request.type === 'qa') return 'qa_requested';
  return 'human_input_requested';
}

function labelSessionState(config: Config, issueNum: number, status: HumanFeedbackSessionStatus): boolean {
  let updated = true;
  for (const change of githubLabelChangesForStatus(status, config.labelReady)) {
    if (!labelIssue(config.repo, issueNum, change.add, change.remove)) updated = false;
  }
  return updated;
}

function writeQaChecklistArtifact(args: {
  session: SessionContext;
  issueNum: number;
  title: string;
  checklist: string[];
  prUrl?: string;
  previewUrl?: string;
  resumeInstructions: string;
}): string | null {
  if (args.checklist.length === 0) return null;
  const filePath = join(args.session.resultsDir, 'qa-checklist.md');
  const lines = [
    `# QA Checklist: #${args.issueNum} ${args.title}`,
    '',
    ...(args.prUrl ? [`PR: ${args.prUrl}`] : []),
    ...(args.previewUrl ? [`Preview: ${args.previewUrl}`] : []),
    '',
    ...args.checklist.map((item) => `- [ ] ${item}`),
    '',
    args.resumeInstructions,
    '',
  ];
  try {
    writeFileSync(filePath, lines.join('\n'));
    recordSessionLogFile(args.session, filePath);
    return filePath;
  } catch {
    return null;
  }
}

function followUpIssueUrl(repo: string, issueNumber: number): string {
  return `https://github.com/${repo}/issues/${issueNumber}`;
}

async function pauseSessionForRequest(input: PauseSessionInput): Promise<PipelineResult> {
  const {
    issueNum,
    title,
    config,
    session,
    request,
    startTime,
    projectDir,
    worktreePath,
    worktreeBranch,
  } = input;
  const duration = Math.round((Date.now() - startTime) / 1000);
  const classification = request.classification
    ?? (request.type === 'new_scope' ? 'new_scope' : undefined)
    ?? (request.feedback ? classifyFeedback(request.feedback) : undefined);

  let followUpIssueNumber: number | undefined;
  let followUpUrl: string | undefined;
  if (!config.dryRun && classification === 'new_scope' && request.followUp?.title && request.followUp.body) {
    followUpIssueNumber = createIssue(
      config.repo,
      request.followUp.title,
      request.followUp.body,
      request.followUp.labels && request.followUp.labels.length > 0 ? request.followUp.labels : [config.labelReady],
      request.followUp.milestone,
    ) || undefined;
    if (followUpIssueNumber) followUpUrl = followUpIssueUrl(config.repo, followUpIssueNumber);
  }

  const waitingStatus = statusForPauseRequest(request);
  const question = request.question
    ?? (classification === 'new_scope'
      ? 'Please confirm whether the new scope should stay in a separate follow-up issue or be handled another way.'
      : 'Please provide the clarification Alpha Loop needs before continuing.');
  const resumeInstructions = request.resumeInstructions
    ?? `Reply with the requested feedback, then resume this session for issue #${issueNum}.`;
  const prUrl = request.prUrl ?? input.prUrl;
  const previewUrl = request.previewUrl ?? input.request.previewUrl;
  const qaChecklist = request.qaChecklist;
  const webAppArtifacts = loadSessionManifest(session)?.webApp;
  if (waitingStatus === 'qa_requested') {
    writeQaChecklistArtifact({
      session,
      issueNum,
      title,
      checklist: qaChecklist,
      prUrl,
      previewUrl: previewUrl ?? webAppArtifacts?.previewUrl ?? undefined,
      resumeInstructions,
    });
  }

  transitionHumanFeedbackSessionStatus(session, {
    to: waitingStatus,
    reason: request.reason,
    issueNum,
    question,
    resumeInstructions,
    qaChecklist,
    prUrl,
    previewUrl,
    classification: classification ?? null,
    followUpIssueNumber: followUpIssueNumber ?? null,
    followUpIssueUrl: followUpUrl ?? null,
    eventPayload: {
      branch: worktreeBranch,
      worktreePath,
      requestType: request.type,
      followUpTitle: request.followUp?.title,
    },
  });
  recordSessionIssue(session, issueNum, {
    title,
    status: waitingStatus,
    stage: waitingStatus,
    labels: waitingStatus === 'qa_requested' ? ['in-review', 'needs-human-input'] : ['needs-human-input'],
    branch: worktreeBranch,
    worktreePath,
    prUrl,
  });

  if (!config.dryRun) {
    if (!labelSessionState(config, issueNum, waitingStatus)) {
      log.error(`Issue #${issueNum} was paused, but its GitHub labels could not be updated to ${waitingStatus}`);
    }
    if (classification === 'new_scope') {
      commentIssue(config.repo, issueNum, formatNewScopeComment({
        summary: request.summary ?? request.reason,
        followUpIssueNumber,
        followUpIssueUrl: followUpUrl,
        question,
      }));
    } else if (waitingStatus === 'qa_requested') {
      commentIssue(config.repo, issueNum, formatQaRequestComment({
        checklist: qaChecklist,
        prUrl,
        previewUrl,
        resumeInstructions,
      }));
    } else {
      commentIssue(config.repo, issueNum, formatHumanInputComment({
        question,
        resumeInstructions,
        sessionName: session.name,
        branch: worktreeBranch,
        worktreePath,
      }));
    }
  }

  const cleanup = await cleanupWorktree({
    issueNum,
    projectDir,
    autoCleanup: config.autoCleanup,
    preserveIfCommits: true,
    worktreePath,
    sessionStatus: waitingStatus,
    dryRun: config.dryRun,
  });
  recordSessionCleanup(session, {
    status: cleanup.status,
    worktreePath: cleanup.path,
    reason: cleanup.reason,
    at: new Date().toISOString(),
  });

  const result: PipelineResult = {
    issueNum,
    title,
    status: 'waiting',
    waitingStatus,
    waitingReason: request.reason,
    humanInputQuestion: waitingStatus === 'human_input_requested' ? question : undefined,
    resumeInstructions,
    qaChecklist: qaChecklist.length > 0 ? qaChecklist : undefined,
    previewUrl: previewUrl ?? webAppArtifacts?.previewUrl ?? undefined,
    screenshots: webAppArtifacts?.screenshots,
    browserResultPath: webAppArtifacts?.browserResultPath ?? undefined,
    webAppArtifactPath: webAppArtifacts?.artifactPath ?? undefined,
    consoleErrors: webAppArtifacts?.consoleErrors,
    networkErrors: webAppArtifacts?.networkErrors,
    feedbackClassification: classification,
    followUpIssueNumber,
    followUpIssueUrl: followUpUrl,
    prUrl,
    testsPassing: input.testsPassing ?? false,
    verifyPassing: input.verifyPassing ?? false,
    verifySkipped: input.verifySkipped ?? true,
    duration,
    filesChanged: input.filesChanged ?? 0,
  };

  if (!config.dryRun) {
    saveResult(session, result);
  }
  await emitLifecycleEvent({
    config,
    type: 'session.paused',
    session,
    context: {
      issueNumber: issueNum,
      issueTitle: title,
      prUrl,
      branch: worktreeBranch,
      worktreePath,
      previewUrl,
      qaChecklist,
      question,
      resumeInstructions,
      reason: request.reason,
      metadata: {
        waitingStatus,
        requestType: request.type,
        classification: classification ?? null,
        followUpIssueNumber: followUpIssueNumber ?? null,
        followUpIssueUrl: followUpUrl ?? null,
      },
    },
  });
  await emitLifecycleEvent({
    config,
    type: waitingStatus === 'qa_requested' ? 'qa.requested' : 'human_input.requested',
    session,
    context: {
      issueNumber: issueNum,
      issueTitle: title,
      prUrl,
      branch: worktreeBranch,
      worktreePath,
      previewUrl,
      qaChecklist,
      question,
      resumeInstructions,
      reason: request.reason,
      metadata: {
        waitingStatus,
        requestType: request.type,
        classification: classification ?? null,
        followUpIssueNumber: followUpIssueNumber ?? null,
        followUpIssueUrl: followUpUrl ?? null,
      },
    },
  });
  log.warn(`Issue #${issueNum} paused in ${waitingStatus}: ${request.reason}`);
  return result;
}

async function pauseSessionForAutomationPolicy(input: {
  issueNum: number;
  title: string;
  config: Config;
  session: SessionContext;
  decision: AutomationPolicyDecision;
  startTime: number;
  projectDir: string;
  worktreePath?: string;
  worktreeBranch?: string;
  testsPassing?: boolean;
  verifyPassing?: boolean;
  verifySkipped?: boolean;
  filesChanged?: number;
  prUrl?: string;
}): Promise<PipelineResult> {
  const duration = Math.round((Date.now() - input.startTime) / 1000);
  const question = 'Please review the automation policy decision and confirm whether Alpha Loop should continue.';
  const resumeInstructions = `Adjust the issue, labels, or .alpha-loop.yaml as needed, then run alpha-loop resume --issue ${input.issueNum}.`;

  recordSessionPolicyDecision(input.session, input.decision);
  transitionHumanFeedbackSessionStatus(input.session, {
    to: 'human_input_requested',
    reason: input.decision.reason,
    issueNum: input.issueNum,
    question,
    resumeInstructions,
    prUrl: input.prUrl ?? null,
    eventPayload: {
      policyDecision: input.decision,
      worktreePath: input.worktreePath ?? null,
      branch: input.worktreeBranch ?? null,
    },
  });
  recordSessionIssue(input.session, input.issueNum, {
    title: input.title,
    status: 'human_input_requested',
    stage: 'paused',
    labels: ['needs-human-input'],
    branch: input.worktreeBranch,
    worktreePath: input.worktreePath,
    prUrl: input.prUrl,
  });

  if (!input.config.dryRun) {
    const removedInProgress = labelIssue(input.config.repo, input.issueNum, 'needs-human-input', 'in-progress');
    const removedReady = labelIssue(input.config.repo, input.issueNum, 'needs-human-input', input.config.labelReady);
    if (!removedInProgress || !removedReady) {
      log.error(`Issue #${input.issueNum} was paused by policy, but its needs-human-input labels could not be fully updated`);
    }
    commentIssue(input.config.repo, input.issueNum, formatAutomationPolicyComment(input.decision));
  }

  if (input.worktreePath) {
    const cleanup = await cleanupWorktree({
      issueNum: input.issueNum,
      projectDir: input.projectDir,
      autoCleanup: input.config.autoCleanup,
      preserveIfCommits: true,
      worktreePath: input.worktreePath,
      sessionStatus: 'human_input_requested',
      dryRun: input.config.dryRun,
    });
    recordSessionCleanup(input.session, {
      status: cleanup.status,
      worktreePath: cleanup.path,
      reason: cleanup.reason,
      at: new Date().toISOString(),
    });
  }

  const result: PipelineResult = {
    issueNum: input.issueNum,
    title: input.title,
    status: 'waiting',
    waitingStatus: 'human_input_requested',
    waitingReason: input.decision.reason,
    humanInputQuestion: question,
    resumeInstructions,
    prUrl: input.prUrl,
    testsPassing: input.testsPassing ?? false,
    verifyPassing: input.verifyPassing ?? false,
    verifySkipped: input.verifySkipped ?? true,
    duration,
    filesChanged: input.filesChanged ?? 0,
    policyDecision: input.decision,
  };

  if (!input.config.dryRun) {
    saveResult(input.session, result);
  }

  const eventContext = {
    issueNumber: input.issueNum,
    issueTitle: input.title,
    prUrl: input.prUrl,
    branch: input.worktreeBranch,
    worktreePath: input.worktreePath,
    question,
    resumeInstructions,
    reason: input.decision.reason,
    metadata: {
      policyDecision: input.decision,
    },
  };
  await emitLifecycleEvent({
    config: input.config,
    type: 'session.paused',
    session: input.session,
    context: eventContext,
  });
  await emitLifecycleEvent({
    config: input.config,
    type: 'human_input.requested',
    session: input.session,
    context: eventContext,
  });
  log.warn(`Issue #${input.issueNum} paused by automation policy: ${input.decision.reason}`);
  return result;
}

function resolvePipelineOptions(
  trackerOrOptions?: EscalationTracker | PipelineOptions,
  maybeOptions?: PipelineOptions,
): { trackerOverride?: EscalationTracker; options: PipelineOptions } {
  if (trackerOrOptions instanceof EscalationTracker) {
    return { trackerOverride: trackerOrOptions, options: maybeOptions ?? {} };
  }
  return { options: trackerOrOptions ?? {} };
}

function epicPromptOption(options: PipelineOptions): { epicContext?: EpicPromptContext } {
  return options.epicContext ? { epicContext: options.epicContext } : {};
}

function formatEpicFixContext(options: PipelineOptions, issueNum: number): string {
  if (!options.epicContext) return '';
  return `\n\n${formatEpicPromptContext(options.epicContext)}\n\nUse the parent epic context to keep fixes scoped to issue #${issueNum} while preserving integration with sibling work.`;
}

function learningPathForCommit(worktreePath: string, learningFile: string): string | null {
  const relPath = relative(worktreePath, learningFile);
  if (!relPath || relPath.startsWith('..') || relPath.startsWith('/')) return null;
  if (!relPath.startsWith('.alpha-loop/learnings/')) return null;
  return relPath;
}

function parseGitStatusPaths(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const path = line.length > 3 ? line.slice(3) : line.trim();
      const renameTarget = path.includes(' -> ') ? path.split(' -> ').at(-1) : path;
      return renameTarget?.trim() ?? '';
    })
    .filter(Boolean);
}

function autoCommitDirtyWorktree(worktreePath: string, commitMessage: string): string[] {
  const statusResult = exec('git status --porcelain', { cwd: worktreePath });
  // The pause-request artifact is control-plane data, never work product — it
  // must not land in the branch or it would falsely pause later issues. Match
  // by basename so nested copies are excluded too.
  const paths = parseGitStatusPaths(statusResult.stdout)
    .filter((path) => basename(path) !== PAUSE_REQUEST_FILE);
  if (paths.length === 0) return [];

  log.warn(`Agent did not commit; auto-committing ${paths.length} files: ${paths.join(', ')}`);
  const addResult = exec(
    `git add -A -- ${shellQuote(`:(exclude)${PAUSE_REQUEST_FILE}`)} ${shellQuote(`:(exclude,glob)**/${PAUSE_REQUEST_FILE}`)} .`,
    { cwd: worktreePath },
  );
  if (addResult.exitCode !== 0) {
    log.warn(`Could not stage fallback auto-commit paths: ${addResult.stderr || addResult.stdout}`);
    return [];
  }
  const commitResult = exec(`git commit -m ${shellQuote(commitMessage)}`, { cwd: worktreePath });
  if (commitResult.exitCode !== 0) {
    log.warn(`Could not create fallback auto-commit: ${commitResult.stderr || commitResult.stdout}`);
    return [];
  }
  return paths;
}

function resolveIssueBaseCommit(worktreePath: string, baseRef: string): string {
  const mergeBase = exec(`git merge-base HEAD ${shellQuote(baseRef)}`, { cwd: worktreePath });
  if (mergeBase.exitCode === 0 && mergeBase.stdout.trim()) {
    return mergeBase.stdout.trim();
  }
  const head = exec('git rev-parse HEAD', { cwd: worktreePath });
  return head.exitCode === 0 ? head.stdout.trim() : '';
}

function changedFilesSince(worktreePath: string, baseCommit: string): string[] {
  if (!baseCommit) return [];
  const result = exec(`git diff --name-only ${shellQuote(baseCommit)}...HEAD`, { cwd: worktreePath });
  return result.exitCode === 0 ? parseDiffNameOnly(result.stdout) : [];
}

type TestInvocation = {
  command: string;
  options?: TestRunOptions;
};

function resolvePipelineTestInvocation(
  worktreePath: string,
  baseCommit: string,
  config: Config,
): TestInvocation {
  if (!isChangedTestScopeEnabled(config)) {
    return { command: config.testCommand };
  }
  const options = { changedFiles: changedFilesSince(worktreePath, baseCommit) };
  return {
    command: resolveTestCommand(config, options).command,
    options,
  };
}

function runPipelineTests(
  worktreePath: string,
  config: Config,
  logFile: string,
  invocation: TestInvocation,
) {
  return invocation.options
    ? runTests(worktreePath, config, logFile, invocation.options)
    : runTests(worktreePath, config, logFile);
}

function commitLearningFiles(worktreePath: string, learningFiles: Array<string | null>, message: string): void {
  const paths = Array.from(new Set(
    learningFiles
      .filter((file): file is string => Boolean(file))
      .map((file) => learningPathForCommit(worktreePath, file))
      .filter((file): file is string => Boolean(file)),
  ));

  if (paths.length === 0) return;

  const pathspecs = paths.map((path) => shellQuote(path)).join(' ');
  const addResult = exec(`git add -- ${pathspecs}`, { cwd: worktreePath });
  if (addResult.exitCode !== 0) {
    log.warn(`Could not stage learning artifact(s): ${addResult.stderr || addResult.stdout}`);
    return;
  }

  const stagedResult = exec(`git diff --cached --name-only -- ${pathspecs}`, { cwd: worktreePath });
  if (stagedResult.exitCode !== 0) {
    log.warn(`Could not inspect staged learning artifact(s): ${stagedResult.stderr || stagedResult.stdout}`);
    return;
  }

  const stagedPaths = stagedResult.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => paths.includes(line));
  if (stagedPaths.length === 0) return;

  const commitResult = exec(
    `git commit -m ${shellQuote(message)} -- ${stagedPaths.map((path) => shellQuote(path)).join(' ')}`,
    { cwd: worktreePath },
  );
  if (commitResult.exitCode !== 0) {
    log.warn(`Could not commit learning artifact(s): ${commitResult.stderr || commitResult.stdout}`);
    return;
  }

  log.success(`Committed ${stagedPaths.length} learning artifact(s)`);
}

/** Per-issue context for the escalation wrapper. */
type StageContext = {
  stage: RoutingStageName;
  issueNum: number;
  turnIndex: number;
  session: SessionContext;
  tracker: EscalationTracker;
  events: EscalationEvent[];
  /** Populated by spawnStageAgent so callers can record telemetry with endpoint info. */
  endpointName?: string;
  endpointType?: RoutingEndpointType;
  profile?: string;
};

/**
 * Build a StageTelemetry entry from the agent result and append it to the
 * run's stages.jsonl file. Called alongside each stepCosts.push site so that
 * every stage invocation — not just the top-level session — emits telemetry.
 */
function recordStageTelemetry(
  session: SessionContext,
  issueNum: number,
  stage: string,
  agentResult: AgentResult,
  config: Config,
  ctx?: Pick<StageContext, 'endpointName' | 'endpointType' | 'profile'>,
): void {
  try {
    const entry = buildStageTelemetry(agentResult, stage, config, {
      endpoint: ctx?.endpointName,
      endpointType: ctx?.endpointType,
      profile: ctx?.profile,
      issueNum,
    });
    writeStageTelemetry(runDir(session.name), entry);
  } catch {
    /* telemetry is best-effort */
  }
}

/**
 * Invoke an agent with retry-with-escalation and the rolling-rate guardrail.
 *
 * Resolves the stage's routing (model + endpoint), runs the agent once, and
 * if the output contains two or more classified tool-call errors escalates
 * the turn to the configured fallback model. Escalation is scoped to the
 * current turn: the caller's next invocation reverts to the primary model.
 *
 * Also honors the guardrail — when the stage is pinned to fallback because
 * the recent error rate exceeded the threshold, the primary is skipped
 * entirely and the fallback runs up-front.
 */
async function spawnStageAgent(
  options: AgentOptions,
  config: Config,
  ctx: StageContext,
): Promise<AgentResult> {
  const policy = getFallbackPolicy(config);
  const primary = resolveRoutingStage(config, ctx.stage);
  const primaryModel = primary?.model ?? options.model;
  const primaryEndpoint = primary?.endpoint;
  const primaryEnv = primaryEndpoint ? buildEndpointEnv(primaryEndpoint, primaryModel) : undefined;

  // Expose endpoint info back to the caller so it can tag telemetry.
  const primaryEndpointName = config.routing?.stages?.[ctx.stage]?.endpoint;
  ctx.endpointName = primaryEndpointName ?? 'default';
  ctx.endpointType = primaryEndpoint?.type;
  ctx.profile = selectRoutingProfile(config, ctx.issueNum);

  const hasEscalateTarget = policy?.escalate_to !== undefined;
  const escalateTo = policy?.escalate_to;
  const escalateEndpoint = escalateTo
    ? config.routing?.endpoints?.[escalateTo.endpoint]
    : undefined;
  const escalateEnv = escalateTo && escalateEndpoint
    ? buildEndpointEnv(escalateEndpoint, escalateTo.model)
    : undefined;

  const nowIso = () => new Date().toISOString();
  const recordEvent = (event: EscalationEvent) => {
    ctx.events.push(event);
    try {
      appendEscalationEventToTrace(runDir(ctx.session.name), event);
    } catch { /* non-fatal */ }
  };

  // Guardrail: stage pinned to fallback — use fallback up-front.
  const reverted = policy?.on_tool_error === 'escalate'
    && hasEscalateTarget
    && ctx.tracker.isStageReverted(ctx.stage);

  if (reverted && escalateTo) {
    recordEvent({
      type: 'stage_revert_active',
      stage: ctx.stage,
      from_model: primaryModel,
      to_model: escalateTo.model,
      reason: 'rolling_error_rate_above_threshold',
      turn_index: ctx.turnIndex,
      issue: ctx.issueNum,
      ts: nowIso(),
    });
    ctx.endpointName = escalateTo.endpoint;
    ctx.endpointType = escalateEndpoint?.type;
    const result = await spawnAgent({
      ...options,
      model: escalateTo.model,
      env: escalateEnv,
    });
    ctx.tracker.recordTurn({
      stage: ctx.stage,
      errored: classifyToolError(result.output) !== null,
      escalated: true,
      windowSize: policy.escalation_window_issues,
    });
    return result;
  }

  // Normal primary invocation.
  const firstResult = await spawnAgent({
    ...options,
    model: primaryModel,
    env: primaryEnv,
  });

  const classified = classifyToolErrors(firstResult.output);
  const errored = classified.length > 0;
  let escalated = false;
  let finalResult = firstResult;

  if (
    policy?.on_tool_error === 'escalate'
    && hasEscalateTarget
    && escalateTo
    && classified.length >= 2
  ) {
    const last = classified[classified.length - 1];
    recordEvent({
      type: 'escalation',
      stage: ctx.stage,
      from_model: primaryModel,
      to_model: escalateTo.model,
      reason: last.kind,
      turn_index: ctx.turnIndex,
      issue: ctx.issueNum,
      ts: nowIso(),
    });
    ctx.endpointName = escalateTo.endpoint;
    ctx.endpointType = escalateEndpoint?.type;
    finalResult = await spawnAgent({
      ...options,
      model: escalateTo.model,
      env: escalateEnv,
    });
    escalated = true;
  }

  if (policy) {
    ctx.tracker.recordTurn({
      stage: ctx.stage,
      errored,
      escalated,
      windowSize: policy.escalation_window_issues,
    });
    if (ctx.tracker.maybeTriggerRevert(ctx.stage, policy)) {
      const untilMs = ctx.tracker.revertUntil(ctx.stage) ?? 0;
      recordEvent({
        type: 'stage_revert',
        stage: ctx.stage,
        from_model: primaryModel,
        to_model: escalateTo?.model ?? primaryModel,
        reason: `rolling_error_rate_above_${policy.escalation_error_threshold}`,
        turn_index: ctx.turnIndex,
        issue: ctx.issueNum,
        ts: nowIso(),
      });
      recordEvent({
        type: 'needs_human_input',
        stage: ctx.stage,
        from_model: primaryModel,
        to_model: escalateTo?.model ?? primaryModel,
        reason: `stage_pinned_to_fallback_until_${new Date(untilMs).toISOString()}`,
        turn_index: ctx.turnIndex,
        issue: ctx.issueNum,
        ts: nowIso(),
      });
    }
  }

  return finalResult;
}

/**
 * Process a single issue through the full pipeline.
 * Steps: status → worktree → plan → implement → test+retry → verify+retry →
 *        review → PR → learnings → update → auto-merge → cleanup
 */
export async function processIssue(
  issueNum: number,
  title: string,
  body: string,
  config: Config,
  session: SessionContext,
  trackerOrOptions?: EscalationTracker | PipelineOptions,
  maybeOptions?: PipelineOptions,
): Promise<PipelineResult> {
  const startTime = Date.now();
  const projectDir = process.cwd();
  const stepCosts: StepCost[] = [];
  const stepsCompleted: string[] = [];
  const escalationEvents: EscalationEvent[] = [];
  let currentStep = 'status';
  const { trackerOverride, options: pipelineOptions } = resolvePipelineOptions(trackerOrOptions, maybeOptions);
  throwIfPipelineAborted(pipelineOptions.signal);
  const tracker = trackerOverride ?? new EscalationTracker({
    statePath: defaultEscalationStatePath(projectDir),
  });
  const epicOption = epicPromptOption(pipelineOptions);
  const quickWorktree = pipelineOptions.quickWorktree;
  const resumeStage = pipelineOptions.resumeStage;
  const resumeContext = pipelineOptions.resumeContext?.trim();
  const resumeVerificationOnly = resumeStage === 'verification';
  let turnCounter = 0;
  const stageCtx = (stage: RoutingStageName): StageContext => ({
    stage,
    issueNum,
    turnIndex: ++turnCounter,
    session,
    tracker,
    events: escalationEvents,
  });
  let autoCommittedPaths: string[] = [];
  let webAppProfile: WebAppProfile | null = null;
  let webAppSummary: WebAppVerificationSummary | null = null;
  let webAppPreview: WebAppPreviewResolution | null = null;
  let webAppQaChecklist: string[] = [];

  // Setup logging
  if (!config.dryRun) {
    mkdirSync(session.logsDir, { recursive: true });
  }
  const logFile = join(session.logsDir, `issue-${issueNum}.log`);

  log.step(`Processing Issue #${issueNum}: ${title}`);
  session.currentIssueNum = issueNum;
  recordSessionLogFile(session, logFile);
  recordSessionIssue(session, issueNum, {
    title,
    status: 'running',
    stage: 'status',
    labels: ['in-progress'],
  });

  // --- Step 1: Update status ---
  currentStep = 'status';
  recordSessionStage(session, 'status', {
    currentIssue: { issueNum, title },
  });
  log.step('Step 1: Updating issue status');
  if (!config.dryRun) {
    if (!updateProjectStatus(config.repo, config.project, config.repoOwner, issueNum, 'In progress')) {
      log.warn(`Could not update project status for issue #${issueNum} to In progress`);
    }
    if (!labelIssue(config.repo, issueNum, 'in-progress', config.labelReady)) {
      log.error(`Could not move issue #${issueNum} to in-progress; aborting before implementation`);
      recordSessionIssue(session, issueNum, { status: 'failure', stage: 'status', failureReason: 'permanent' });
      return failureResult(issueNum, title, startTime, 'permanent');
    }
    if (!assignIssue(config.repo, issueNum, '@me')) {
      log.warn(`Issue #${issueNum} moved to in-progress but could not be assigned`);
    }
  } else {
    log.dry('Would update issue status to in-progress');
  }

  // --- Step 2: Setup worktree ---
  currentStep = 'worktree';
  recordSessionStage(session, 'worktree');
  log.step('Step 2: Setting up worktree');
  let worktreePath: string;
  let worktreeBranch: string;
  let worktreeResumed = false;

  const configuredSetupCommand = config.webApp?.setupCommand || config.setupCommand;
  const setupCommands = quickWorktree ? [] : [
    ...(!config.skipInstall ? ['pnpm install --frozen-lockfile', 'pnpm install'] : []),
    ...(configuredSetupCommand ? [configuredSetupCommand] : []),
    ...(config.webApp?.buildCommand ? [config.webApp.buildCommand] : []),
    ...(config.webApp?.testCommand ? [config.webApp.testCommand] : []),
    ...(config.webApp?.devCommand ? [config.webApp.devCommand] : []),
    ...(config.webApp?.smokeTest ? [config.webApp.smokeTest] : []),
    ...(config.webApp?.preview.command ? [config.webApp.preview.command] : []),
  ];
  for (const command of setupCommands) {
    const decision = evaluateCommandPolicy(config, command, { issueNum, title, stage: 'command' });
    if (!decisionAllowed(decision)) {
      return pauseSessionForAutomationPolicy({
        issueNum,
        title,
        config,
        session,
        decision,
        startTime,
        projectDir,
      });
    }
  }

  try {
    if (quickWorktree) {
      // Quick mode: all issues share one pre-created worktree — no per-issue
      // branch, install, or setup command.
      worktreePath = quickWorktree.path;
      worktreeBranch = quickWorktree.branch;
      log.info(`Quick mode: reusing shared worktree at ${worktreePath} (branch: ${worktreeBranch})`);
    } else {
      const wt = await setupWorktree({
        issueNum,
        allowDestructive: allowDestructiveWorktreeSetup(config, issueNum),
        checkDestructivePermission: () => allowDestructiveWorktreeSetup(config, issueNum),
        projectDir,
        baseBranch: config.baseBranch,
        sessionBranch: session.branch,
        autoMerge: config.autoMerge,
        skipInstall: config.skipInstall,
        setupCommand: configuredSetupCommand,
        savedBranch: pipelineOptions.savedWorktree?.branch,
        savedPath: pipelineOptions.savedWorktree?.path,
        dryRun: config.dryRun,
      });
      worktreePath = wt.path;
      worktreeBranch = wt.branch;
      worktreeResumed = wt.resumed;
    }
    recordSessionWorktree(session, {
      issueNum,
      title,
      path: worktreePath,
      branch: worktreeBranch,
      resumed: worktreeResumed,
    });
    webAppProfile = normalizeWebAppProfile(config, {
      worktree: worktreePath,
      sessionDir: session.resultsDir,
      issueNum,
    });
  } catch (err) {
    log.error(`Failed to set up worktree for issue #${issueNum}: ${err}`);
    recordSessionError(session, {
      issueNum,
      stage: 'worktree',
      message: err instanceof Error ? err.message : String(err),
    });
    if (!config.dryRun) {
      // Re-queue instead of marking failed — this is a setup issue, not an implementation failure
      requeueIssue(config, issueNum);
    }
    return failureResult(issueNum, title, startTime, 'transient');
  }

  const issueBaseRef = config.autoMerge && session.branch !== config.baseBranch
    ? session.branch
    : `origin/${config.baseBranch}`;
  const issueBaseCommit = isChangedTestScopeEnabled(config) && !config.dryRun && !quickWorktree
    ? resolveIssueBaseCommit(worktreePath, issueBaseRef)
    : '';

  const writeRecoverableCrashMarker = (err: unknown, step = currentStep): void => {
    if (config.dryRun) return;
    let commitCount = 0;
    try {
      commitCount = worktreeHasCommits(worktreePath);
    } catch {
      commitCount = 0;
    }
    if (commitCount <= 0) return;

    try {
      writeCrashMarker(session, {
        issueNum,
        step,
        branch: worktreeBranch,
        hasCommits: true,
        error: err instanceof Error ? err.message : String(err),
        recoverable: true,
      });
    } catch (markerErr) {
      log.warn(`Could not write crash marker for #${issueNum}: ${markerErr instanceof Error ? markerErr.message : markerErr}`);
    }
  };

  type PauseSessionPartial = Partial<Pick<PauseSessionInput, 'testsPassing' | 'verifyPassing' | 'verifySkipped' | 'filesChanged' | 'prUrl'>>;

  // Enforce cost/runtime budgets *between* stages, not just once at the very end.
  // The end-of-pipeline cost gate still runs, but checking here stops a runaway
  // agent from burning through every remaining stage before the cap is noticed.
  const pauseIfOverBudget = async (partial: PauseSessionPartial = {}): Promise<PipelineResult | null> => {
    if (config.dryRun) return null;
    const issueCostUsd = sumStepCosts(stepCosts);
    const costDecision = evaluateCostPolicy(config, { issueNum, title, issueCostUsd, sessionCostUsd: issueCostUsd });
    const runtimeDecision = evaluateRuntimePolicy(config, Date.now() - startTime);
    const blocked = !decisionAllowed(costDecision)
      ? costDecision
      : (!decisionAllowed(runtimeDecision) ? runtimeDecision : null);
    if (!blocked) return null;
    return pauseSessionForAutomationPolicy({
      issueNum,
      title,
      config,
      session,
      decision: blocked,
      startTime,
      projectDir,
      worktreePath,
      worktreeBranch,
      ...partial,
    });
  };

  const pauseIfRequested = async (
    stage: string,
    partial: PauseSessionPartial = {},
  ): Promise<PipelineResult | null> => {
    if (config.dryRun) return null;
    const overBudget = await pauseIfOverBudget(partial);
    if (overBudget) return overBudget;
    const request = readPauseRequest(worktreePath, session, issueNum, stage);
    if (!request) return null;
    return pauseSessionForRequest({
      issueNum,
      title,
      config,
      session,
      request,
      startTime,
      projectDir,
      worktreePath,
      worktreeBranch,
      ...partial,
    });
  };

  const stopForAgentUnavailable = async (
    failure: AgentFailure,
    stage: 'plan' | 'implement' | 'test' | 'review' | 'verify',
  ): Promise<PipelineResult> => {
    log.error(`Agent unavailable during ${stage} for #${issueNum}: ${failure.diagnostic}`);
    try {
      requeueIssue(config, issueNum);
    } catch (err) {
      log.warn(`Could not fully re-queue issue #${issueNum} after agent failure: ${err instanceof Error ? err.message : err}`);
    }
    if (!quickWorktree) {
      try {
        const cleanup = await cleanupWorktree({
          issueNum,
          projectDir,
          autoCleanup: config.autoCleanup,
          preserveIfCommits: true,
          worktreePath,
        });
        recordSessionCleanup(session, {
          status: cleanup.status,
          worktreePath: cleanup.path,
          reason: cleanup.reason,
          at: new Date().toISOString(),
        });
      } catch (err) {
        log.warn(`Could not clean up issue #${issueNum} after agent failure: ${err instanceof Error ? err.message : err}`);
      }
    }
    try {
      recordSessionIssue(session, issueNum, {
        status: 'failure',
        stage,
        failureReason: 'agent-unavailable',
      });
    } catch (err) {
      log.warn(`Could not record agent failure for issue #${issueNum}: ${err instanceof Error ? err.message : err}`);
    }
    return failureResult(issueNum, title, startTime, 'agent-unavailable', failure);
  };

  try {
  // --- Step 3: Plan (structured JSON — controls test/verify steps) ---
  currentStep = 'plan';
  recordSessionStage(session, 'plan');
  log.step('Step 3: Planning');
  let priorInstantAgentFailure: AgentFailure | undefined;
  let plan: IssuePlan = resumeVerificationOnly
    ? {
        ...DEFAULT_PLAN,
        summary: 'Resume verification after human feedback',
        implementation: 'No implementation requested by the resume classification; verify the saved branch and update the existing PR.',
        testing: { needed: true, reason: 'Resumed QA approval still requires test confirmation.' },
        verification: {
          needed: true,
          instructions: resumeContext
            ? `Use the resume context and prior QA checklist while verifying the existing implementation.\n\n${resumeContext}`
            : 'Verify the existing implementation after human QA approval.',
          reason: 'Human feedback approved QA or requested verification without implementation changes.',
        },
        qa: { needed: false, checklist: [], reason: 'Resume path is consuming QA feedback, not requesting new QA yet.' },
      }
    : DEFAULT_PLAN;
  // Write plan inside the worktree (agents sandbox to their CWD), then move to sessions dir
  const planFileInWorktree = join(worktreePath, `plan-issue-${issueNum}.json`);
  const planFileInSession = join(session.logsDir, `plan-issue-${issueNum}.json`);
  if (resumeVerificationOnly) {
    log.info('Planning skipped: resume classified this feedback as verification-only');
    stepsCompleted.push('plan-skipped');
  } else if (!config.dryRun) {
    try {
      const planPrompt = buildIssuePlanPrompt({
        issueNum,
        title,
        body,
        ...epicOption,
      });

      // Trace the plan prompt
      tracePrompt(session, issueNum, 'plan', planPrompt);

      const planCtx = stageCtx('plan');
      const planResult = await spawnStageAgent({
        ...agentForStep(config, 'plan'),
        signal: pipelineOptions.signal,
        prompt: planPrompt,
        cwd: worktreePath,
        logFile: join(session.logsDir, `issue-${issueNum}-plan.log`),
        verbose: config.verbose,
        timeout: config.agentTimeout * 1000,
      }, config, planCtx);
      throwIfPipelineAborted(pipelineOptions.signal);

      // Trace the plan output and costs
      traceOutput(session, issueNum, 'plan', planResult.output);
      stepCosts.push(buildStepCost('plan', issueNum, planResult, config));
      recordStageTelemetry(session, issueNum, 'plan', planResult, config, planCtx);

      const planAgentFailure = unavailableAgentFailure(planResult);
      if (planAgentFailure) {
        return stopForAgentUnavailable(planAgentFailure, 'plan');
      }

      // Detect transient errors (usage limits) during planning
      if (planResult.exitCode !== 0 && isTransientError(planResult.output)) {
        log.warn(`Agent hit a transient error during planning for #${issueNum} — re-queuing`);
        requeueIssue(config, issueNum);
        if (!quickWorktree) {
          const cleanup = await cleanupWorktree({ issueNum, projectDir, autoCleanup: config.autoCleanup, worktreePath });
          recordSessionCleanup(session, {
            status: cleanup.status,
            worktreePath: cleanup.path,
            reason: cleanup.reason,
            at: new Date().toISOString(),
          });
        }
        recordSessionIssue(session, issueNum, { status: 'failure', stage: 'plan', failureReason: 'transient' });
        return failureResult(issueNum, title, startTime, 'transient');
      }
      if (planResult.exitCode !== 0) {
        priorInstantAgentFailure = agentFailureForResult(planResult);
      }

      const pauseResult = await pauseIfRequested('plan');
      if (pauseResult) return pauseResult;

      plan = readPlan(planFileInWorktree);
      stepsCompleted.push('plan');
      if (plan.summary) {
        // Move plan from worktree to sessions dir for inspection, clean up worktree
        moveToSessionLogs(planFileInWorktree, planFileInSession);
        log.success(`Plan: ${plan.summary} | Tests: ${plan.testing.needed ? 'yes' : 'skip'} | Verify: ${plan.verification.needed ? 'yes' : 'skip'}`);
      } else {
        log.warn('Planning agent did not write plan file, using defaults (run all tests, skip verify)');
      }
    } catch (err) {
      throwIfPipelineAborted(pipelineOptions.signal);
      log.warn('Planning stage failed, using defaults');
    }
  } else {
    log.dry('Would run planning agent');
  }

  if (webAppProfile && !config.skipVerify) {
    plan = {
      ...plan,
      verification: {
        needed: true,
        reason: plan.verification.needed
          ? plan.verification.reason
          : 'Web/app profile configured; browser verification and screenshots are required.',
        instructions: plan.verification.instructions,
        method: 'playwright',
      },
    };
  }

  // --- Step 3b: Fetch issue comments for full context ---
  currentStep = 'context';
  recordSessionStage(session, 'context');
  let issueComments: Comment[] = [];
  if (!config.dryRun) {
    issueComments = getIssueComments(config.repo, issueNum);
    if (issueComments.length > 0) {
      log.info(`Loaded ${issueComments.length} comment(s) from issue #${issueNum}`);
    }
  }

  // --- Step 4: Implement ---
  currentStep = 'implement';
  recordSessionStage(session, 'implement');
  log.step('Step 4: Implementing');
  const implementResumeContext = [
    worktreeResumed
      ? [
          '**Recovered worktree:** this branch contains work from a previous session.',
          'Run `git log --oneline -10` to see what has already been done.',
          'Do not redo committed work; build on top of existing progress.',
        ].join('\n')
      : '',
    resumeContext ?? '',
  ].filter(Boolean).join('\n\n');

  if (resumeVerificationOnly) {
    log.info('Implementation skipped: human feedback was classified as approval/verification-only');
    stepsCompleted.push('implement-skipped');
  } else if (!config.dryRun) {
    // Load vision and project context
    const visionContext = loadFileIfExists(join(projectDir, '.alpha-loop', 'vision.md'));
    const projectContext = loadFileIfExists(join(projectDir, '.alpha-loop', 'context.md'));
    const previousResult = getPreviousResult(session);
    const learningContext = getLearningContext(join(projectDir, '.alpha-loop', 'learnings'));

    const implementPrompt = buildImplementPrompt({
      issueNum,
      title,
      body,
      labels: pipelineOptions.issueLabels,
      comments: issueComments.length > 0 ? issueComments : undefined,
      planContent: plan.implementation || undefined,
      ...epicOption,
      visionContext: visionContext ?? undefined,
      projectContext: projectContext ?? undefined,
      previousResult: previousResult ?? undefined,
      learningContext: learningContext || undefined,
      resumeContext: implementResumeContext || undefined,
    });

    // Trace the implement prompt
    tracePrompt(session, issueNum, 'implement', implementPrompt);

    const implCtx = stageCtx('build');
    const implResult = await spawnStageAgent({
      ...agentForStep(config, 'implement'),
      signal: pipelineOptions.signal,
      prompt: implementPrompt,
      cwd: worktreePath,

      logFile: join(session.logsDir, `issue-${issueNum}-implement.log`),
      verbose: config.verbose,
      timeout: config.agentTimeout * 1000,
    }, config, implCtx);
    throwIfPipelineAborted(pipelineOptions.signal);

    // Trace the implement output and costs
    traceOutput(session, issueNum, 'implement', implResult.output);
    stepCosts.push(buildStepCost('implement', issueNum, implResult, config));
    recordStageTelemetry(session, issueNum, 'implement', implResult, config, implCtx);

    const classifiedImplementationFailure = agentFailureForResult(implResult);
    const implementationAgentFailure = unavailableAgentFailure(implResult)
      ?? matchingInstantAgentFailure(priorInstantAgentFailure, classifiedImplementationFailure);

    // Commit any work the agent left uncommitted BEFORE honoring pause
    // requests or failure handling. A sandboxed agent that cannot write the
    // parent repo's git metadata (linked worktrees keep their index under the
    // main .git dir) finishes its work, fails to commit, and pauses — the
    // pipeline owns the fallback commit so completed work is never stranded.
    if (implResult.exitCode === 0) {
      autoCommittedPaths = autoCommitDirtyWorktree(
        worktreePath,
        conventionalTitle(
          { title, labels: pipelineOptions.issueLabels },
          `(closes #${issueNum})`,
        ),
      );
    } else if (!implementationAgentFailure && !isTransientError(implResult.output)) {
      // Permanent failures keep a wip commit so the worktree is preserved for
      // recovery. Transient failures (rate limits) are re-queued for a fresh
      // retry — a wip commit here would pin the worktree via preserveIfCommits
      // and carry half-finished work onto the branch the retry reuses.
      autoCommitDirtyWorktree(
        worktreePath,
        `wip: partial implementation of #${issueNum} (agent timed out or failed)`,
      );
    }

    const pauseResult = await pauseIfRequested('implement');
    if (pauseResult) return pauseResult;

    if (implResult.exitCode !== 0) {
      if (implementationAgentFailure) {
        return stopForAgentUnavailable(implementationAgentFailure, 'implement');
      }
      if (isTransientError(implResult.output)) {
        log.warn(`Agent hit a transient error during implementation for #${issueNum} — re-queuing`);
        requeueIssue(config, issueNum);
        if (!quickWorktree) {
          const cleanup = await cleanupWorktree({ issueNum, projectDir, autoCleanup: config.autoCleanup, preserveIfCommits: true, worktreePath });
          recordSessionCleanup(session, {
            status: cleanup.status,
            worktreePath: cleanup.path,
            reason: cleanup.reason,
            at: new Date().toISOString(),
          });
        }
        recordSessionIssue(session, issueNum, { status: 'failure', stage: 'implement', failureReason: 'transient' });
        return failureResult(issueNum, title, startTime, 'transient');
      }
      log.error(`Implementation failed for issue #${issueNum}`);
      if (!labelIssue(config.repo, issueNum, 'failed', 'in-progress')) {
        log.error(`Implementation failed and issue #${issueNum} could not be labeled failed`);
      }
      commentIssue(config.repo, issueNum, 'Agent loop failed during implementation. See logs for details.');
      writeRecoverableCrashMarker(new Error('Implementation failed after writing commits'), 'implement');
      if (!quickWorktree) {
        const cleanup = await cleanupWorktree({ issueNum, projectDir, autoCleanup: config.autoCleanup, preserveIfCommits: true, worktreePath });
        recordSessionCleanup(session, {
          status: cleanup.status,
          worktreePath: cleanup.path,
          reason: cleanup.reason,
          at: new Date().toISOString(),
        });
      }
      recordSessionIssue(session, issueNum, { status: 'failure', stage: 'implement', failureReason: 'permanent' });
      return failureResult(issueNum, title, startTime, 'permanent', classifiedImplementationFailure);
    }

    stepsCompleted.push('implement');

    // Capture implement diff
    try {
      const implDiff = exec(`git diff "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
      if (implDiff.stdout) traceDiff(session.name, issueNum, 'implement', implDiff.stdout);
    } catch { /* non-fatal */ }

    const diffNameResult = exec(`git diff --name-only "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
    const diffDecision = evaluateDiffPolicy(config, parseDiffNameOnly(diffNameResult.stdout), {
      issueNum,
      title,
      stage: 'diff',
    });
    if (!decisionAllowed(diffDecision)) {
      return pauseSessionForAutomationPolicy({
        issueNum,
        title,
        config,
        session,
        decision: diffDecision,
        startTime,
        projectDir,
        worktreePath,
        worktreeBranch,
        testsPassing: false,
        verifyPassing: false,
        verifySkipped: true,
      });
    }
  } else {
    log.dry('Would run implementation agent');
  }

  // --- Step 5: Test + retry loop ---
  currentStep = 'test';
  recordSessionStage(session, 'test');
  log.step('Step 5: Running tests');
  let testOutput = '';
  let testsPassing = false;
  let testRetries = 0;
  const testConfig = webAppProfile?.testCommand
    ? { ...config, testCommand: webAppProfile.testCommand }
    : config;

  if (quickWorktree) {
    log.info('Quick mode: tests deferred to end-of-run pass');
    testsPassing = true;
    testOutput = 'Quick mode: tests deferred to end-of-run pass';
  } else if (!plan.testing.needed) {
    log.info(`Tests skipped by plan: ${plan.testing.reason}`);
    testsPassing = true;
    testOutput = `Tests skipped by plan: ${plan.testing.reason}`;
  }

  for (let attempt = 1; testsPassing ? false : attempt <= config.maxTestRetries; attempt++) {
    log.info(`Test attempt ${attempt} of ${config.maxTestRetries}`);

    const testInvocation = resolvePipelineTestInvocation(worktreePath, issueBaseCommit, testConfig);
    const commandDecision = evaluateCommandPolicy(config, testInvocation.command, { issueNum, title, stage: 'command' });
    if (!decisionAllowed(commandDecision)) {
      return pauseSessionForAutomationPolicy({
        issueNum,
        title,
        config,
        session,
        decision: commandDecision,
        startTime,
        projectDir,
        worktreePath,
        worktreeBranch,
        testsPassing: false,
        verifyPassing: false,
        verifySkipped: true,
      });
    }

    const testResult = runPipelineTests(worktreePath, testConfig, logFile, testInvocation);
    testOutput = testResult.output;

    // Trace test output
    if (!config.dryRun) {
      traceTest(session.name, issueNum, attempt, testOutput);
    }

    if (testResult.passed) {
      testsPassing = true;
      stepsCompleted.push('test');
      log.success(`All tests passed on attempt ${attempt}`);
      break;
    }

    if (attempt < config.maxTestRetries) {
      testRetries++;
      log.warn(`Tests failed on attempt ${attempt}, invoking agent to fix...`);
      if (!config.dryRun) {
        const fixPrompt = `Tests are failing for issue #${issueNum} (attempt ${attempt} of ${config.maxTestRetries}). Fix the failing tests.\n\nTest output:\n${testOutput}\n\nInstructions:\n1. Read the failing test output carefully and identify the ROOT CAUSE\n2. Fix ONLY code related to issue #${issueNum} — do NOT modify test infrastructure, build scripts, or unrelated files\n3. If tests fail due to environment issues (missing venv, wrong port, missing deps), fix only YOUR code — do NOT rewrite the test runner or package.json scripts\n4. Run the tests again to verify\n5. Commit your fixes with a DESCRIPTIVE message that explains WHAT you fixed and WHY it failed.\n   Format: fix(#${issueNum}): <what you changed> — <why it was failing>\n   Example: fix(#${issueNum}): use port 5435 for postgres — default 5432 conflicts with host service\n   DO NOT use generic messages like "fix: resolve test failures"`;

        // Trace fix prompt
        tracePrompt(session, issueNum, `fix-${attempt}`, fixPrompt);

        const fixCtx = stageCtx('test_write');
        const fixResult = await spawnStageAgent({
          ...agentForStep(config, 'test_fix'),
          signal: pipelineOptions.signal,
          prompt: fixPrompt,
          cwd: worktreePath,
          resume: true,
          logFile: join(session.logsDir, `issue-${issueNum}-fix-${attempt}.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
          resultGraceMs: RESUMED_FIX_RESULT_GRACE_MS,
        }, config, fixCtx);
        throwIfPipelineAborted(pipelineOptions.signal);

        // Trace fix output and costs
        traceOutput(session, issueNum, `fix-${attempt}`, fixResult.output);
        stepCosts.push(buildStepCost('test_fix', issueNum, fixResult, config));
        recordStageTelemetry(session, issueNum, 'test_fix', fixResult, config, fixCtx);
        const fixAgentFailure = unavailableAgentFailure(fixResult);
        if (fixAgentFailure) {
          return stopForAgentUnavailable(fixAgentFailure, 'test');
        }
        stepsCompleted.push(`fix-${attempt}`);

        // Auto-commit fixes before the pause check so sandboxed agents that
        // cannot commit never strand fix work uncommitted.
        autoCommitDirtyWorktree(worktreePath, `fix(#${issueNum}): resolve test failures (attempt ${attempt})`);

        const pauseResult = await pauseIfRequested(`test-fix-${attempt}`, {
          testsPassing: false,
          verifyPassing: false,
          verifySkipped: true,
        });
        if (pauseResult) return pauseResult;

        // Capture fix diff
        try {
          const fixDiffResult = exec(`git diff "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
          if (fixDiffResult.stdout) traceDiff(session.name, issueNum, `fix-${attempt}`, fixDiffResult.stdout);
        } catch { /* non-fatal */ }

        const diffNameResult = exec(`git diff --name-only "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
        const diffDecision = evaluateDiffPolicy(config, parseDiffNameOnly(diffNameResult.stdout), {
          issueNum,
          title,
          stage: 'diff',
        });
        if (!decisionAllowed(diffDecision)) {
          return pauseSessionForAutomationPolicy({
            issueNum,
            title,
            config,
            session,
            decision: diffDecision,
            startTime,
            projectDir,
            worktreePath,
            worktreeBranch,
            testsPassing: false,
            verifyPassing: false,
            verifySkipped: true,
          });
        }
      }
    } else {
      log.warn(`Tests still failing after ${config.maxTestRetries} attempts`);
      testOutput = `TESTS FAILED after ${config.maxTestRetries} fix attempts. Latest output:\n${testOutput}`;
    }
  }

  if (testsPassing && webAppProfile?.buildCommand && !config.dryRun && !quickWorktree) {
    log.step('Step 5b: Running web/app build');
    const commandDecision = evaluateCommandPolicy(config, webAppProfile.buildCommand, { issueNum, title, stage: 'command' });
    if (!decisionAllowed(commandDecision)) {
      return pauseSessionForAutomationPolicy({
        issueNum,
        title,
        config,
        session,
        decision: commandDecision,
        startTime,
        projectDir,
        worktreePath,
        worktreeBranch,
        testsPassing,
        verifyPassing: false,
        verifySkipped: true,
      });
    }
    const buildResult = exec(webAppProfile.buildCommand, { cwd: worktreePath, timeout: 300_000 });
    const buildOutput = [buildResult.stdout, buildResult.stderr].filter(Boolean).join('\n');
    traceTest(session.name, issueNum, 0, `--- Web/App Build (${webAppProfile.buildCommand}) ---\n${buildOutput}`);
    if (buildResult.exitCode === 0) {
      log.success('Web/app build passed');
      stepsCompleted.push('web-app-build');
    } else {
      testsPassing = false;
      testOutput = `${testOutput}\n\nWEB APP BUILD FAILED (${webAppProfile.buildCommand})\n${buildOutput}`.trim();
      log.warn(`Web/app build failed (exit ${buildResult.exitCode})`);
    }
  }

  // --- Step 6: Review gate (JSON-based) ---
  currentStep = 'review';
  recordSessionStage(session, 'review');
  log.step('Step 6: Code review');
  let reviewOutput = '';
  let reviewGate: GateResult = DEFAULT_GATE;

  if (quickWorktree) {
    log.info('Quick mode: code review deferred to end-of-run session review');
  } else if (config.skipReview) {
    log.info('Code review skipped');
  } else if (config.dryRun) {
    log.dry('Would run code review');
  } else {
    const reviewFileInWorktree = join(worktreePath, `review-issue-${issueNum}.json`);
    const reviewFileInSession = join(session.logsDir, `review-issue-${issueNum}.json`);

    for (let attempt = 1; attempt <= config.maxTestRetries; attempt++) {
      log.info(`Review attempt ${attempt} of ${config.maxTestRetries}`);

      try {
        const reviewPrompt = buildReviewPrompt({
          issueNum,
          title,
          body,
          comments: issueComments.length > 0 ? issueComments : undefined,
          baseBranch: config.baseBranch,
          ...epicOption,
          visionContext: loadFileIfExists(join(projectDir, '.alpha-loop', 'vision.md')) ?? undefined,
        });

        // Trace review prompt
        tracePrompt(session, issueNum, `review${attempt > 1 ? `-${attempt}` : ''}`, reviewPrompt);

        const reviewCtx = stageCtx('review');
        const reviewResult = await spawnStageAgent({
          ...agentForStep(config, 'review'),
          signal: pipelineOptions.signal,
          prompt: reviewPrompt,
          cwd: worktreePath,
          logFile: join(session.logsDir, `issue-${issueNum}-review${attempt > 1 ? `-${attempt}` : ''}.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
        }, config, reviewCtx);
        throwIfPipelineAborted(pipelineOptions.signal);

        // Trace review output and costs
        traceOutput(session, issueNum, `review${attempt > 1 ? `-${attempt}` : ''}`, reviewResult.output);
        stepCosts.push(buildStepCost('review', issueNum, reviewResult, config));
        recordStageTelemetry(session, issueNum, 'review', reviewResult, config, reviewCtx);

        const reviewAgentFailure = unavailableAgentFailure(reviewResult);
        if (reviewAgentFailure) {
          return stopForAgentUnavailable(reviewAgentFailure, 'review');
        }

        reviewOutput = reviewResult.output;
      } catch (err) {
        throwIfPipelineAborted(pipelineOptions.signal);
        log.warn('Code review failed, continuing without review');
        reviewOutput = 'Code review could not be completed';
        break;
      }

      const pauseResult = await pauseIfRequested(`review${attempt > 1 ? `-${attempt}` : ''}`, {
        testsPassing,
        verifyPassing: false,
        verifySkipped: true,
      });
      if (pauseResult) return pauseResult;

      // Read the gate JSON
      reviewGate = readGateResult(reviewFileInWorktree);
      moveToSessionLogs(reviewFileInWorktree, reviewFileInSession);

      if (reviewGate.passed) {
        stepsCompleted.push('review');
        log.success(`Review passed: ${reviewGate.summary || 'no issues found'}`);
        break;
      }

      // Review found unfixed issues — loop back to implementer
      const unfixedCount = reviewGate.findings.filter((f) => !f.fixed).length;
      log.warn(`Review found ${unfixedCount} unfixed issue(s), sending back to implementer...`);

      if (attempt < config.maxTestRetries) {
        const findings = formatGateFindings(reviewGate, 'Code Review');
        const fixPrompt = `The code review for issue #${issueNum} found problems that need to be fixed.\n\n${findings}${formatEpicFixContext(pipelineOptions, issueNum)}\n\nInstructions:\n1. Address each finding listed above\n2. Run tests to make sure nothing is broken\n3. Commit your fixes with: git commit -m "fix(#${issueNum}): address review findings"`;

        // Trace review-fix prompt
        tracePrompt(session, issueNum, `review-fix-${attempt}`, fixPrompt);

        const reviewFixCtx = stageCtx('build');
        const reviewFixResult = await spawnStageAgent({
          ...agentForStep(config, 'implement'),
          signal: pipelineOptions.signal,
          prompt: fixPrompt,
          cwd: worktreePath,
          resume: true,
          logFile: join(session.logsDir, `issue-${issueNum}-review-fix-${attempt}.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
          resultGraceMs: RESUMED_FIX_RESULT_GRACE_MS,
        }, config, reviewFixCtx);
        throwIfPipelineAborted(pipelineOptions.signal);

        // Trace review-fix output and costs
        traceOutput(session, issueNum, `review-fix-${attempt}`, reviewFixResult.output);
        stepCosts.push(buildStepCost('review', issueNum, reviewFixResult, config));
        recordStageTelemetry(session, issueNum, 'review_fix', reviewFixResult, config, reviewFixCtx);

        const reviewFixAgentFailure = unavailableAgentFailure(reviewFixResult);
        if (reviewFixAgentFailure) {
          return stopForAgentUnavailable(reviewFixAgentFailure, 'review');
        }

        // Auto-commit before the pause check so sandboxed agents that cannot
        // commit never strand review fixes uncommitted.
        autoCommitDirtyWorktree(worktreePath, `fix(#${issueNum}): address review findings (attempt ${attempt})`);

        const pauseResult = await pauseIfRequested(`review-fix-${attempt}`, {
          testsPassing,
          verifyPassing: false,
          verifySkipped: true,
        });
        if (pauseResult) return pauseResult;

        // Re-run tests before next review attempt
        const testInvocation = resolvePipelineTestInvocation(worktreePath, issueBaseCommit, testConfig);
        const commandDecision = evaluateCommandPolicy(config, testInvocation.command, { issueNum, title, stage: 'command' });
        if (!decisionAllowed(commandDecision)) {
          return pauseSessionForAutomationPolicy({
            issueNum,
            title,
            config,
            session,
            decision: commandDecision,
            startTime,
            projectDir,
            worktreePath,
            worktreeBranch,
            testsPassing,
            verifyPassing: false,
            verifySkipped: true,
          });
        }
        const retest = runPipelineTests(worktreePath, testConfig, logFile, testInvocation);
        if (!retest.passed) {
          log.warn('Tests failed after review fixes — will be caught in final status');
          testOutput = retest.output;
          testsPassing = false;
        }
      } else {
        log.warn(`Review still failing after ${config.maxTestRetries} attempts`);
      }
    }
  }

  if (!quickWorktree && !config.skipReview && !config.dryRun && !reviewGate.passed) {
    testsPassing = false;
    testOutput = `${testOutput}\n\nCODE REVIEW FAILED\n${reviewGate.summary}`.trim();
    log.warn('Code review did not produce a valid passing gate; blocking PR auto-merge');
  }

  // --- Step 7: Verify gate (JSON-based) ---
  currentStep = 'verify';
  recordSessionStage(session, 'verify');
  log.step('Step 7: Live verification');
  let verifyOutput = '';
  let verifyPassing = false;
  let verifySkipped = false;

  if (quickWorktree) {
    log.info('Quick mode: verification deferred to end-of-run pass');
    verifyPassing = true;
    verifySkipped = true;
    verifyOutput = 'Quick mode: verification deferred to end-of-run pass';
  } else if (!plan.verification.needed) {
    log.info(`Verification skipped by plan: ${plan.verification.reason}`);
    verifyPassing = true;
    verifySkipped = true;
    verifyOutput = `Verification skipped by plan: ${plan.verification.reason}`;
  }

  if (!verifySkipped && !config.dryRun) {
    const verifyFileInWorktree = join(worktreePath, `verify-issue-${issueNum}.json`);
    const verifyFileInSession = join(session.logsDir, `verify-issue-${issueNum}.json`);

    for (let attempt = 1; attempt <= config.maxTestRetries; attempt++) {
      log.info(`Verification attempt ${attempt} of ${config.maxTestRetries}`);

      const verificationCommands = (plan.verification.method ?? 'playwright') === 'playwright'
        ? (webAppProfile?.devCommand ? [webAppProfile.devCommand] : (config.devCommand ? [config.devCommand] : []))
        : (plan.verification.command ? [plan.verification.command] : []);
      for (const command of verificationCommands) {
        const commandDecision = evaluateCommandPolicy(config, command, { issueNum, title, stage: 'command' });
        if (!decisionAllowed(commandDecision)) {
          return pauseSessionForAutomationPolicy({
            issueNum,
            title,
            config,
            session,
            decision: commandDecision,
            startTime,
            projectDir,
            worktreePath,
            worktreeBranch,
            testsPassing,
            verifyPassing: false,
            verifySkipped: false,
          });
        }
      }

      const verifyResult = await runVerify({
        worktree: worktreePath,
        logFile,
        issueNum,
        title,
        body,
        config,
        sessionDir: session.resultsDir,
        verifyInstructions: plan.verification.instructions,
        verifyMethod: plan.verification.method,
        verifyCommand: plan.verification.command,
        resumeContext: resumeContext || undefined,
        webAppProfile,
        ...epicOption,
      });
      verifyOutput = verifyResult.output;
      const verifyAgentFailure = !verifyResult.passed && !verifyResult.skipped
        ? classifyAgentFailure(1, verifyResult.output, 0)
        : undefined;
      if (verifyAgentFailure?.kind === 'authentication') {
        return stopForAgentUnavailable(verifyAgentFailure, 'verify');
      }
      if (verifyResult.webApp) {
        webAppSummary = verifyResult.webApp;
        recordSessionWebAppArtifacts(session, {
          previewUrl: webAppSummary.previewUrl,
          devUrl: webAppSummary.devUrl,
          screenshots: webAppSummary.screenshots,
          browserResultPath: webAppSummary.browserResultPath,
          artifactPath: webAppSummary.artifactPath,
          consoleErrors: webAppSummary.consoleErrors,
          networkErrors: webAppSummary.networkErrors,
        });
      }

      // Trace verify output
      traceVerify(session.name, issueNum, attempt, verifyOutput);

      const pauseResult = await pauseIfRequested(`verify-${attempt}`, {
        testsPassing,
        verifyPassing: false,
        verifySkipped: false,
      });
      if (pauseResult) return pauseResult;

      if (verifyResult.skipped) {
        verifyPassing = true;
        verifySkipped = true;
        break;
      }

      // Read verify gate JSON (if the verify agent wrote one)
      const verifyGate = readGateResult(verifyFileInWorktree);
      moveToSessionLogs(verifyFileInWorktree, verifyFileInSession);

      // Use gate JSON if available, otherwise fall back to runVerify's pass/fail
      const passed = verifyGate !== DEFAULT_GATE ? verifyGate.passed : verifyResult.passed;

      if (passed) {
        verifyPassing = true;
        stepsCompleted.push('verify');
        log.success(`Verification passed on attempt ${attempt}`);
        break;
      }

      if (attempt < config.maxTestRetries) {
        const timedOut = verifyOutput.includes('[TIMEOUT]');
        if (timedOut) {
          log.warn(`Verification timed out on attempt ${attempt}, retrying...`);
        } else {
          log.warn(`Verification failed on attempt ${attempt}, sending back to implementer...`);

          // Use gate findings if available, otherwise use raw verify output
          const findings = verifyGate !== DEFAULT_GATE
            ? formatGateFindings(verifyGate, 'Verification')
            : `## Verification Findings (MUST FIX)\n\n${verifyOutput}`;

          const fixPrompt = `Live verification failed for issue #${issueNum} (attempt ${attempt} of ${config.maxTestRetries}).\n\n${findings}${formatEpicFixContext(pipelineOptions, issueNum)}\n\nInstructions:\n1. Read the verification findings and identify the ROOT CAUSE\n2. Fix ONLY code related to issue #${issueNum}\n3. Run tests to make sure nothing is broken\n4. Commit your fixes with: git commit -m "fix(#${issueNum}): address verification findings"`;

          // Trace verify-fix prompt
          tracePrompt(session, issueNum, `verify-fix-${attempt}`, fixPrompt);

          const verifyFixCtx = stageCtx('test_exec');
          const verifyFixResult = await spawnStageAgent({
            ...agentForStep(config, 'implement'),
            signal: pipelineOptions.signal,
            prompt: fixPrompt,
            cwd: worktreePath,
            resume: true,
            logFile: join(session.logsDir, `issue-${issueNum}-verify-fix-${attempt}.log`),
            verbose: config.verbose,
            timeout: config.agentTimeout * 1000,
            resultGraceMs: RESUMED_FIX_RESULT_GRACE_MS,
          }, config, verifyFixCtx);
          throwIfPipelineAborted(pipelineOptions.signal);

          // Trace verify-fix output and costs
          traceOutput(session, issueNum, `verify-fix-${attempt}`, verifyFixResult.output);
          stepCosts.push(buildStepCost('verify', issueNum, verifyFixResult, config));
          recordStageTelemetry(session, issueNum, 'verify_fix', verifyFixResult, config, verifyFixCtx);

          const verifyFixAgentFailure = unavailableAgentFailure(verifyFixResult);
          if (verifyFixAgentFailure) {
            return stopForAgentUnavailable(verifyFixAgentFailure, 'verify');
          }

          // Auto-commit before the pause check so sandboxed agents that
          // cannot commit never strand verification fixes uncommitted.
          autoCommitDirtyWorktree(worktreePath, `fix(#${issueNum}): address verification findings (attempt ${attempt})`);

          const pauseResult = await pauseIfRequested(`verify-fix-${attempt}`, {
            testsPassing,
            verifyPassing: false,
            verifySkipped: false,
          });
          if (pauseResult) return pauseResult;

          // Re-run tests before next verify attempt
          const testInvocation = resolvePipelineTestInvocation(worktreePath, issueBaseCommit, testConfig);
          const commandDecision = evaluateCommandPolicy(config, testInvocation.command, { issueNum, title, stage: 'command' });
          if (!decisionAllowed(commandDecision)) {
            return pauseSessionForAutomationPolicy({
              issueNum,
              title,
              config,
              session,
              decision: commandDecision,
              startTime,
              projectDir,
              worktreePath,
              worktreeBranch,
              testsPassing,
              verifyPassing: false,
              verifySkipped: false,
            });
          }
          const retest = runPipelineTests(worktreePath, testConfig, logFile, testInvocation);
          if (!retest.passed) {
            log.warn('Tests failed after verify fixes');
            testOutput = retest.output;
            testsPassing = false;
          }
        }
      } else {
        log.warn(`Verification still failing after ${config.maxTestRetries} attempts`);
      }
    }
  } else if (config.dryRun && !verifySkipped) {
    log.dry('Would run live verification');
    verifyPassing = true;
    verifySkipped = true;
  }

  // --- Step 7b: Smoke test (if configured) ---
  const smokeCommand = webAppProfile?.smokeTest || config.smokeTest;
  if (smokeCommand && !config.dryRun && !quickWorktree) {
    currentStep = 'smoke';
    recordSessionStage(session, 'smoke');
    log.step('Step 7b: Running smoke test');
    const commandDecision = evaluateCommandPolicy(config, smokeCommand, { issueNum, title, stage: 'command' });
    if (!decisionAllowed(commandDecision)) {
      return pauseSessionForAutomationPolicy({
        issueNum,
        title,
        config,
        session,
        decision: commandDecision,
        startTime,
        projectDir,
        worktreePath,
        worktreeBranch,
        testsPassing,
        verifyPassing,
        verifySkipped,
      });
    }
    const smokeResult = exec(smokeCommand, { cwd: worktreePath, timeout: 60_000 });
    if (smokeResult.exitCode === 0) {
      log.success('Smoke test passed');
    } else {
      log.warn(`Smoke test failed (exit ${smokeResult.exitCode}): ${smokeResult.stderr || smokeResult.stdout}`);
    }
  }

  if (webAppProfile && !config.dryRun) {
    if (webAppProfile.preview.command) {
      const commandDecision = evaluateCommandPolicy(config, webAppProfile.preview.command, { issueNum, title, stage: 'command' });
      if (!decisionAllowed(commandDecision)) {
        return pauseSessionForAutomationPolicy({
          issueNum,
          title,
          config,
          session,
          decision: commandDecision,
          startTime,
          projectDir,
          worktreePath,
          worktreeBranch,
          testsPassing,
          verifyPassing,
          verifySkipped,
        });
      }
    }
    webAppPreview = resolveWebAppPreviewUrl(webAppProfile, worktreePath);
    if (webAppPreview.error) {
      const level = webAppPreview.required ? log.warn : log.info;
      level(`Preview URL discovery: ${webAppPreview.error}`);
      if (webAppPreview.required) {
        verifyPassing = false;
        verifySkipped = false;
        verifyOutput = `${verifyOutput}\n\nPreview URL discovery failed: ${webAppPreview.error}`.trim();
      }
    }
    const previewUrl = webAppPreview.url ?? webAppSummary?.previewUrl ?? null;
    if (previewUrl && webAppSummary) {
      webAppSummary = { ...webAppSummary, previewUrl };
    }
    if (previewUrl || webAppSummary) {
      recordSessionWebAppArtifacts(session, {
        previewUrl,
        devUrl: webAppProfile.devUrl,
        screenshots: webAppSummary?.screenshots ?? [],
        browserResultPath: webAppSummary?.browserResultPath ?? null,
        artifactPath: webAppSummary?.artifactPath ?? null,
        consoleErrors: webAppSummary?.consoleErrors ?? [],
        networkErrors: webAppSummary?.networkErrors ?? [],
      });
    }
  }

  const duration = Math.round((Date.now() - startTime) / 1000);
  const issueCostUsd = sumStepCosts(stepCosts);
  const costDecision = evaluateCostPolicy(config, {
    issueNum,
    title,
    issueCostUsd,
    sessionCostUsd: issueCostUsd,
  });
  if (!decisionAllowed(costDecision)) {
    return pauseSessionForAutomationPolicy({
      issueNum,
      title,
      config,
      session,
      decision: costDecision,
      startTime,
      projectDir,
      worktreePath,
      worktreeBranch,
      testsPassing,
      verifyPassing,
      verifySkipped,
    });
  }

  // Get diff before writing learnings so the learning prompt analyzes only the implementation.
  let runDiff = '';
  if (!config.dryRun) {
    const diffResult = exec(`git diff "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
    runDiff = diffResult.stdout.slice(0, MAX_DIFF_CHARS);
    const diffNameResult = exec(`git diff --name-only "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
    const diffDecision = evaluateDiffPolicy(config, parseDiffNameOnly(diffNameResult.stdout), {
      issueNum,
      title,
      stage: 'diff',
    });
    if (!decisionAllowed(diffDecision)) {
      return pauseSessionForAutomationPolicy({
        issueNum,
        title,
        config,
        session,
        decision: diffDecision,
        startTime,
        projectDir,
        worktreePath,
        worktreeBranch,
        testsPassing,
        verifyPassing,
        verifySkipped,
      });
    }
  }

  // Format review gate for learnings
  const reviewForLearnings = reviewGate.findings.length > 0
    ? `Review: ${reviewGate.summary}\n${reviewGate.findings.map((f) => `- [${f.severity}] ${f.description} (${f.fixed ? 'fixed' : 'unfixed'})`).join('\n')}`
    : `Review: ${reviewGate.summary || 'passed'}`;

  const learningOptions = {
    issueNum,
    title,
    status: testsPassing ? 'success' : 'failure',
    retries: testRetries,
    duration,
    diff: runDiff,
    testOutput,
    reviewOutput: reviewForLearnings,
    verifyOutput,
    body,
    config,
    sessionLogsDir: session.logsDir,
    sessionName: session.name,
    onAgentResult: (result: AgentResult): void => {
      stepCosts.push(buildStepCost('learn', issueNum, result, config));
      persistStepCosts(session.name, `issue-${issueNum}`, stepCosts);
      recordStageTelemetry(session, issueNum, 'learn', result, config, {
        profile: selectRoutingProfile(config, issueNum),
      });
    },
    ...epicOption,
  };
  const backgroundWorktreePath = session.worktreePath;
  const deferLearning = !quickWorktree
    && config.autoMerge
    && !config.dryRun
    && !config.skipLearn
    && backgroundWorktreePath !== undefined;

  if (quickWorktree) {
    log.info('Quick mode: learning extraction deferred to the end-of-run epic-level pass');
  } else if (config.skipLearn) {
    log.info('Skipping learning extraction (skipLearn=true)');
  } else if (!deferLearning) {
    // Without a session branch, the artifact must still be created and committed
    // before the issue PR so it cannot be orphaned in the parent checkout.
    currentStep = 'learn';
    recordSessionStage(session, 'learn');
    log.step('Step 8: Extracting learnings');
    const learningFile = await extractLearnings({
      ...learningOptions,
      outputRoot: worktreePath,
      agentCwd: worktreePath,
    });
    if (!config.dryRun) {
      commitLearningFiles(
        worktreePath,
        [learningFile],
        `chore: add learning artifact for issue #${issueNum}`,
      );
    }
    stepsCompleted.push('learn');
  }

  const webAppPrContext: WebAppPRContext | undefined = webAppProfile
    ? {
        ...(webAppSummary ?? {
          artifactPath: verifySkipped ? undefined : webAppProfile.artifactRelativePath,
          browserResultPath: verifySkipped ? undefined : webAppProfile.artifactRelativePath,
          screenshots: verifySkipped ? [] : webAppProfile.screenshots.map((shot) => shot.relativePath),
          previewUrl: webAppPreview?.url ?? (webAppProfile.preview.url || null),
          devUrl: webAppProfile.devUrl,
          consoleErrors: [],
          networkErrors: [],
          passed: verifyPassing,
          skipped: verifySkipped,
          summary: verifyOutput || 'Web app verification did not produce a browser artifact.',
        }),
        previewUrl: webAppPreview?.url ?? webAppSummary?.previewUrl ?? (webAppProfile.preview.url || null),
        previewResolution: webAppPreview,
      }
    : undefined;
  if (webAppProfile) {
    webAppQaChecklist = buildWebAppQaChecklist({
      issueNum,
      profile: webAppProfile,
      verification: webAppSummary,
      planChecklist: plan.qa?.checklist,
    });
    const context = webAppPrContext as WebAppPRContext;
    context.qaChecklist = webAppQaChecklist;
    recordSessionWebAppArtifacts(session, {
      previewUrl: context.previewUrl ?? null,
      devUrl: webAppProfile.devUrl,
      screenshots: context.screenshots ?? [],
      browserResultPath: context.browserResultPath ?? null,
      artifactPath: context.artifactPath ?? null,
      consoleErrors: context.consoleErrors ?? [],
      networkErrors: context.networkErrors ?? [],
      qaChecklist: webAppQaChecklist,
    });
  }

  // --- Step 9: Create PR ---
  currentStep = 'pr';
  recordSessionStage(session, 'pr');
  log.step('Step 9: Creating PR');
  let prUrl: string | undefined = pipelineOptions.existingPrUrl ?? undefined;

  if (quickWorktree) {
    log.info('Quick mode: PR deferred to end-of-run pass');
  } else if (!config.dryRun) {
    const prBase = config.autoMerge ? session.branch : config.baseBranch;
    const prBody = buildPRBody(issueNum, title, reviewGate, testOutput, testsPassing, verifyPassing, verifySkipped, body, session.epic, webAppPrContext);

    try {
      prUrl = createPR({
        repo: config.repo,
        base: prBase,
        head: worktreeBranch,
        title: conventionalTitle(
          { title, labels: pipelineOptions.issueLabels },
          `(closes #${issueNum})`,
        ),
        body: prBody,
        cwd: worktreePath,
      });
      stepsCompleted.push('pr');
      recordSessionIssue(session, issueNum, { prUrl, stage: 'pr' });
      updateSessionManifestForPr(session, prUrl);
      log.success(`PR created: ${prUrl}`);
    } catch (err) {
      log.error(`Failed to create PR for issue #${issueNum}: ${err}`);
      recordSessionError(session, {
        issueNum,
        stage: 'pr',
        message: err instanceof Error ? err.message : String(err),
      });
      if (!labelIssue(config.repo, issueNum, 'failed', 'in-progress')) {
        log.error(`PR creation failed and issue #${issueNum} could not be labeled failed`);
      }
      commentIssue(config.repo, issueNum, `Agent loop failed: could not create PR. Branch: ${worktreeBranch}`);
      writeRecoverableCrashMarker(err, 'pr');
      log.warn(`Worktree preserved at ${worktreePath} — use "alpha-loop resume --issue ${issueNum}" to retry`);
      return failureResult(issueNum, title, startTime);
    }
  } else {
    log.dry('Would create PR');
  }

  // --- Step 8 (deferred): Extract learnings on the session checkout ---
  // Not gated on prUrl: the artifact lands in the session worktree and is
  // committed by finalizeSession, so it reaches the session PR even when this
  // issue's own PR did not materialize.
  if (deferLearning && backgroundWorktreePath) {
    currentStep = 'learn';
    recordSessionStage(session, 'learn');
    log.step('Step 8: Extracting learnings in the background');
    enqueueSessionBackgroundTask(session, {
      issueNum,
      stage: 'learn',
      run: async () => {
        const learningFile = await extractLearnings({
          ...learningOptions,
          outputRoot: backgroundWorktreePath,
          agentCwd: backgroundWorktreePath,
        });
        if (!learningFile) {
          throw new Error(`Learning extraction produced no artifact for issue #${issueNum}`);
        }
      },
    });
    stepsCompleted.push('learn');
  }

  // --- Step 9b: Post assumptions/decisions comment ---
  if (!config.dryRun && prUrl) {
    currentStep = 'assumptions';
    recordSessionStage(session, 'assumptions');
    const reviewSummary = reviewGate.summary || 'No review findings';
    const assumptionsPrompt = buildAssumptionsPrompt({
      issueNum,
      title,
      body,
      diff: runDiff,
      reviewSummary,
    });

    tracePrompt(session, issueNum, 'assumptions', assumptionsPrompt);
    enqueueSessionBackgroundTask(session, {
      issueNum,
      stage: 'assumptions',
      run: async () => {
        const assumptionsResult = await spawnAgent({
          ...agentForStep(config, 'learn'),
          signal: pipelineOptions.signal,
          prompt: assumptionsPrompt,
          cwd: backgroundWorktreePath ?? projectDir,
          logFile: join(session.logsDir, `issue-${issueNum}-assumptions.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
        });

        traceOutput(session, issueNum, 'assumptions', assumptionsResult.output);
        stepCosts.push(buildStepCost('assumptions', issueNum, assumptionsResult, config));
        persistStepCosts(session.name, `issue-${issueNum}`, stepCosts);
        recordStageTelemetry(session, issueNum, 'assumptions', assumptionsResult, config, {
          profile: selectRoutingProfile(config, issueNum),
        });

        if (assumptionsResult.exitCode !== 0 || !assumptionsResult.output.trim()) {
          throw new Error(
            `Assumptions agent failed for issue #${issueNum} ` +
            `(exit ${assumptionsResult.exitCode}, output ${assumptionsResult.output.length} chars)`,
          );
        }

        commentIssue(config.repo, issueNum,
          `## AI Implementation Notes\n\n${assumptionsResult.output.trim()}\n\n---\n_Posted by alpha-loop for user validation._`,
        );
        log.success('Posted assumptions/decisions comment');
      },
    });
  }

  // --- Step 9c: Write full traces (Meta-Harness style) ---
  currentStep = 'trace';
  recordSessionStage(session, 'trace');
  const filesChanged = runDiff ? (runDiff.match(/^diff --git/gm) ?? []).length : 0;

  if (!config.dryRun) {
    try {
      // Per-issue metadata (backward compat)
      writeTraceMetadata(session.name, issueNum, {
        issueNum,
        title,
        status: testsPassing ? 'success' : 'failure',
        duration,
        retries: testRetries,
        testsPassing,
        verifyPassing,
        verifySkipped,
        filesChanged,
        prUrl,
        timestamp: new Date().toISOString(),
        agent: config.agent,
        model: config.model,
      });
      if (runDiff) writeTrace(session.name, issueNum, 'diff.patch', runDiff);
      if (testOutput) writeTrace(session.name, issueNum, 'test-output.txt', testOutput);
      if (reviewForLearnings) writeTrace(session.name, issueNum, 'review-output.json', reviewForLearnings);
      if (verifyOutput) writeTrace(session.name, issueNum, 'verify-output.json', verifyOutput);
      if (plan.summary) writeTrace(session.name, issueNum, 'plan.json', JSON.stringify(plan, null, 2));

      // Config snapshot (written once per run, idempotent)
      try {
        const configPath = join(projectDir, '.alpha-loop.yaml');
        if (existsSync(configPath)) {
          writeConfigSnapshot(session.name, readFileSync(configPath, 'utf-8'));
        }
      } catch { /* non-fatal */ }

      // Run-level scores and costs for this issue
      const issueScoreResult: PipelineResultForScores = {
        issueNum,
        status: testsPassing ? 'success' : 'failure',
        testsPassing,
        verifyPassing,
        verifySkipped,
        retries: testRetries,
        duration,
        filesChanged,
        stepsCompleted,
      };
      persistIssueScores(session.name, `issue-${issueNum}`, [issueScoreResult]);
      persistStepCosts(session.name, `issue-${issueNum}`, stepCosts);
    } catch (err) {
      log.warn(`Failed to write traces for #${issueNum}: ${err}`);
    }
  }

  // --- Step 10: Update issue status ---
  currentStep = 'status';
  recordSessionStage(session, 'status');
  log.step('Step 10: Updating issue status');
  let workflowStatusSucceeded = true;
  if (config.dryRun) {
    log.dry('Would update issue status to in-review');
  } else if (quickWorktree) {
    // Quick mode: nothing has been tested, reviewed, or shipped yet. Say
    // exactly that, and leave the in-review transition to the end-of-run
    // finalize pass, which knows the real outcome.
    commentIssue(config.repo, issueNum,
      `Quick mode: implementation committed on the shared session branch.\n\nTests, review, and the PR are deferred to the end-of-run pass — this issue's status will be updated when that pass completes.\n\n---\n*Processed by alpha-loop in ${duration}s*`,
    );
  } else {
    const testsStatus = testsPassing ? 'PASSING' : 'FAILING';
    if (!updateProjectStatus(config.repo, config.project, config.repoOwner, issueNum, 'In Review')) {
      log.warn(`Could not update project status for issue #${issueNum} to In Review`);
    }
    workflowStatusSucceeded = labelIssue(config.repo, issueNum, 'in-review', 'in-progress');
    if (!workflowStatusSucceeded) {
      log.error(`Could not move issue #${issueNum} to in-review`);
    }
    commentIssue(config.repo, issueNum,
      `Automated implementation complete.\n\n**PR**: ${prUrl ?? 'N/A'}\n**Tests**: ${testsStatus}\n**Review**: Attached to PR body.\n\n---\n*Processed by alpha-loop in ${duration}s*`,
    );
  }

  const shouldRequestQa = !quickWorktree && !config.skipQa && (plan.qa?.needed || Boolean(webAppProfile));
  if (shouldRequestQa) {
    const qaChecklist = webAppProfile ? webAppQaChecklist : (plan.qa?.checklist ?? []);
    const qaPreviewUrl = webAppPrContext?.previewUrl ?? plan.qa?.previewUrl;
    const qaPause = await pauseSessionForRequest({
      issueNum,
      title,
      config,
      session,
      request: {
        type: 'qa',
        reason: plan.qa?.needed
          ? (plan.qa.reason ?? 'Human QA requested by plan.')
          : 'Web/app profile requires human browser QA before merge.',
        qaChecklist,
        prUrl,
        previewUrl: qaPreviewUrl ?? undefined,
        resumeInstructions: `Complete the QA checklist for issue #${issueNum}, then reply with approval or requested changes.`,
      },
      startTime,
      projectDir,
      worktreePath,
      worktreeBranch,
      testsPassing,
      verifyPassing,
      verifySkipped,
      filesChanged,
      prUrl,
    });
    return qaPause;
  }

  // --- Step 11: Auto-merge ---
  let mergeSucceeded = false;
  if (config.autoMerge && !config.dryRun && prUrl) {
    if (!testsPassing) {
      log.warn('Skipping auto-merge: tests are not passing');
    } else if (!workflowStatusSucceeded) {
      log.warn('Skipping auto-merge: the issue workflow status could not be updated');
    } else {
      log.step('Step 11: Auto-merging PR');
      currentStep = 'merge';
      recordSessionStage(session, 'merge');
      try {
        mergeSucceeded = await mergePR(config.repo, worktreeBranch, 'squash', config.mergeGate);
        if (mergeSucceeded) {
          await refreshSessionWorktree(session, config, projectDir);
        } else {
          log.warn(`Auto-merge failed: no merge was completed for branch ${worktreeBranch}`);
        }
      } catch (err) {
        log.warn(`Auto-merge failed: ${err}`);
      }
    }
  } else if (config.dryRun) {
    log.dry('Would auto-merge PR');
  }

  // --- Step 12: Cleanup ---
  currentStep = 'cleanup';
  recordSessionStage(session, 'cleanup');
  log.step('Step 12: Cleanup');
  if (quickWorktree) {
    log.info('Quick mode: shared worktree kept for remaining issues and the end-of-run pass');
  } else if (!mergeSucceeded && config.autoMerge && prUrl) {
    // Merge was expected but didn't happen (tests failing or merge failed) — preserve worktree for recovery
    const cleanup = await cleanupWorktree({
      issueNum,
      projectDir,
      autoCleanup: config.autoCleanup,
      preserveIfCommits: true,
      worktreePath,
      dryRun: config.dryRun,
    });
    recordSessionCleanup(session, {
      status: cleanup.status,
      worktreePath: cleanup.path,
      reason: cleanup.reason,
      at: new Date().toISOString(),
    });
  } else {
    const cleanup = await cleanupWorktree({
      issueNum,
      projectDir,
      autoCleanup: config.autoCleanup,
      worktreePath,
      dryRun: config.dryRun,
    });
    recordSessionCleanup(session, {
      status: cleanup.status,
      worktreePath: cleanup.path,
      reason: cleanup.reason,
      at: new Date().toISOString(),
    });
  }

  const mergeExpectationMet = !config.autoMerge || config.dryRun || !prUrl || mergeSucceeded;
  const pipelineSucceeded = testsPassing && workflowStatusSucceeded && mergeExpectationMet;
  const result: PipelineResult = {
    issueNum,
    title,
    status: pipelineSucceeded ? 'success' : 'failure',
    prUrl,
    testsPassing,
    verifyPassing,
    verifySkipped,
    duration,
    filesChanged,
    autoCommittedByPipeline: autoCommittedPaths.length > 0 ? true : undefined,
    autoCommittedPaths: autoCommittedPaths.length > 0 ? autoCommittedPaths : undefined,
    previewUrl: webAppPrContext?.previewUrl ?? undefined,
    screenshots: webAppPrContext?.screenshots,
    browserResultPath: webAppPrContext?.browserResultPath,
    webAppArtifactPath: webAppPrContext?.artifactPath,
    consoleErrors: webAppPrContext?.consoleErrors,
    networkErrors: webAppPrContext?.networkErrors,
    escalationEvents: escalationEvents.length > 0 ? escalationEvents : undefined,
  };

  // Save result to session
  if (!config.dryRun) {
    saveResult(session, result);
  } else {
    log.dry(`Would save session result for issue #${issueNum}`);
  }

  if (pipelineSucceeded) {
    log.success(`Issue #${issueNum} processed in ${duration}s`);
  } else {
    log.warn(`Issue #${issueNum} finished with failures in ${duration}s`);
  }
  if (prUrl) log.info(`PR: ${prUrl}`);

  return result;
  } catch (err) {
    writeRecoverableCrashMarker(err);
    throw err;
  }
}

/**
 * Process a batch of issues through a single plan → implement → test → review cycle.
 * Instead of spawning separate agents per issue, combines all issues into one prompt
 * for each stage, dramatically reducing agent spin-up and context loading overhead.
 *
 * After the batch completes, each issue is individually updated with labels, comments, and PR.
 */
export async function processBatch(
  issues: Array<{ number: number; title: string; body: string; labels?: string[] }>,
  config: Config,
  session: SessionContext,
  options: PipelineOptions = {},
): Promise<PipelineResult[]> {
  throwIfPipelineAborted(options.signal);
  const startTime = Date.now();
  const projectDir = process.cwd();
  const stepCosts: StepCost[] = [];
  const stepsCompleted: string[] = [];
  const issueNums = issues.map((i) => i.number);
  const epicOption = epicPromptOption(options);
  let autoCommittedPaths: string[] = [];

  if (!config.dryRun) {
    mkdirSync(session.logsDir, { recursive: true });
  }
  const logFile = join(session.logsDir, `batch-${issueNums.join('-')}.log`);

  log.step(`Batch processing ${issues.length} issues: ${issueNums.map((n) => `#${n}`).join(', ')}`);
  recordSessionLogFile(session, logFile);
  for (const issue of issues) {
    recordSessionIssue(session, issue.number, {
      title: issue.title,
      status: 'running',
      stage: 'status',
      labels: ['in-progress'],
    });
  }

  // --- Step 1: Update all issue statuses ---
  recordSessionStage(session, 'status');
  log.step('Batch Step 1: Updating issue statuses');
  if (!config.dryRun) {
    let workflowTransitionFailed = false;
    for (const issue of issues) {
      if (!updateProjectStatus(config.repo, config.project, config.repoOwner, issue.number, 'In progress')) {
        log.warn(`Could not update project status for issue #${issue.number} to In progress`);
      }
      if (!labelIssue(config.repo, issue.number, 'in-progress', config.labelReady)) {
        log.error(`Could not move issue #${issue.number} to in-progress`);
        workflowTransitionFailed = true;
      }
      if (!assignIssue(config.repo, issue.number, '@me')) {
        log.warn(`Issue #${issue.number} could not be assigned`);
      }
    }
    if (workflowTransitionFailed) {
      log.error('Batch aborted before implementation because one or more issues could not move to in-progress');
      return issues.map((issue) => failureResult(issue.number, issue.title, startTime, 'permanent'));
    }
  }

  // --- Step 2: Setup single worktree for the batch ---
  recordSessionStage(session, 'worktree');
  log.step('Batch Step 2: Setting up worktree');
  const batchId = issueNums.join('-');
  let worktreePath: string;
  let worktreeBranch: string;

  let worktreeResumed = false;
  const setupCommands = [
    ...(!config.skipInstall ? ['pnpm install --frozen-lockfile', 'pnpm install'] : []),
    ...(config.setupCommand ? [config.setupCommand] : []),
  ];
  for (const command of setupCommands) {
    const firstDecision = evaluateCommandPolicy(config, command, {
      issueNum: issues[0]?.number,
      title: issues[0]?.title,
      stage: 'command',
    });
    if (!decisionAllowed(firstDecision)) {
      const results: PipelineResult[] = [];
      for (const issue of issues) {
        const decision = evaluateCommandPolicy(config, command, {
          issueNum: issue.number,
          title: issue.title,
          stage: 'command',
        });
        results.push(await pauseSessionForAutomationPolicy({
          issueNum: issue.number,
          title: issue.title,
          config,
          session,
          decision,
          startTime,
          projectDir,
        }));
      }
      return results;
    }
  }
  try {
    const wt = await setupWorktree({
      issueNum: issues[0].number, // Use first issue number for branch naming
      allowDestructive: allowDestructiveWorktreeSetup(config, issues[0].number),
      checkDestructivePermission: () => allowDestructiveWorktreeSetup(config, issues[0].number),
      projectDir,
      baseBranch: config.baseBranch,
      sessionBranch: session.branch,
      autoMerge: config.autoMerge,
      skipInstall: config.skipInstall,
      setupCommand: config.setupCommand,
      dryRun: config.dryRun,
    });
    worktreePath = wt.path;
    worktreeBranch = wt.branch;
    worktreeResumed = wt.resumed;
    for (const issue of issues) {
      recordSessionWorktree(session, {
        issueNum: issue.number,
        title: issue.title,
        path: worktreePath,
        branch: worktreeBranch,
        resumed: worktreeResumed,
      });
    }
  } catch (err) {
    log.error(`Failed to set up worktree for batch: ${err}`);
    recordSessionError(session, {
      issueNum: issues[0]?.number,
      stage: 'worktree',
      message: err instanceof Error ? err.message : String(err),
    });
    // Re-queue issues back to ready state so they aren't stuck as "In Progress"
    for (const issue of issues) requeueIssue(config, issue.number);
    return issues.map((i) => failureResult(i.number, i.title, startTime, 'transient'));
  }

  const batchBaseRef = config.autoMerge && session.branch !== config.baseBranch
    ? session.branch
    : `origin/${config.baseBranch}`;
  const batchBaseCommit = isChangedTestScopeEnabled(config) && !config.dryRun
    ? resolveIssueBaseCommit(worktreePath, batchBaseRef)
    : '';

  const stopBatchForAgentUnavailable = async (
    failure: AgentFailure,
    stage: 'plan' | 'implement' | 'test' | 'review',
  ): Promise<PipelineResult[]> => {
    log.error(`Agent unavailable during batch ${stage}: ${failure.diagnostic}`);
    for (const issue of issues) {
      try {
        requeueIssue(config, issue.number);
      } catch (err) {
        log.warn(`Could not fully re-queue issue #${issue.number} after agent failure: ${err instanceof Error ? err.message : err}`);
      }
    }
    try {
      const cleanup = await cleanupWorktree({
        issueNum: issues[0].number,
        projectDir,
        autoCleanup: config.autoCleanup,
        preserveIfCommits: true,
        worktreePath,
      });
      recordSessionCleanup(session, {
        status: cleanup.status,
        worktreePath: cleanup.path,
        reason: cleanup.reason,
        at: new Date().toISOString(),
      });
    } catch (err) {
      log.warn(`Could not clean up batch worktree after agent failure: ${err instanceof Error ? err.message : err}`);
    }
    for (const issue of issues) {
      try {
        recordSessionIssue(session, issue.number, {
          status: 'failure',
          stage,
          failureReason: 'agent-unavailable',
        });
      } catch (err) {
        log.warn(`Could not record agent failure for issue #${issue.number}: ${err instanceof Error ? err.message : err}`);
      }
    }
    return issues.map((issue) => (
      failureResult(issue.number, issue.title, startTime, 'agent-unavailable', failure)
    ));
  };

  // --- Step 3: Fetch comments for all issues ---
  const issueComments = new Map<number, Comment[]>();
  if (!config.dryRun) {
    for (const issue of issues) {
      const comments = getIssueComments(config.repo, issue.number);
      if (comments.length > 0) {
        issueComments.set(issue.number, comments);
        log.info(`Loaded ${comments.length} comment(s) from issue #${issue.number}`);
      }
    }
  }

  // Build BatchIssue array with comments
  const batchIssues: BatchIssue[] = issues.map((i) => ({
    issueNum: i.number,
    title: i.title,
    body: i.body,
    labels: i.labels,
    comments: issueComments.get(i.number)?.map((c) => ({
      author: c.author,
      body: c.body,
      createdAt: c.createdAt,
    })),
  }));

  // --- Step 4: Batch plan ---
  recordSessionStage(session, 'plan');
  log.step('Batch Step 3: Planning all issues');
  const plans = new Map<number, IssuePlan>();
  let priorInstantAgentFailure: AgentFailure | undefined;

  // Build resume context if worktree was recovered from a previous session
  const resumeNote = worktreeResumed
    ? `**IMPORTANT: This worktree contains work from a previous session that was interrupted.**
Run \`git log --oneline -10\` to see what has already been done.
Do NOT redo work that is already committed. Build on top of existing progress.\n\n`
    : '';

  if (!config.dryRun) {
    try {
      const planPrompt = resumeNote + buildBatchPlanPrompt({ issues: batchIssues, ...epicOption });
      tracePrompt(session, issues[0].number, 'batch-plan', planPrompt);

      const planResult = await spawnAgent({
        ...agentForStep(config, 'plan'),
        signal: options.signal,
        prompt: planPrompt,
        cwd: worktreePath,
        logFile: join(session.logsDir, `batch-plan.log`),
        verbose: config.verbose,
        timeout: config.agentTimeout * 1000,
      });
      throwIfPipelineAborted(options.signal);

      traceOutput(session, issues[0].number, 'batch-plan', planResult.output);
      stepCosts.push(buildStepCost('plan', issues[0].number, planResult, config));
      recordStageTelemetry(session, issues[0].number, 'batch-plan', planResult, config, {
        profile: selectRoutingProfile(config, issues[0].number),
      });

      const planAgentFailure = unavailableAgentFailure(planResult);
      if (planAgentFailure) {
        return stopBatchForAgentUnavailable(planAgentFailure, 'plan');
      }

      if (planResult.exitCode !== 0 && isTransientError(planResult.output)) {
        log.warn('Agent hit a transient error during batch planning — re-queuing all issues');
        for (const issue of issues) requeueIssue(config, issue.number);
        const cleanup = await cleanupWorktree({ issueNum: issues[0].number, projectDir, autoCleanup: config.autoCleanup });
        recordSessionCleanup(session, {
          status: cleanup.status,
          worktreePath: cleanup.path,
          reason: cleanup.reason,
          at: new Date().toISOString(),
        });
        for (const issue of issues) {
          recordSessionIssue(session, issue.number, { status: 'failure', stage: 'plan', failureReason: 'transient' });
        }
        return issues.map((i) => failureResult(i.number, i.title, startTime, 'transient'));
      }
      if (planResult.exitCode !== 0) {
        priorInstantAgentFailure = agentFailureForResult(planResult);
      }

      // Read plan files for each issue
      for (const issue of issues) {
        const planFile = join(worktreePath, `plan-issue-${issue.number}.json`);
        const planFileSession = join(session.logsDir, `plan-issue-${issue.number}.json`);
        const plan = readPlan(planFile);
        plans.set(issue.number, plan);
        moveToSessionLogs(planFile, planFileSession);
        if (plan.summary) {
          log.success(`Plan #${issue.number}: ${plan.summary}`);
        }
      }
      stepsCompleted.push('plan');
    } catch (err) {
      throwIfPipelineAborted(options.signal);
      log.warn('Batch planning failed, using defaults for all issues');
    }
  }

  // --- Step 5: Batch implement ---
  recordSessionStage(session, 'implement');
  log.step('Batch Step 4: Implementing all issues');
  if (!config.dryRun) {
    const visionContext = loadFileIfExists(join(projectDir, '.alpha-loop', 'vision.md'));
    const projectContext = loadFileIfExists(join(projectDir, '.alpha-loop', 'context.md'));
    const learningContext = getLearningContext(join(projectDir, '.alpha-loop', 'learnings'));

    // Combine all plans into one content block
    const allPlans = issues.map((i) => {
      const plan = plans.get(i.number) ?? DEFAULT_PLAN;
      return `### Plan for #${i.number}: ${i.title}\n${plan.implementation || '(no plan)'}`;
    }).join('\n\n');

    const implementPrompt = resumeNote + buildBatchImplementPrompt({
      issues: batchIssues,
      planContent: allPlans,
      ...epicOption,
      visionContext: visionContext ?? undefined,
      projectContext: projectContext ?? undefined,
      learningContext: learningContext || undefined,
    });

    tracePrompt(session, issues[0].number, 'batch-implement', implementPrompt);

    const implResult = await spawnAgent({
      ...agentForStep(config, 'implement'),
      signal: options.signal,
      prompt: implementPrompt,
      cwd: worktreePath,
      logFile: join(session.logsDir, `batch-implement.log`),
      verbose: config.verbose,
      timeout: config.agentTimeout * 1000,
    });
    throwIfPipelineAborted(options.signal);

    traceOutput(session, issues[0].number, 'batch-implement', implResult.output);
    stepCosts.push(buildStepCost('implement', issues[0].number, implResult, config));
    recordStageTelemetry(session, issues[0].number, 'batch-implement', implResult, config, {
      profile: selectRoutingProfile(config, issues[0].number),
    });

    if (implResult.exitCode !== 0) {
      const classifiedImplementationFailure = agentFailureForResult(implResult);
      const implementationAgentFailure = unavailableAgentFailure(implResult)
        ?? matchingInstantAgentFailure(priorInstantAgentFailure, classifiedImplementationFailure);
      if (implementationAgentFailure) {
        return stopBatchForAgentUnavailable(implementationAgentFailure, 'implement');
      }
      // Auto-commit any uncommitted work before deciding on cleanup
      const dirtyCheck = exec('git status --porcelain', { cwd: worktreePath });
      if (dirtyCheck.stdout.trim()) {
        exec('git add -A', { cwd: worktreePath });
        const issueRefs = issues.map((i) => `#${i.number}`).join(', ');
        exec(`git commit -m "wip: partial batch implementation of ${issueRefs} (agent timed out or failed)"`, { cwd: worktreePath });
      }

      if (isTransientError(implResult.output)) {
        log.warn('Agent hit a transient error during batch implementation — re-queuing');
        for (const issue of issues) requeueIssue(config, issue.number);
        const cleanup = await cleanupWorktree({ issueNum: issues[0].number, projectDir, autoCleanup: config.autoCleanup, preserveIfCommits: true });
        recordSessionCleanup(session, {
          status: cleanup.status,
          worktreePath: cleanup.path,
          reason: cleanup.reason,
          at: new Date().toISOString(),
        });
        for (const issue of issues) {
          recordSessionIssue(session, issue.number, { status: 'failure', stage: 'implement', failureReason: 'transient' });
        }
        return issues.map((i) => failureResult(i.number, i.title, startTime, 'transient'));
      }
      log.error('Batch implementation failed');
      for (const issue of issues) {
        if (!labelIssue(config.repo, issue.number, 'failed', 'in-progress')) {
          log.error(`Batch implementation failed and issue #${issue.number} could not be labeled failed`);
        }
        commentIssue(config.repo, issue.number, 'Agent loop failed during batch implementation. See logs.');
      }
      const cleanup = await cleanupWorktree({ issueNum: issues[0].number, projectDir, autoCleanup: config.autoCleanup, preserveIfCommits: true });
      recordSessionCleanup(session, {
        status: cleanup.status,
        worktreePath: cleanup.path,
        reason: cleanup.reason,
        at: new Date().toISOString(),
      });
      for (const issue of issues) {
        recordSessionIssue(session, issue.number, { status: 'failure', stage: 'implement', failureReason: 'permanent' });
      }
      return issues.map((i) => failureResult(i.number, i.title, startTime, 'permanent', classifiedImplementationFailure));
    }

    // Auto-commit if agent didn't
    const issueRefs = issues.map((i) => `#${i.number}`).join(', ');
    autoCommittedPaths = autoCommitDirtyWorktree(
      worktreePath,
      conventionalBatchTitle(issues, `batch implement issues ${issueRefs}`),
    );

    stepsCompleted.push('implement');

    // Capture implement diff
    try {
      const implDiff = exec(`git diff "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
      if (implDiff.stdout) traceDiff(session.name, issues[0].number, 'batch-implement', implDiff.stdout);
    } catch { /* non-fatal */ }

    const diffNameResult = exec(`git diff --name-only "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
    const diffDecision = evaluateDiffPolicy(config, parseDiffNameOnly(diffNameResult.stdout), {
      issueNum: issues[0]?.number,
      title: issues[0]?.title,
      stage: 'diff',
    });
    if (!decisionAllowed(diffDecision)) {
      const results: PipelineResult[] = [];
      for (const issue of issues) {
        const issueDecision = evaluateDiffPolicy(config, parseDiffNameOnly(diffNameResult.stdout), {
          issueNum: issue.number,
          title: issue.title,
          stage: 'diff',
        });
        results.push(await pauseSessionForAutomationPolicy({
          issueNum: issue.number,
          title: issue.title,
          config,
          session,
          decision: issueDecision,
          startTime,
          projectDir,
          worktreePath,
          worktreeBranch,
          testsPassing: false,
          verifyPassing: false,
          verifySkipped: true,
        }));
      }
      return results;
    }
  }

  // --- Step 6: Test + retry loop ---
  recordSessionStage(session, 'test');
  log.step('Batch Step 5: Running tests');
  let testOutput = '';
  let testsPassing = false;

  // Check if any plan says testing is needed
  const anyTestsNeeded = issues.some((i) => (plans.get(i.number) ?? DEFAULT_PLAN).testing.needed);
  if (!anyTestsNeeded) {
    log.info('Tests skipped by all plans');
    testsPassing = true;
    testOutput = 'Tests skipped by plan';
  }

  for (let attempt = 1; testsPassing ? false : attempt <= config.maxTestRetries; attempt++) {
    log.info(`Test attempt ${attempt} of ${config.maxTestRetries}`);

    const testInvocation = resolvePipelineTestInvocation(worktreePath, batchBaseCommit, config);
    const commandDecision = evaluateCommandPolicy(config, testInvocation.command, {
      issueNum: issues[0]?.number,
      title: issues[0]?.title,
      stage: 'command',
    });
    if (!decisionAllowed(commandDecision)) {
      const results: PipelineResult[] = [];
      for (const issue of issues) {
        const decision = evaluateCommandPolicy(config, config.testCommand, {
          issueNum: issue.number,
          title: issue.title,
          stage: 'command',
        });
        results.push(await pauseSessionForAutomationPolicy({
          issueNum: issue.number,
          title: issue.title,
          config,
          session,
          decision,
          startTime,
          projectDir,
          worktreePath,
          worktreeBranch,
          testsPassing: false,
          verifyPassing: false,
          verifySkipped: true,
        }));
      }
      return results;
    }

    const testResult = runPipelineTests(worktreePath, config, logFile, testInvocation);
    testOutput = testResult.output;
    if (!config.dryRun) {
      traceTest(session.name, issues[0].number, attempt, testOutput);
    }

    if (testResult.passed) {
      testsPassing = true;
      stepsCompleted.push('test');
      log.success(`All tests passed on attempt ${attempt}`);
      break;
    }

    if (attempt < config.maxTestRetries) {
      log.warn(`Tests failed on attempt ${attempt}, invoking agent to fix...`);
      if (!config.dryRun) {
        const issueRefs = issues.map((i) => `#${i.number}`).join(', ');
        const fixPrompt = `Tests are failing for batch implementation (issues ${issueRefs}, attempt ${attempt} of ${config.maxTestRetries}). Fix the failing tests.\n\nTest output:\n${testOutput}\n\nInstructions:\n1. Read the failing test output carefully and identify the ROOT CAUSE\n2. Fix ONLY code related to the batch issues — do NOT modify test infrastructure\n3. Run the tests again to verify\n4. Commit your fixes with a descriptive message`;

        tracePrompt(session, issues[0].number, `batch-fix-${attempt}`, fixPrompt);

        const fixResult = await spawnAgent({
          ...agentForStep(config, 'test_fix'),
          signal: options.signal,
          prompt: fixPrompt,
          cwd: worktreePath,
          resume: true,
          logFile: join(session.logsDir, `batch-fix-${attempt}.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
          resultGraceMs: RESUMED_FIX_RESULT_GRACE_MS,
        });
        throwIfPipelineAborted(options.signal);

        traceOutput(session, issues[0].number, `batch-fix-${attempt}`, fixResult.output);
        stepCosts.push(buildStepCost('test_fix', issues[0].number, fixResult, config));
        recordStageTelemetry(session, issues[0].number, 'batch-test_fix', fixResult, config, {
          profile: selectRoutingProfile(config, issues[0].number),
        });

        const fixAgentFailure = unavailableAgentFailure(fixResult);
        if (fixAgentFailure) {
          return stopBatchForAgentUnavailable(fixAgentFailure, 'test');
        }

        const fixStatus = exec('git status --porcelain', { cwd: worktreePath });
        if (fixStatus.stdout.trim()) {
          exec('git add -A', { cwd: worktreePath });
          exec(`git commit -m "fix: resolve batch test failures (attempt ${attempt})"`, { cwd: worktreePath });
        }
      }
    } else {
      log.warn(`Tests still failing after ${config.maxTestRetries} attempts`);
    }
  }

  // --- Step 7: Batch review ---
  recordSessionStage(session, 'review');
  log.step('Batch Step 6: Code review');
  let reviewOutput = '';
  let reviewGate: GateResult = DEFAULT_GATE;

  if (config.skipReview) {
    log.info('Code review skipped');
  } else if (!config.dryRun) {
    const reviewFileInWorktree = join(worktreePath, 'review-batch.json');
    const reviewFileInSession = join(session.logsDir, 'review-batch.json');

    for (let attempt = 1; attempt <= config.maxTestRetries; attempt++) {
      log.info(`Review attempt ${attempt} of ${config.maxTestRetries}`);

      try {
        const reviewPrompt = buildBatchReviewPrompt({
          issues: batchIssues,
          baseBranch: config.baseBranch,
          ...epicOption,
          visionContext: loadFileIfExists(join(projectDir, '.alpha-loop', 'vision.md')) ?? undefined,
        });

        tracePrompt(session, issues[0].number, `batch-review${attempt > 1 ? `-${attempt}` : ''}`, reviewPrompt);

        const reviewResult = await spawnAgent({
          ...agentForStep(config, 'review'),
          signal: options.signal,
          prompt: reviewPrompt,
          cwd: worktreePath,
          logFile: join(session.logsDir, `batch-review${attempt > 1 ? `-${attempt}` : ''}.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
        });
        throwIfPipelineAborted(options.signal);

        traceOutput(session, issues[0].number, `batch-review${attempt > 1 ? `-${attempt}` : ''}`, reviewResult.output);
        stepCosts.push(buildStepCost('review', issues[0].number, reviewResult, config));
        recordStageTelemetry(session, issues[0].number, 'batch-review', reviewResult, config, {
          profile: selectRoutingProfile(config, issues[0].number),
        });
        const reviewAgentFailure = unavailableAgentFailure(reviewResult);
        if (reviewAgentFailure) {
          return stopBatchForAgentUnavailable(reviewAgentFailure, 'review');
        }
        reviewOutput = reviewResult.output;
      } catch (err) {
        throwIfPipelineAborted(options.signal);
        log.warn('Batch review failed, continuing without review');
        break;
      }

      reviewGate = readGateResult(reviewFileInWorktree);
      moveToSessionLogs(reviewFileInWorktree, reviewFileInSession);

      if (reviewGate.passed) {
        stepsCompleted.push('review');
        log.success(`Batch review passed: ${reviewGate.summary || 'no issues found'}`);
        break;
      }

      const unfixedCount = reviewGate.findings.filter((f) => !f.fixed).length;
      log.warn(`Review found ${unfixedCount} unfixed issue(s), sending back to implementer...`);

      if (attempt < config.maxTestRetries) {
        const findings = formatGateFindings(reviewGate, 'Code Review');
        const epicFixContext = options.epicContext
          ? `\n\n${formatEpicPromptContext(options.epicContext)}\n\nUse the parent epic context to keep batch fixes scoped while preserving sibling integration.`
          : '';
        const fixPrompt = `The code review for the batch found problems that need to be fixed.\n\n${findings}${epicFixContext}\n\nInstructions:\n1. Address each finding listed above\n2. Run tests to make sure nothing is broken\n3. Commit your fixes`;

        tracePrompt(session, issues[0].number, `batch-review-fix-${attempt}`, fixPrompt);

        const reviewFixResult = await spawnAgent({
          ...agentForStep(config, 'implement'),
          signal: options.signal,
          prompt: fixPrompt,
          cwd: worktreePath,
          resume: true,
          logFile: join(session.logsDir, `batch-review-fix-${attempt}.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
          resultGraceMs: RESUMED_FIX_RESULT_GRACE_MS,
        });
        throwIfPipelineAborted(options.signal);

        traceOutput(session, issues[0].number, `batch-review-fix-${attempt}`, reviewFixResult.output);
        stepCosts.push(buildStepCost('review', issues[0].number, reviewFixResult, config));
        recordStageTelemetry(session, issues[0].number, 'batch-review_fix', reviewFixResult, config, {
          profile: selectRoutingProfile(config, issues[0].number),
        });

        const reviewFixAgentFailure = unavailableAgentFailure(reviewFixResult);
        if (reviewFixAgentFailure) {
          return stopBatchForAgentUnavailable(reviewFixAgentFailure, 'review');
        }

        const fixStatus = exec('git status --porcelain', { cwd: worktreePath });
        if (fixStatus.stdout.trim()) {
          exec('git add -A', { cwd: worktreePath });
          exec(`git commit -m "fix: address batch review findings (attempt ${attempt})"`, { cwd: worktreePath });
        }

        const testInvocation = resolvePipelineTestInvocation(worktreePath, batchBaseCommit, config);
        const retest = runPipelineTests(worktreePath, config, logFile, testInvocation);
        if (!retest.passed) {
          log.warn('Tests failed after review fixes');
          testOutput = retest.output;
          testsPassing = false;
        }
      }
    }
  }

  if (!config.skipReview && !config.dryRun && !reviewGate.passed) {
    testsPassing = false;
    testOutput = `${testOutput}\n\nBATCH REVIEW FAILED\n${reviewGate.summary}`.trim();
    log.warn('Batch review did not produce a valid passing gate; blocking PR auto-merge');
  }

  const duration = Math.round((Date.now() - startTime) / 1000);
  const perIssueDuration = Math.round(duration / issues.length);
  const batchCostUsd = sumStepCosts(stepCosts);
  const costDecision = evaluateCostPolicy(config, {
    issueNum: issues[0]?.number,
    title: issues[0]?.title,
    issueCostUsd: batchCostUsd == null
      ? null
      : (issues.length > 0 ? batchCostUsd / issues.length : batchCostUsd),
    sessionCostUsd: batchCostUsd,
  });
  if (!decisionAllowed(costDecision)) {
    const results: PipelineResult[] = [];
    for (const issue of issues) {
      const issueDecision = evaluateCostPolicy(config, {
        issueNum: issue.number,
        title: issue.title,
        issueCostUsd: batchCostUsd == null
          ? null
          : (issues.length > 0 ? batchCostUsd / issues.length : batchCostUsd),
        sessionCostUsd: batchCostUsd,
      });
      results.push(await pauseSessionForAutomationPolicy({
        issueNum: issue.number,
        title: issue.title,
        config,
        session,
        decision: issueDecision,
        startTime,
        projectDir,
        worktreePath,
        worktreeBranch,
        testsPassing,
        verifyPassing: true,
        verifySkipped: true,
      }));
    }
    return results;
  }

  // Get diff before writing learnings so the learning prompt analyzes only the implementation.
  let runDiff = '';
  if (!config.dryRun) {
    const diffResult = exec(`git diff "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
    runDiff = diffResult.stdout.slice(0, MAX_DIFF_CHARS);
    const diffNameResult = exec(`git diff --name-only "origin/${config.baseBranch}...HEAD"`, { cwd: worktreePath });
    const diffDecision = evaluateDiffPolicy(config, parseDiffNameOnly(diffNameResult.stdout), {
      issueNum: issues[0]?.number,
      title: issues[0]?.title,
      stage: 'diff',
    });
    if (!decisionAllowed(diffDecision)) {
      const results: PipelineResult[] = [];
      for (const issue of issues) {
        const issueDecision = evaluateDiffPolicy(config, parseDiffNameOnly(diffNameResult.stdout), {
          issueNum: issue.number,
          title: issue.title,
          stage: 'diff',
        });
        results.push(await pauseSessionForAutomationPolicy({
          issueNum: issue.number,
          title: issue.title,
          config,
          session,
          decision: issueDecision,
          startTime,
          projectDir,
          worktreePath,
          worktreeBranch,
          testsPassing,
          verifyPassing: true,
          verifySkipped: true,
        }));
      }
      return results;
    }
  }

  // Format review gate for learnings (same format as single-issue pipeline)
  const reviewForLearnings = reviewGate.findings.length > 0
    ? `Review: ${reviewGate.summary}\n${reviewGate.findings.map((f) => `- [${f.severity}] ${f.description} (${f.fixed ? 'fixed' : 'unfixed'})`).join('\n')}`
    : `Review: ${reviewGate.summary || 'passed'}`;

  const filesChanged = runDiff ? (runDiff.match(/^diff --git/gm) ?? []).length : 0;

  // --- Step 8: Extract learnings ---
  recordSessionStage(session, 'learn');
  log.step('Batch Step 7: Extracting learnings');
  const learningFiles: Array<string | null> = [];
  for (const issue of issues) {
    const learningFile = await extractLearnings({
      issueNum: issue.number,
      title: issue.title,
      status: testsPassing ? 'success' : 'failure',
      retries: 0,
      duration: perIssueDuration,
      diff: runDiff,
      testOutput,
      reviewOutput: reviewForLearnings,
      verifyOutput: '',
      body: issue.body,
      config,
      outputRoot: worktreePath,
      agentCwd: worktreePath,
      sessionLogsDir: session.logsDir,
      sessionName: session.name,
      ...epicOption,
    });
    learningFiles.push(learningFile);
  }

  if (!config.dryRun) {
    commitLearningFiles(
      worktreePath,
      learningFiles,
      `chore: add learning artifacts for issues ${issues.map((i) => `#${i.number}`).join(', ')}`,
    );
  }
  stepsCompleted.push('learn');

  // --- Step 9: Create single PR for the batch ---
  recordSessionStage(session, 'pr');
  log.step('Batch Step 8: Creating PR');
  let prUrl: string | undefined;

  if (!config.dryRun) {
    const prBase = config.autoMerge ? session.branch : config.baseBranch;
    const issueRefs = issues.map((i) => `#${i.number}`).join(', ');
    const prBody = buildBatchPRBody(
      issues.map((i) => ({ issueNum: i.number, title: i.title })),
      reviewGate,
      testOutput,
      testsPassing,
      session.epic,
    );

    try {
      prUrl = createPR({
        repo: config.repo,
        base: prBase,
        head: worktreeBranch,
        title: conventionalBatchTitle(issues, `batch implementation (${issueRefs})`),
        body: prBody,
        cwd: worktreePath,
      });
      stepsCompleted.push('pr');
      for (const issue of issues) {
        recordSessionIssue(session, issue.number, { prUrl, stage: 'pr' });
      }
      updateSessionManifestForPr(session, prUrl);
      log.success(`Batch PR created: ${prUrl}`);
    } catch (err) {
      log.error(`Failed to create batch PR: ${err}`);
      recordSessionError(session, {
        issueNum: issues[0]?.number,
        stage: 'pr',
        message: err instanceof Error ? err.message : String(err),
      });
      for (const issue of issues) {
        if (!labelIssue(config.repo, issue.number, 'failed', 'in-progress')) {
          log.error(`Batch PR creation failed and issue #${issue.number} could not be labeled failed`);
        }
        commentIssue(config.repo, issue.number, `Agent loop failed: could not create PR. Branch: ${worktreeBranch}`);
      }
      log.warn(`Worktree preserved at ${worktreePath} — use "alpha-loop resume" to retry`);
      return issues.map((i) => failureResult(i.number, i.title, startTime, 'permanent'));
    }
  }

  // --- Step 10: Update each issue individually ---
  recordSessionStage(session, 'status');
  log.step('Batch Step 9: Updating individual issues');
  const results: PipelineResult[] = [];

  for (const issue of issues) {
    let workflowStatusSucceeded = true;
    if (!config.dryRun) {
      const testsStatus = testsPassing ? 'PASSING' : 'FAILING';
      if (!updateProjectStatus(config.repo, config.project, config.repoOwner, issue.number, 'In Review')) {
        log.warn(`Could not update project status for issue #${issue.number} to In Review`);
      }
      workflowStatusSucceeded = labelIssue(config.repo, issue.number, 'in-review', 'in-progress');
      if (!workflowStatusSucceeded) {
        log.error(`Could not move issue #${issue.number} to in-review`);
      }
      commentIssue(config.repo, issue.number,
        `Automated batch implementation complete.\n\n**PR**: ${prUrl ?? 'N/A'}\n**Tests**: ${testsStatus}\n**Batch**: ${issues.length} issues processed together\n\n---\n*Processed by alpha-loop batch mode in ${duration}s total*`,
      );
    }

    const result: PipelineResult = {
      issueNum: issue.number,
      title: issue.title,
      status: testsPassing && workflowStatusSucceeded ? 'success' : 'failure',
      prUrl,
      testsPassing,
      verifyPassing: true,
      verifySkipped: true,
      duration: perIssueDuration,
      filesChanged,
      autoCommittedByPipeline: autoCommittedPaths.length > 0 ? true : undefined,
      autoCommittedPaths: autoCommittedPaths.length > 0 ? autoCommittedPaths : undefined,
    };

    results.push(result);
    if (!config.dryRun) {
      saveResult(session, result);
    } else {
      log.dry(`Would save session result for issue #${issue.number}`);
    }

    // Write per-issue traces
    if (!config.dryRun) {
      try {
        const issueScoreResult: PipelineResultForScores = {
          issueNum: issue.number,
          status: result.status === 'success' ? 'success' : 'failure',
          testsPassing,
          verifyPassing: true,
          verifySkipped: true,
          retries: 0,
          duration: perIssueDuration,
          filesChanged,
          stepsCompleted,
        };

        writeTraceMetadata(session.name, issue.number, {
          issueNum: issue.number,
          title: issue.title,
          status: result.status === 'success' ? 'success' : 'failure',
          duration: perIssueDuration,
          retries: 0,
          testsPassing,
          verifyPassing: true,
          verifySkipped: true,
          filesChanged,
          prUrl,
          timestamp: new Date().toISOString(),
          agent: config.agent,
          model: config.model,
          batchMode: true,
          batchSize: issues.length,
        });
      } catch (err) {
        log.warn(`Failed to write traces for #${issue.number}: ${err}`);
      }
    }

    if (workflowStatusSucceeded) {
      log.success(`Issue #${issue.number} updated`);
    } else {
      log.warn(`Issue #${issue.number} was not fully updated`);
    }
  }

  // Write aggregate scores and costs
  if (!config.dryRun) {
    try {
      const scoreResults: PipelineResultForScores[] = results
        .filter((r): r is PipelineResult & { status: 'success' | 'failure' } => (
          r.status === 'success' || r.status === 'failure'
        ))
        .map((r) => ({
          issueNum: r.issueNum,
          status: r.status,
          recoveryMode: r.recoveryMode,
          testsPassing: r.testsPassing,
          verifyPassing: r.verifyPassing,
          verifySkipped: r.verifySkipped,
          retries: 0,
          duration: r.duration,
          filesChanged: r.filesChanged,
          stepsCompleted,
        }));
      persistIssueScores(session.name, `batch-${issueNums.join('-')}`, scoreResults);
      persistStepCosts(session.name, `batch-${issueNums.join('-')}`, stepCosts);

      // Config snapshot
      try {
        const configPath = join(projectDir, '.alpha-loop.yaml');
        if (existsSync(configPath)) {
          writeConfigSnapshot(session.name, readFileSync(configPath, 'utf-8'));
        }
      } catch { /* non-fatal */ }
    } catch (err) {
      log.warn(`Failed to write batch traces: ${err}`);
    }
  }

  // --- Step 10: Auto-merge ---
  let mergeSucceeded = false;
  if (config.autoMerge && !config.dryRun && prUrl) {
    if (!testsPassing) {
      log.warn('Skipping auto-merge: tests are not passing');
    } else if (results.some((result) => result.status !== 'success')) {
      log.warn('Skipping auto-merge: one or more issue workflow statuses could not be updated');
    } else {
      log.step('Batch Step 10: Auto-merging PR');
      recordSessionStage(session, 'merge');
      try {
        mergeSucceeded = await mergePR(config.repo, worktreeBranch, 'squash', config.mergeGate);
        if (mergeSucceeded) {
          await refreshSessionWorktree(session, config, projectDir);
        } else {
          log.warn(`Auto-merge failed: no merge was completed for branch ${worktreeBranch}`);
        }
      } catch (err) {
        log.warn(`Auto-merge failed: ${err}`);
      }
    }
  }

  if (config.autoMerge && !config.dryRun && prUrl && !mergeSucceeded) {
    for (const result of results) {
      if (result.status === 'success') {
        result.status = 'failure';
        result.failureReason = 'permanent';
        saveResult(session, result);
      }
    }
  }

  // --- Step 11: Cleanup ---
  recordSessionStage(session, 'cleanup');
  log.step('Batch Step 11: Cleanup');
  if (!mergeSucceeded && config.autoMerge && prUrl) {
    // Merge was expected but didn't happen (tests failing or merge failed) — preserve worktree for recovery
    const cleanup = await cleanupWorktree({
      issueNum: issues[0].number,
      projectDir,
      autoCleanup: config.autoCleanup,
      preserveIfCommits: true,
      dryRun: config.dryRun,
    });
    recordSessionCleanup(session, {
      status: cleanup.status,
      worktreePath: cleanup.path,
      reason: cleanup.reason,
      at: new Date().toISOString(),
    });
  } else {
    const cleanup = await cleanupWorktree({
      issueNum: issues[0].number,
      projectDir,
      autoCleanup: config.autoCleanup,
      dryRun: config.dryRun,
    });
    recordSessionCleanup(session, {
      status: cleanup.status,
      worktreePath: cleanup.path,
      reason: cleanup.reason,
      at: new Date().toISOString(),
    });
  }

  const successCount = results.filter((r) => r.status === 'success').length;
  const batchSummary = `Batch complete: ${successCount}/${issues.length} issues succeeded in ${duration}s`;
  if (successCount === issues.length) {
    log.success(batchSummary);
  } else {
    log.warn(batchSummary);
  }
  if (prUrl) log.info(`PR: ${prUrl}`);

  return results;
}

export type QuickFinalizeOptions = {
  /** Issues that were implemented on the shared worktree, in processing order. */
  issues: Array<{ number: number; title: string; labels?: string[] }>;
  config: Config;
  session: SessionContext;
  worktreePath: string;
  worktreeBranch: string;
  /** Parent epic number, used for PR title/body when present. */
  epicNum?: number;
};

export type QuickFinalizeResult = {
  testsPassing: boolean;
  testOutput: string;
  prUrl?: string;
  merged: boolean;
};

export type FullSuiteGateOptions = {
  /** Issues included in the session, used to scope the fix prompt. */
  issues: Array<{ number: number; title: string }>;
  config: Config;
  session: SessionContext;
  /** Worktree containing the aggregate session changes. */
  worktreePath: string;
  /** Optional log file override. */
  logFile?: string;
  /** Label used in logs and trace filenames. */
  label?: string;
};

export type FullSuiteGateResult = {
  testsPassing: boolean;
  testOutput: string;
};

/**
 * Run the configured full test suite with the standard agent fix loop.
 * This is shared by quick-mode finalization and changed-scope session gates.
 */
export async function runFullSuiteGate(options: FullSuiteGateOptions): Promise<FullSuiteGateResult> {
  const {
    issues,
    config,
    session,
    worktreePath,
    logFile = join(session.logsDir, 'session-full-tests.log'),
    label = 'Session full-suite gate',
  } = options;
  const tracePrefix = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  if (config.dryRun) {
    log.dry(`Would run ${label.toLowerCase()}`);
    return { testsPassing: true, testOutput: '' };
  }

  log.step(`${label}: running full test suite`);
  recordSessionStage(session, 'test');
  autoCommitDirtyWorktree(worktreePath, 'chore: commit remaining changes before full-suite test gate');

  let testsPassing = false;
  let testOutput = '';
  for (let attempt = 1; attempt <= config.maxTestRetries; attempt++) {
    log.info(`${label} test attempt ${attempt} of ${config.maxTestRetries}`);
    const testResult = runTests(worktreePath, config, logFile, { forceFull: true });
    testOutput = testResult.output;
    writeTraceToSubdir(session.name, 'tests', `${tracePrefix}-${attempt}.log`, testOutput);

    if (testResult.passed) {
      testsPassing = true;
      log.success(`All tests passed on attempt ${attempt}`);
      break;
    }

    if (attempt < config.maxTestRetries) {
      log.warn(`Tests failed on attempt ${attempt}, invoking agent to fix...`);
      const issueList = issues.map((issue) => `#${issue.number} (${issue.title})`).join(', ');
      const fixPrompt = `The full test suite is failing after implementing these session issues: ${issueList} (attempt ${attempt} of ${config.maxTestRetries}). Fix the failing tests.\n\nTest output:\n${testOutput}\n\nInstructions:\n1. Read the failing test output carefully and identify the ROOT CAUSE\n2. Fix ONLY code related to the issues listed above — do NOT modify test infrastructure, build scripts, or unrelated files\n3. Run the full test suite again to verify\n4. Commit your fixes with a DESCRIPTIVE message that explains WHAT you fixed and WHY it failed`;

      writeTraceToSubdir(session.name, 'prompts', `${tracePrefix}-fix-${attempt}.md`, fixPrompt);
      try {
        const fixResult = await spawnAgent({
          ...agentForStep(config, 'test_fix'),
          prompt: fixPrompt,
          cwd: worktreePath,
          logFile: join(session.logsDir, `${tracePrefix}-fix-${attempt}.log`),
          verbose: config.verbose,
          timeout: config.agentTimeout * 1000,
        });
        writeTraceToSubdir(session.name, 'outputs', `${tracePrefix}-fix-${attempt}.log`, fixResult.output);
      } catch (err) {
        log.warn(`Full-suite fix agent failed: ${err instanceof Error ? err.message : err}`);
      }
      autoCommitDirtyWorktree(worktreePath, `fix: resolve full-suite test failures (attempt ${attempt})`);
    } else {
      log.warn(`Tests still failing after ${config.maxTestRetries} attempts`);
      testOutput = `TESTS FAILED after ${config.maxTestRetries} fix attempts. Latest output:\n${testOutput}`;
    }
  }

  return { testsPassing, testOutput };
}

function buildQuickPRBody(
  issues: Array<{ number: number; title: string }>,
  testsPassing: boolean,
  epicNum?: number,
): string {
  const lines: string[] = [
    '## Quick Session Summary',
    '',
    'Issues implemented in quick mode (plan + build per issue, deferred verification):',
    '',
    ...issues.map((issue) => `- #${issue.number}: ${issue.title} (closes #${issue.number})`),
    '',
    `**Tests**: ${testsPassing ? 'PASSING' : 'FAILING'} (single end-of-run pass)`,
    '**Review**: deferred to post-session holistic review',
  ];
  if (epicNum !== undefined) {
    lines.push('', `Part of epic #${epicNum}.`);
  }
  lines.push('', '---', '*Generated by alpha-loop quick mode*');
  return lines.join('\n');
}

/**
 * End-of-run pass for quick mode: run the test suite once (with the usual
 * agent fix loop), then create a single PR from the shared worktree branch
 * and auto-merge it into the session branch.
 *
 * Per-issue quick runs skip tests/review/verify/PR entirely; this is where
 * that deferred work happens, before the post-session holistic review and
 * epic verification.
 */
export async function finalizeQuickRun(options: QuickFinalizeOptions): Promise<QuickFinalizeResult> {
  const { issues, config, session, worktreePath, worktreeBranch, epicNum } = options;
  const projectDir = process.cwd();
  const logFile = join(session.logsDir, 'quick-finalize.log');

  if (config.dryRun) {
    log.dry('Would run quick-mode finalize pass (tests + single PR)');
    return { testsPassing: true, testOutput: '', merged: false };
  }

  const { testsPassing, testOutput } = await runFullSuiteGate({
    issues,
    config,
    session,
    worktreePath,
    logFile,
    label: 'Quick finalize',
  });

  // Single PR for all quick-mode issues, targeting the session branch when
  // auto-merge is on (the session PR to base stays the reviewable artifact).
  log.step('Quick finalize: creating single PR');
  recordSessionStage(session, 'pr');
  const prBase = config.autoMerge ? session.branch : config.baseBranch;
  const issueNums = issues.map((issue) => `#${issue.number}`).join(', ');
  const prTitle = epicNum !== undefined
    ? conventionalBatchTitle(issues, `quick session for epic #${epicNum} (${issueNums})`)
    : conventionalBatchTitle(issues, `quick session (${issueNums})`);

  let prUrl: string | undefined;

  // Deferred Step 10: per-issue Step 10 in quick mode posts only an honest
  // "deferred" note — the in-review transition happens here, gated on what
  // actually shipped. On failure the issues are labeled failed instead of
  // silently keeping stale claims.
  const updateIssueOutcomes = (shipped: boolean): boolean => {
    let allUpdated = true;
    for (const issue of issues) {
      try {
        if (shipped) {
          if (!updateProjectStatus(config.repo, config.project, config.repoOwner, issue.number, 'In Review')) {
            log.warn(`Quick finalize: project status for issue #${issue.number} was not updated to In Review`);
          }
          if (labelIssue(config.repo, issue.number, 'in-review', 'in-progress')) {
            commentIssue(config.repo, issue.number,
              `Quick-mode finalize pass complete.\n\n**PR**: ${prUrl}\n**Tests**: PASSING\n**Review**: covered by the post-session holistic review on the session PR.`,
            );
          } else {
            allUpdated = false;
            log.error(`Quick finalize: PR shipped, but issue #${issue.number} could not be moved to in-review`);
            commentIssue(config.repo, issue.number,
              `Quick-mode PR shipped, but Alpha Loop could not update this issue's workflow label.\n\n**PR**: ${prUrl}\n**Tests**: PASSING`,
            );
          }
        } else {
          if (!labelIssue(config.repo, issue.number, 'failed', 'in-progress')) {
            allUpdated = false;
            log.error(`Quick finalize: issue #${issue.number} did not ship and could not be labeled failed`);
          }
          commentIssue(config.repo, issue.number,
            `Quick-mode finalize pass did not ship this issue.\n\n**Tests**: ${testsPassing ? 'PASSING' : 'FAILING'}\n**PR**: ${prUrl ?? 'not created'} (unmerged)\n\nThe implementation commits are preserved on \`${worktreeBranch}\` — recover with \`alpha-loop resume\` or re-run the epic.`,
          );
        }
      } catch (err) {
        allUpdated = false;
        log.warn(`Quick finalize: could not update issue #${issue.number} status: ${err instanceof Error ? err.message : err}`);
      }
    }
    return allUpdated;
  };

  try {
    prUrl = createPR({
      repo: config.repo,
      base: prBase,
      head: worktreeBranch,
      title: prTitle,
      body: buildQuickPRBody(issues, testsPassing, epicNum),
      cwd: worktreePath,
    });
    log.success(`Quick PR created: ${prUrl}`);
    updateSessionManifestForPr(session, prUrl);
  } catch (err) {
    log.error(`Failed to create quick-mode PR: ${err instanceof Error ? err.message : err}`);
    log.warn(`Worktree preserved at ${worktreePath} — branch ${worktreeBranch} holds all quick-mode commits`);
    if (!updateIssueOutcomes(false)) {
      log.error('Quick finalize: one or more failed issue outcomes could not be recorded');
    }
    return { testsPassing, testOutput, merged: false };
  }

  let merged = false;
  if (!testsPassing) {
    log.warn('Skipping quick PR merge: tests are not passing — PR left open for manual review');
  } else if (config.autoMerge) {
    try {
      merged = await mergePR(config.repo, worktreeBranch, 'squash', config.mergeGate);
      if (merged) {
        await refreshSessionWorktree(session, config, projectDir);
      } else {
        log.warn(`Quick PR auto-merge failed: no merge was completed for branch ${worktreeBranch}`);
      }
    } catch (err) {
      log.warn(`Quick PR auto-merge failed: ${err instanceof Error ? err.message : err}`);
    }
  }
  // With auto-merge off, a passing PR to base IS the shipped state — the
  // human merges it. With auto-merge on, only an actual merge counts.
  const shipped = merged || (!config.autoMerge && testsPassing && prUrl !== undefined);
  if (!updateIssueOutcomes(shipped)) {
    log.error('Quick finalize: one or more issue outcomes could not be recorded');
  }

  // Post-merge bookkeeping must never throw out of this function: the caller
  // treats a throw as "nothing shipped" and demotes results — wrong once the
  // merge has landed. Contain cleanup failures to a warning.
  try {
    // The orchestrator owns the shared worktree; clean it up now that the
    // deferred pass is complete. Preserve it when the work didn't merge.
    const cleanup = await cleanupWorktree({
      issueNum: issues[0]?.number ?? 0,
      projectDir,
      autoCleanup: config.autoCleanup,
      preserveIfCommits: !merged,
      worktreePath,
    });
    recordSessionCleanup(session, {
      status: cleanup.status,
      worktreePath: cleanup.path,
      reason: cleanup.reason,
      at: new Date().toISOString(),
    });
  } catch (err) {
    log.warn(`Quick finalize: post-merge cleanup failed (work is shipped and safe): ${err instanceof Error ? err.message : err}`);
  }

  return { testsPassing, testOutput, prUrl, merged };
}

function failureResult(
  issueNum: number,
  title: string,
  startTime: number,
  reason?: PipelineResult['failureReason'],
  agentFailure?: AgentFailure,
): PipelineResult {
  return {
    issueNum,
    title,
    status: 'failure',
    failureReason: reason,
    agentFailure,
    testsPassing: false,
    verifyPassing: false,
    verifySkipped: false,
    duration: Math.round((Date.now() - startTime) / 1000),
    filesChanged: 0,
  };
}

/**
 * Re-queue an issue back to ready state after a transient failure.
 * Restores the label to ready and project status to Todo.
 */
function requeueIssue(config: Config, issueNum: number): void {
  if (config.dryRun) return;
  const labeled = labelIssue(config.repo, issueNum, config.labelReady, 'in-progress');
  const projectUpdated = updateProjectStatus(config.repo, config.project, config.repoOwner, issueNum, 'Todo');
  if (labeled && projectUpdated) {
    log.info(`Issue #${issueNum} re-queued for next run`);
  } else {
    log.warn(`Issue #${issueNum} could not be fully re-queued for the next run`);
  }
}

function loadFileIfExists(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}


/**
 * Extract a one-line test summary from raw test output.
 * Aggregates results across multiple test runners (pytest, Jest, Vitest).
 * Handles concurrent output like: [pytest] 189 passed, [frontend] Tests 6 passed, etc.
 */
function extractTestSummary(testOutput: string): string {
  if (!testOutput) return '';

  let totalPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;

  // Pytest summary line: "189 passed, 1 skipped in 7.05s" or "5 failed, 184 passed"
  // Match the "=== ... ===" summary line format
  for (const match of testOutput.matchAll(/=+\s*(.*?)\s*=+/g)) {
    const line = match[1];
    const passed = line.match(/(\d+) passed/);
    const failed = line.match(/(\d+) failed/);
    const skipped = line.match(/(\d+) skipped/);
    if (passed) totalPassed += parseInt(passed[1], 10);
    if (failed) totalFailed += parseInt(failed[1], 10);
    if (skipped) totalSkipped += parseInt(skipped[1], 10);
  }

  // Jest summary: "Tests:  30 passed, 30 total" or "Tests:  2 failed, 28 passed, 30 total"
  for (const match of testOutput.matchAll(/Tests:\s+(?:(\d+) failed,\s+)?(\d+) passed/g)) {
    if (match[1]) totalFailed += parseInt(match[1], 10);
    totalPassed += parseInt(match[2], 10);
  }

  // Vitest summary: "Tests  6 passed (6)" — uses spaces not colon, has parens
  for (const match of testOutput.matchAll(/Tests\s+(?:(\d+) failed\s+)?(\d+) passed\s+\(\d+\)/g)) {
    if (match[1]) totalFailed += parseInt(match[1], 10);
    totalPassed += parseInt(match[2], 10);
  }

  if (totalPassed === 0 && totalFailed === 0) return '';

  const parts: string[] = [];
  parts.push(`${totalPassed} passed`);
  if (totalFailed > 0) parts.push(`${totalFailed} failed`);
  if (totalSkipped > 0) parts.push(`${totalSkipped} skipped`);
  return parts.join(', ');
}

function buildBatchPRBody(
  issues: Array<{ issueNum: number; title: string }>,
  reviewGate: GateResult,
  testOutput: string,
  testsPassing: boolean,
  epicNum?: number,
): string {
  const testSummary = extractTestSummary(testOutput);
  const reviewStatus = reviewGate.passed ? 'PASS' : 'FAIL';
  const refs = issues.map((i) => `Closes #${i.issueNum}`);
  if (epicNum !== undefined) refs.push(`Part of #${epicNum}`);

  const lines: string[] = [
    refs.join('\n'),
    '',
    '## Summary',
    '',
    `Batch implementation of ${issues.length} issues:`,
    ...issues.map((i) => `- **#${i.issueNum}**: ${i.title}`),
    '',
    '## Test Results',
    '',
    `| Check | Status |`,
    `|-------|--------|`,
    `| Unit tests | ${testsPassing ? 'PASS' : 'FAIL'} |`,
    `| Code review | ${reviewStatus} |`,
  ];

  if (testSummary) {
    lines.push(`| Details | ${testSummary} |`);
  }

  lines.push('');

  if (reviewGate.findings.length > 0) {
    lines.push('## Code Review', '');
    lines.push(reviewGate.summary || 'Review completed');
    lines.push('');
    for (const f of reviewGate.findings) {
      const status = f.fixed ? 'FIXED' : 'OPEN';
      const fileRef = f.file ? ` \`${f.file}\`` : '';
      lines.push(`- **${f.severity.toUpperCase()}** [${status}]${fileRef}: ${f.description}`);
    }
    lines.push('');
  } else {
    lines.push('## Code Review', '', reviewGate.summary || 'No issues found', '');
  }

  lines.push(
    '---',
    `*Automated by [alpha-loop](https://github.com/bradtaylorsf/alpha-loop) · Batch mode · Full logs in \`.alpha-loop/sessions/\`*`,
  );

  return lines.join('\n');
}

export function buildPRBody(
  issueNum: number,
  title: string,
  reviewGate: GateResult,
  testOutput: string,
  testsPassing: boolean,
  verifyPassing: boolean,
  verifySkipped: boolean,
  body: string,
  epicNum?: number,
  webApp?: WebAppPRContext,
): string {
  const testSummary = extractTestSummary(testOutput);

  const verifyStatus = verifySkipped ? 'SKIPPED' : verifyPassing ? 'PASS' : 'FAIL';
  const reviewStatus = reviewGate.passed ? 'PASS' : 'FAIL';

  const refs = [`Closes #${issueNum}`];
  if (epicNum !== undefined) refs.push(`Part of #${epicNum}`);

  const lines: string[] = [
    ...refs,
    '',
    `## Summary`,
    '',
    `Automated implementation of **${title}**`,
    '',
    '## Test Results',
    '',
    `| Check | Status |`,
    `|-------|--------|`,
    `| Unit tests | ${testsPassing ? 'PASS' : 'FAIL'} |`,
    `| Code review | ${reviewStatus} |`,
    `| Verification | ${verifyStatus} |`,
  ];

  if (testSummary) {
    lines.push(`| Details | ${testSummary} |`);
  }

  lines.push('');

  // Code review — structured from gate result
  if (reviewGate.findings.length > 0) {
    lines.push('## Code Review', '');
    lines.push(reviewGate.summary || 'Review completed');
    lines.push('');
    for (const f of reviewGate.findings) {
      const status = f.fixed ? 'FIXED' : 'OPEN';
      const fileRef = f.file ? ` \`${f.file}\`` : '';
      lines.push(`- **${f.severity.toUpperCase()}** [${status}]${fileRef}: ${f.description}`);
    }
    lines.push('');
  } else {
    lines.push('## Code Review', '', reviewGate.summary || 'No issues found', '');
  }

  lines.push(...formatWebAppPRSection(webApp));

  // What to test — from issue body or generic
  const whatToTestMatch = body.match(/## Test Requirements[\s\S]*?(?=\n## |$)/);
  if (whatToTestMatch) {
    lines.push(whatToTestMatch[0].trim(), '');
  }

  // Session log reference
  lines.push(
    '---',
    `*Automated by [alpha-loop](https://github.com/bradtaylorsf/alpha-loop) · Full logs in \`.alpha-loop/sessions/\`*`,
  );

  return lines.join('\n');
}
