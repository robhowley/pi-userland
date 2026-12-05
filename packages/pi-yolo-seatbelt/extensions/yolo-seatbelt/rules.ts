/**
 * Rule definitions for the yolo-seatbelt safety guard.
 *
 * Phase E: Simplified rule IDs - no prefix categories.
 * Pattern: type.name (e.g., "rm-rf-root", "sudo", "push-force")
 */

import { homedir } from 'node:os';

// Literal spelling checks only. No shell, cwd, or filesystem interpretation.
const removalSpan = String.raw`[^\n;&|<>()]*`;
const removalEnd = '(?=$|[ \\t\\n"\'`;|&<>()])';
const recursiveFlag = String.raw`(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)`;
const forceFlag = String.raw`(?:-[A-Za-z]*f[A-Za-z]*|--force)`;
const bulkSuffix = String.raw`/*(?:\*+/?)?`;
const topLevel = String.raw`/(?:[A-Za-z0-9_.-]+)?`;
const macAliases = String.raw`/private/(?:tmp|var|etc)`;
const currentHome = homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function removalPattern(target: string): RegExp {
  const has = (value: string) => `(?=(?:${removalSpan}[ \\t])?${value}${removalEnd})`;
  const operand = `(?:${target}|'${target}'|"${target}")`;
  return new RegExp(String.raw`\brm[ \t]+` + has(recursiveFlag) + has(forceFlag) + has(operand));
}

/** Severity levels for rule enforcement */
export enum RuleSeverity {
  BLOCK = 'block',
  ASK = 'ask',
  ALLOW = 'allow',
}

/**
 * Definition of a single safety rule
 */
export interface RuleDefinition {
  /** Unique identifier for the rule (e.g., "rm-rf-root") */
  id: string;
  /** Regex pattern to match against commands */
  pattern: RegExp;
  /** Default severity when no config override is provided */
  defaultSeverity: RuleSeverity;
  /** Human-readable description of what the rule detects */
  description: string;
}

/**
 * Built-in rule definitions registry
 * All 19 filters in a single flat list
 */

export const BUILTIN_RULES: RuleDefinition[] = [
  // Data loss rules
  {
    id: 'rm-rf-root',
    pattern: removalPattern(
      `(?!${currentHome}${bulkSuffix}${removalEnd})(?:${topLevel}|${macAliases})${bulkSuffix}`,
    ),
    defaultSeverity: RuleSeverity.BLOCK,
    description:
      'Recursive forced removal of /, an ASCII immediate-root name, or a known macOS alias',
  },
  {
    id: 'rm-rf-git',
    pattern: /\brm\s+-rf\s+\.git\b/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'rm -rf .git would delete the git repository',
  },
  {
    id: 'rm-rf-home',
    pattern: removalPattern(`(?:${currentHome}|\\$HOME|\\$\\{HOME\\}|~)${bulkSuffix}`),
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Recursive forced removal of the current home directory or its contents',
  },
  {
    id: 'rm-rf',
    pattern: /\brm\s+-rf\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'rm -rf operations',
  },
  {
    id: 'find-delete',
    pattern: /\bfind\s+.*-delete\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'find with -delete flag',
  },
  {
    id: 'chmod-recursive',
    pattern: /\bchmod\s+-R\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'recursive chmod operations',
  },
  {
    id: 'chown-recursive',
    pattern: /\bchown\s+-R\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'recursive chown operations',
  },
  // Protected path rules
  {
    id: 'path.git',
    pattern: /(?:^|[\s"'=/])\.git(?=$|[\s"'`;|&()<>/=])/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Targets .git directory',
  },
  {
    id: 'path.ssh',
    pattern: /(?:^|[\s"'=/])\.ssh(?=$|[\s"'`;|&()<>/=])/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Targets .ssh directory',
  },
  {
    id: 'path.npmrc',
    pattern: /(?:^|[\s"'=/])\.npmrc(?=$|[\s"'`;|&()<>/=])/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Targets .npmrc file',
  },
  {
    id: 'path.pypirc',
    pattern: /(?:^|[\s"'=/])\.pypirc(?=$|[\s"'`;|&()<>/=])/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Targets .pypirc file',
  },
  {
    id: 'path.netrc',
    pattern: /(?:^|[\s"'=/])\.netrc(?=$|[\s"'`;|&()<>/=])/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Targets .netrc file',
  },
  {
    id: 'path.ssh-key',
    pattern: /\bid_rsa\b|\bid_ed25519\b/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Targets SSH private keys',
  },
  {
    id: 'path.pem',
    pattern: /\b\w+\.pem\b/,
    defaultSeverity: RuleSeverity.BLOCK,
    description: 'Targets .pem certificate files',
  },
  // Trust boundary rules
  {
    id: 'sudo',
    pattern: /\bsudo\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'sudo elevates privileges',
  },
  // Git history rules
  {
    id: 'git.reset-hard',
    pattern: /\bgit\s+reset\s+--hard\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'git reset --hard',
  },
  {
    id: 'git.clean-force',
    pattern: /\bgit\s+clean\s+-\S*[fdx]/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'git clean -f, -d, or -x',
  },
  {
    id: 'git.push-force',
    pattern: /\bgit\s+push\b.*--force(?!-with-lease)/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'git push --force',
  },
  {
    id: 'git.push-force-with-lease',
    pattern: /\bgit\s+push\b.*--force-with-lease/,
    defaultSeverity: RuleSeverity.ALLOW,
    description: 'git push --force-with-lease',
  },
  {
    id: 'git.rebase-interactive',
    pattern: /\bgit\s+rebase\s+-i\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'git rebase -i',
  },
  {
    id: 'git.filter-branch',
    pattern: /\bgit\s+filter-branch\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'git filter-branch',
  },
  {
    id: 'git.update-ref',
    pattern: /\bgit\s+update-ref\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'git update-ref',
  },
  {
    id: 'git.reflog-expire',
    pattern: /\bgit\s+reflog\s+expire\b/,
    defaultSeverity: RuleSeverity.ASK,
    description: 'git reflog expire',
  },
];
