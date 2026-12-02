/**
 * Worktree Manager — create and clean up isolated git worktrees.
 */
import { existsSync, mkdirSync, symlinkSync, readlinkSync, unlinkSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve, basename, relative, isAbsolute } from 'node:path';
import { hostname } from 'node:os';
import { exec, shellQuote } from './shell.js';
import { gitLockPath, withFileLockSync, readLease, isLeaseStale } from './lease.js';
import { resolveFactoryPaths, type Config } from './config.js';
import type { ExecResult } from './shell.js';
import { log } from './logger.js';
import { detectPackageManager } from './init-scan.js';
import { isWaitingFeedbackStatus } from './session-state.js';
import type { SessionStatus } from './session.js';

export { gitLockPath };

export type WorktreeResult = {
  path: string;
  branch: string;
  /** True if the worktree was recovered from a previous session instead of created fresh. */
  resumed: boolean;
};

export type SetupWorktreeOptions = {
  issueNum: number;
  projectDir: string;
  baseBranch: string;
  /** Explicit branch name. Defaults to agent/issue-<N>. */
  branch?: string;
  /** Explicit path under <projectDir>/.worktrees. Defaults to issue-<N>. */
  worktreePath?: string;
  sessionBranch?: string;
  autoMerge?: boolean;
  skipInstall?: boolean;
  setupCommand?: string;
  savedBranch?: string | null;
  savedPath?: string | null;
  /** Permit destructive recovery. Defaults to true for non-factory compatibility. */
  allowDestructive?: boolean;
  /** Revalidate lease-derived permission under the Git lock before destructive commands. */
  checkDestructivePermission?: () => boolean;
  dryRun?: boolean;
};

export type CleanupWorktreeOptions = {
  issueNum: number;
  projectDir: string;
  autoCleanup?: boolean;
  preserveIfCommits?: boolean;
  worktreePath?: string;
  /** Preserve paused/waiting/QA worktrees unless retention explicitly expires them. */
  sessionStatus?: SessionStatus;
  /** Set by retention cleanup when it is intentionally expiring preserved work. */
  retentionExpired?: boolean;
  dryRun?: boolean;
};

export type CleanupWorktreeResult = {
  status: 'removed' | 'preserved' | 'missing' | 'skipped' | 'dry-run';
  path: string;
  reason?: string;
};

export type WorktreePreconditionPhase = 'dependency-install';

export type WorktreeCommandFailure = ExecResult & {
  command: string;
};

/** A setup prerequisite failed before the worktree could enter the build stage. */
export class WorktreePreconditionError extends Error {
  readonly phase: WorktreePreconditionPhase = 'dependency-install';
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly attempts: readonly WorktreeCommandFailure[];

  constructor(attempts: WorktreeCommandFailure[]) {
    const failure = attempts.at(-1);
    if (!failure) {
      throw new Error('WorktreePreconditionError requires at least one failed command');
    }
    const detail = failure.stderr || failure.stdout || 'no command output';
    super(
      `Dependency installation pre-condition failed at "${failure.command}" `
      + `(exit ${failure.exitCode}): ${detail}. `
      + 'Fix the dependency metadata or install command, or set skip_install: true when installation is intentionally unnecessary.',
    );
    this.name = 'WorktreePreconditionError';
    this.command = failure.command;
    this.exitCode = failure.exitCode;
    this.stdout = failure.stdout;
    this.stderr = failure.stderr;
    this.attempts = attempts;
  }
}

const ENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local'];

/** Re-read ownership for every setup attempt; factory workers must own the issue lease. */
export function allowDestructiveWorktreeSetup(config: Pick<Config, 'factory'>, issueNum: number): boolean {
  const workerId = process.env.ALPHA_LOOP_FACTORY_WORKER;
  if (workerId === undefined) return true;
  if (!workerId.trim() || !Number.isInteger(issueNum) || issueNum <= 0) return false;

  const key = `issue-${issueNum}`;
  const lease = readLease(resolveFactoryPaths(config).leasesDir, key);
  if (!lease || lease.key !== key || lease.meta?.issue !== issueNum
    || lease.meta?.workerId !== workerId || lease.hostname !== hostname()
    || lease.workerPid !== process.pid) return false;

  // readLease validates the basic shape; invalid timestamps/ownership fields
  // must also fail closed, including when TTL expiry has been disabled.
  if (!lease.owner || !lease.token || !Number.isInteger(lease.pid) || lease.pid <= 0
    || !Number.isFinite(lease.ttlSeconds) || !Number.isFinite(Date.parse(lease.acquiredAt))
    || !Number.isFinite(Date.parse(lease.refreshedAt))) return false;
  // aliveOverridesTtl is for the supervisor singleton, never issue ownership.
  return !isLeaseStale({ ...lease, aliveOverridesTtl: false });
}

function isInsidePath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveWorktreeLocation(
  projectDir: string,
  issueNum: number,
  requestedPath?: string | null,
): { worktreesDir: string; worktreePath: string; safe: boolean } {
  const worktreesDir = resolve(projectDir, '.worktrees');
  const worktreePath = requestedPath?.trim()
    ? resolve(projectDir, requestedPath)
    : resolve(worktreesDir, `issue-${issueNum}`);
  return {
    worktreesDir,
    worktreePath,
    safe: isInsidePath(worktreesDir, worktreePath),
  };
}

/**
 * Create an isolated git worktree for processing an issue.
 * When autoMerge is enabled and a session branch exists,
 * branches from session branch so changes stack across issues.
 *
 * Handles three resume scenarios:
 * 1. Worktree directory + branch exist → reuse as-is (resume previous work)
 * 2. Branch exists but directory was removed → recreate worktree from existing branch
 * 3. Neither exists → create fresh worktree and branch
 */
export async function setupWorktree(options: SetupWorktreeOptions): Promise<WorktreeResult> {
  const { issueNum, projectDir, baseBranch, sessionBranch, autoMerge, skipInstall, setupCommand, savedBranch, savedPath, dryRun } = options;
  const defaultBranch = `agent/issue-${issueNum}`;
  const explicitBranch = options.branch?.trim();
  const branch = savedBranch?.trim() || explicitBranch || defaultBranch;
  const requestedPath = savedPath?.trim() || options.worktreePath?.trim();
  const { worktreesDir, worktreePath, safe } = resolveWorktreeLocation(projectDir, issueNum, requestedPath);
  const requiresSavedBranch = Boolean(savedBranch?.trim());
  const preservesNamedBranch = requiresSavedBranch || Boolean(explicitBranch);
  const canDestroy = (): boolean => (options.allowDestructive ?? true)
    && (options.checkDestructivePermission?.() ?? true);
  const refuseDestructive = (reason: string): never => {
    throw new Error(`Refusing destructive setup for issue #${issueNum}, branch ${branch}, worktree ${worktreePath}: ${reason}. Requires ownership of the live issue-${issueNum} lease or explicit allowDestructive: true`);
  };

  if (!safe) {
    throw new Error(`Refusing unsafe worktree path outside ${worktreesDir}: ${worktreePath}`);
  }

  log.info(`Creating worktree at ${worktreePath} (branch: ${branch})`);

  if (dryRun) {
    log.dry(`Would create worktree: ${worktreePath}`);
    return { path: worktreePath, branch, resumed: false };
  }

  mkdirSync(worktreesDir, { recursive: true });

  // Every git command below mutates the shared .git directory (refs, the
  // worktree registry, the index lock). Parallel factory workers serialize
  // on one repo-wide lock; dependency install and setup stay outside it.
  const resumed = withFileLockSync(gitLockPath(projectDir), (): boolean => {
    const allowDestructive = canDestroy();
    let reused = false;

    // --- Case 1: Worktree directory exists — check if we can reuse it ---
    if (existsSync(worktreePath)) {
      const branchCheck = exec('git rev-parse --abbrev-ref HEAD', { cwd: worktreePath });
      if (branchCheck.exitCode === 0 && branchCheck.stdout.trim() === branch) {
        const commitCount = worktreeHasCommits(worktreePath);
        log.info(`Reusing existing worktree at ${worktreePath} (${commitCount} commit(s) from previous session)`);
        reused = true;
      } else {
        // Worktree exists but on wrong branch or broken — remove and recreate
        if (!canDestroy()) refuseDestructive('existing worktree is on another branch or cannot be inspected');
        log.warn(`Worktree at ${worktreePath} is on wrong branch, removing...`);
        exec(`git worktree remove ${shellQuote(worktreePath)} --force`, { cwd: projectDir });
        exec('git worktree prune', { cwd: projectDir });
      }
    }

    // --- Case 2: No worktree dir but branch exists (e.g., dir was rm -rf'd but branch persists) ---
    if (!reused && !existsSync(worktreePath)) {
      // Prune first so git doesn't think the branch is still checked out in a deleted worktree
      exec('git worktree prune', { cwd: projectDir });

      const localBranchCheck = exec(`git rev-parse --verify ${shellQuote(branch)}`, { cwd: projectDir });
      if (localBranchCheck.exitCode === 0) {
        log.info(`Found existing branch ${branch}, recreating worktree from it (resuming previous work)`);
        const reuseResult = exec(`git worktree add ${shellQuote(worktreePath)} ${shellQuote(branch)}`, { cwd: projectDir });
        if (reuseResult.exitCode === 0) {
          const commitCount = worktreeHasCommits(worktreePath);
          log.info(`Resumed worktree with ${commitCount} commit(s)`);
          reused = true;
        } else {
          log.warn(`Could not reuse branch ${branch}: ${reuseResult.stderr}`);
          if (preservesNamedBranch) {
            throw new Error(`Failed to recreate worktree from ${branch}: ${reuseResult.stderr}`);
          }
          if (!canDestroy()) refuseDestructive(`could not attach existing branch: ${reuseResult.stderr}`);
          // Can't reuse a disposable issue branch — force-delete and fall through to fresh creation.
          exec(`git branch -D ${shellQuote(branch)}`, { cwd: projectDir });
          exec('git worktree prune', { cwd: projectDir });
        }
      } else if (preservesNamedBranch || !allowDestructive) {
        const fetchResult = exec('git fetch origin', { cwd: projectDir });
        if (!allowDestructive && fetchResult.exitCode !== 0) {
          refuseDestructive(`cannot fetch remote branch safely: ${fetchResult.stderr}`);
        }
        // Query origin directly when cleanup is forbidden: a missing/stale
        // tracking ref does not prove the remote branch is absent. ls-remote
        // exits 2 only when the query succeeded but found no matching ref.
        const remoteBranchCheck = !allowDestructive
          ? exec(`git ls-remote --exit-code --heads origin ${shellQuote(`refs/heads/${branch}`)}`, { cwd: projectDir })
          : exec(`git rev-parse --verify ${shellQuote(`origin/${branch}`)}`, { cwd: projectDir });
        if (!allowDestructive && remoteBranchCheck.exitCode !== 2
          && (remoteBranchCheck.exitCode !== 0 || !remoteBranchCheck.stdout.trim())) {
          refuseDestructive(`cannot determine whether remote branch exists: ${remoteBranchCheck.stderr}`);
        }
        if (remoteBranchCheck.exitCode === 0) {
          if (!allowDestructive) {
            // A plain fetch may exclude this branch (e.g. a single-branch
            // clone). Refresh its tracking ref before resuming, so we never
            // attach to a missing or stale copy of the remote worker's work.
            const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
            const branchFetch = exec(`git fetch origin ${shellQuote(refspec)}`, { cwd: projectDir });
            if (branchFetch.exitCode !== 0) {
              refuseDestructive(`cannot fetch remote issue branch safely: ${branchFetch.stderr}`);
            }
          }
          log.info(`Found remote branch origin/${branch}, recreating worktree from it (resuming previous work)`);
          const remoteReuseResult = exec(`git worktree add ${shellQuote(worktreePath)} -b ${shellQuote(branch)} ${shellQuote(`origin/${branch}`)}`, { cwd: projectDir });
          if (remoteReuseResult.exitCode === 0) {
            const commitCount = worktreeHasCommits(worktreePath);
            log.info(`Resumed worktree with ${commitCount} commit(s)`);
            reused = true;
          } else {
            if (!allowDestructive) refuseDestructive(`could not recover origin/${branch}: ${remoteReuseResult.stderr}`);
            throw new Error(`Failed to recreate worktree from origin/${branch}: ${remoteReuseResult.stderr}`);
          }
        }
      }
    }

    // --- Case 3: Fresh creation (no existing worktree or branch) ---
    if (!reused) {
      if (requiresSavedBranch) {
        throw new Error(`Saved resume branch ${branch} was not found; cannot recreate paused worktree without losing context`);
      }

      // Issue branches are disposable between fresh runs. Explicitly named
      // branches (notably session branches) must never delete their remote.
      if (allowDestructive && !explicitBranch) {
        if (!canDestroy()) refuseDestructive('issue lease ownership changed before remote branch cleanup');
        exec(`git push origin --delete ${shellQuote(branch)}`, { cwd: projectDir });
      }

      // Determine source branch: use session branch when auto-merging and it exists
      let fromBranch = baseBranch;
      if (autoMerge && sessionBranch && sessionBranch !== baseBranch) {
        const remoteCheck = exec(`git rev-parse --verify ${shellQuote(`origin/${sessionBranch}`)}`, { cwd: projectDir });
        const localCheck = exec(`git rev-parse --verify ${shellQuote(sessionBranch)}`, { cwd: projectDir });
        if (remoteCheck.exitCode === 0 || localCheck.exitCode === 0) {
          fromBranch = sessionBranch;
        }
      }

      // Fetch latest
      const fetchResult = exec('git fetch origin', { cwd: projectDir });
      if (!allowDestructive && fetchResult.exitCode !== 0) {
        refuseDestructive(`cannot fetch source branch safely: ${fetchResult.stderr}`);
      }

      // Create worktree from the appropriate branch (try origin/ first, fall back to local)
      log.info(`Branching worktree from: ${fromBranch}`);
      const remoteResult = exec(
        `git worktree add ${shellQuote(worktreePath)} -b ${shellQuote(branch)} ${shellQuote(`origin/${fromBranch}`)}`,
        { cwd: projectDir },
      );
      if (remoteResult.exitCode !== 0) {
        const localResult = exec(
          `git worktree add ${shellQuote(worktreePath)} -b ${shellQuote(branch)} ${shellQuote(fromBranch)}`,
          { cwd: projectDir },
        );
        if (localResult.exitCode !== 0) {
          throw new Error(`Failed to create worktree from ${fromBranch}: ${localResult.stderr}`);
        }
        log.info(`Created worktree from local ${fromBranch}`);
      } else {
        log.info(`Created worktree from origin/${fromBranch}`);
      }

      // Defensive: a fresh worktree branched from the base/session branch must not
      // carry a pause-request artifact. If one was accidentally committed to the
      // branch, it would falsely pause every subsequent issue with a stale reason.
      // (Resumed worktrees are intentionally left untouched above.)
      const stalePauseRequest = join(worktreePath, 'alpha-loop-pause-request.json');
      if (existsSync(stalePauseRequest)) {
        log.warn('Removing committed alpha-loop-pause-request.json from fresh worktree (should be gitignored)');
        unlinkSync(stalePauseRequest);
      }
    }

    return reused;
  });

  // --- Post-creation setup (runs for both fresh and resumed worktrees) ---

  // Symlink env files from main repo to worktree (gitignored files don't exist in worktrees)
  for (const envFile of ENV_FILES) {
    const src = join(projectDir, envFile);
    const dest = join(worktreePath, envFile);
    if (existsSync(src)) {
      // Remove existing file/symlink if present
      if (existsSync(dest)) {
        try { unlinkSync(dest); } catch { /* ignore */ }
      }
      symlinkSync(src, dest);
      log.info(`Symlinked ${envFile} to worktree`);
    }
  }

  // Set COMPOSE_PROJECT_NAME so Docker doesn't use "issue-N" as project name
  ensureComposeProjectName(worktreePath, projectDir);

  // Install dependencies only for projects with recognized package metadata.
  const hasPackageMetadata = detectPackageManager(worktreePath) !== 'unknown';
  if (!skipInstall && hasPackageMetadata) {
    log.info('Installing dependencies in worktree...');
    const frozenCommand = 'pnpm install --frozen-lockfile';
    const installResult = exec(frozenCommand, { cwd: worktreePath });
    if (installResult.exitCode !== 0) {
      // Fall back to regular install
      const fallbackCommand = 'pnpm install';
      const fallback = exec(fallbackCommand, { cwd: worktreePath });
      if (fallback.exitCode !== 0) {
        throw new WorktreePreconditionError([
          { command: frozenCommand, ...installResult },
          { command: fallbackCommand, ...fallback },
        ]);
      }
    }
  } else if (!skipInstall) {
    log.info('Skipping dependency installation: no package.json or recognized lockfile found at worktree root');
  }

  // Run custom setup command (e.g., Python venv, Ruby bundler, Go modules)
  if (setupCommand) {
    log.info(`Running setup command: ${setupCommand}`);
    const setupResult = exec(setupCommand, { cwd: worktreePath });
    if (setupResult.exitCode !== 0) {
      throw new Error(`Setup command failed (exit ${setupResult.exitCode}): ${setupCommand}`);
    }
  }

  log.info(`Worktree ready at ${worktreePath}${resumed ? ' (resumed)' : ''}`);
  return { path: worktreePath, branch, resumed };
}

/**
 * Check if a worktree branch has commits ahead of its fork point.
 * Uses git's merge-base to find where the branch diverged from any known remote branch.
 * Returns the count of commits that would be lost if the worktree were removed.
 */
export function worktreeHasCommits(worktreePath: string): number {
  if (!existsSync(worktreePath)) return 0;
  // Find the fork point: where this branch diverged from its nearest remote ancestor
  const forkPoint = exec('git merge-base --fork-point HEAD @{upstream} 2>/dev/null', { cwd: worktreePath });
  const base = forkPoint.exitCode === 0 && forkPoint.stdout.trim()
    ? forkPoint.stdout.trim()
    // Fallback: find merge-base with origin/HEAD or origin/main
    : exec('git merge-base HEAD origin/HEAD 2>/dev/null || git merge-base HEAD origin/main 2>/dev/null', { cwd: worktreePath }).stdout.trim();
  if (!base) return 0;
  const result = exec(`git rev-list --count "${base}..HEAD"`, { cwd: worktreePath });
  return parseInt(result.stdout.trim(), 10) || 0;
}

/**
 * Remove a worktree. Keeps the branch (needed for PR).
 * When preserveIfCommits is true and the worktree has commits, skip cleanup
 * so the user can recover the work with `alpha-loop resume`.
 */
export async function cleanupWorktree(options: CleanupWorktreeOptions): Promise<CleanupWorktreeResult> {
  const {
    issueNum,
    projectDir,
    autoCleanup = true,
    preserveIfCommits = false,
    sessionStatus,
    retentionExpired = false,
    dryRun,
  } = options;
  const worktreePath = options.worktreePath
    ? resolve(projectDir, options.worktreePath)
    : resolve(projectDir, '.worktrees', `issue-${issueNum}`);
  const worktreesDir = resolve(projectDir, '.worktrees');

  if (!isInsidePath(worktreesDir, worktreePath)) {
    log.warn(`Refusing to clean unsafe worktree path outside ${worktreesDir}: ${worktreePath}`);
    return { status: 'skipped', path: worktreePath, reason: 'unsafe-worktree-path' };
  }

  if (!autoCleanup) {
    log.info('Skipping worktree cleanup (autoCleanup=false)');
    return { status: 'skipped', path: worktreePath, reason: 'autoCleanup=false' };
  }

  if (dryRun) {
    log.dry(`Would clean up worktree: ${worktreePath}`);
    return { status: 'dry-run', path: worktreePath };
  }

  const shouldPreserveForStatus = sessionStatus !== undefined
    && isWaitingFeedbackStatus(sessionStatus)
    && !retentionExpired;
  if (shouldPreserveForStatus) {
    log.warn(`Preserving ${sessionStatus} worktree at: ${worktreePath}`);
    return { status: 'preserved', path: worktreePath, reason: `session-status:${sessionStatus}` };
  }

  if (preserveIfCommits && existsSync(worktreePath)) {
    const commitCount = worktreeHasCommits(worktreePath);
    if (commitCount > 0) {
      log.warn(`Preserving worktree with ${commitCount} commit(s) at: ${worktreePath}`);
      log.warn('Recover with: alpha-loop resume');
      return { status: 'preserved', path: worktreePath, reason: `commits:${commitCount}` };
    }
  }

  if (existsSync(worktreePath)) {
    log.info(`Removing worktree: ${worktreePath}`);
    // Same repo-wide git lock as setupWorktree: a concurrent `worktree prune`
    // could otherwise drop another worker's half-registered worktree.
    withFileLockSync(gitLockPath(projectDir), () => {
      const result = exec(`git worktree remove ${shellQuote(worktreePath)} --force`, { cwd: projectDir });
      if (result.exitCode !== 0) {
        log.warn('Could not remove worktree cleanly, forcing...');
        exec(`rm -rf ${shellQuote(worktreePath)}`, { cwd: projectDir });
        exec('git worktree prune', { cwd: projectDir });
      }
    });
    log.info('Worktree cleaned up');
    return { status: 'removed', path: worktreePath };
  }

  log.info('Worktree already missing');
  return { status: 'missing', path: worktreePath };
}

/**
 * Docker Compose project name for a checkout: `<repo>` for the main checkout,
 * `<repo>-<worktree dir>` (e.g. "alpha-loop-issue-42") for a worktree, so
 * parallel workers get separate containers, networks, and volumes instead of
 * fighting over one shared compose project. Compose requires lowercase
 * [a-z0-9_-], so the name is normalized.
 */
export function composeProjectName(worktreePath: string, projectDir: string): string {
  const repo = basename(resolve(projectDir));
  const raw = resolve(worktreePath) === resolve(projectDir) ? repo : `${repo}-${basename(worktreePath)}`;
  const normalized = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '');
  return normalized || 'alpha-loop';
}

/**
 * Ensure COMPOSE_PROJECT_NAME is set in the worktree's .env file
 * so Docker Compose doesn't use the bare worktree directory name (e.g., "issue-2")
 * as the project name, and parallel worktrees don't share one compose project.
 */
function ensureComposeProjectName(worktreePath: string, projectDir: string): void {
  const repoName = composeProjectName(worktreePath, projectDir);
  const envPath = join(worktreePath, '.env');

  // Check if .env already has COMPOSE_PROJECT_NAME
  if (existsSync(envPath)) {
    // If it's a symlink, we can't modify it — check if the source has the var
    try {
      readlinkSync(envPath);
      // It's a symlink — check if the source .env already has COMPOSE_PROJECT_NAME
      const content = readFileSync(envPath, 'utf-8');
      if (content.includes('COMPOSE_PROJECT_NAME')) return;
      // Source doesn't have it — create a .env.compose override instead
      const composePath = join(worktreePath, '.env.compose');
      writeFileSync(composePath, `COMPOSE_PROJECT_NAME=${repoName}\n`);
      log.info(`Set COMPOSE_PROJECT_NAME=${repoName} in .env.compose`);
      return;
    } catch {
      // Not a symlink — safe to check/append
      const content = readFileSync(envPath, 'utf-8') ?? '';
      if (content.includes('COMPOSE_PROJECT_NAME')) return;
      appendFileSync(envPath, `\nCOMPOSE_PROJECT_NAME=${repoName}\n`);
      log.info(`Added COMPOSE_PROJECT_NAME=${repoName} to .env`);
      return;
    }
  }

  // No .env at all — create one with just COMPOSE_PROJECT_NAME
  writeFileSync(envPath, `COMPOSE_PROJECT_NAME=${repoName}\n`);
  log.info(`Created .env with COMPOSE_PROJECT_NAME=${repoName}`);
}
