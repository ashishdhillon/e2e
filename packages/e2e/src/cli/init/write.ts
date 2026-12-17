/** The writes `e2e init` makes once every question is answered, each reported as it lands, and the `.gitignore` plan among them. */

import * as clack from '@clack/prompts';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execCommand, type PackageManager } from '../../internal/package-manager.ts';
import { DOCS_URL } from '../docs-url.ts';
import { writeAgentInstructions, type InstructionsPlan } from './agent-instructions.ts';
import { describeCopy, linkReplaces, type SkillInstall, writeSkillCopy } from './agent-skill.ts';
import type { McpRegistration } from './mcp-config.ts';

const CACHE_IGNORE_ENTRY = '.e2e/cache/';

const GITIGNORE_ENTRIES = [
  'node_modules/',
  '.e2e/results/',
  CACHE_IGNORE_ENTRY,
  '.e2e/sessions/',
  '.e2e/report.json',
  '.e2e/result-cache.json',
  '.e2e/dependency-graph.json',
  '.e2e/ai-trace.json',
  '.e2e/timings.json',
  '.e2e/junit.xml',
  '.e2e/summary.md',
  '.e2e/ctrf.json',
  '.e2e/logs/',
  '.e2e/videos/',
];

/** A project file init creates or rewrites whole. */
export interface PlannedFile {
  readonly relative: string;
  readonly content: string;
  readonly existing: boolean;
}

/** The project's `.gitignore` and the entries init would append to it. */
export interface GitignorePlan {
  readonly path: string;
  readonly existing: string;
  readonly missing: readonly string[];
}

/** Reads the project's `.gitignore` and names the entries it lacks; writes nothing. */
export function planGitignore(cwd: string): GitignorePlan {
  const file = path.join(cwd, '.gitignore');
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  return { path: file, existing, missing: GITIGNORE_ENTRIES.filter((entry) => !lines.includes(entry)) };
}

/** Everything `writeChanges` puts on disk, already decided. */
export interface InitWrites {
  readonly cwd: string;
  readonly manager: PackageManager;
  readonly files: readonly PlannedFile[];
  /** The locations the user chose, which may be none, and the installs that go ahead in them. */
  readonly skillDirs: readonly string[];
  readonly skillInstalls: readonly SkillInstall[];
  readonly instructions: InstructionsPlan;
  readonly mcpFiles: readonly string[];
  readonly mcpRegistrations: readonly McpRegistration[];
  readonly gitignore: GitignorePlan;
}

/** Writes everything but the CI pipeline, which waits for the install. */
export function writeChanges(writes: InitWrites): void {
  const { cwd } = writes;
  // The first write; a directory named on the command line comes into being here.
  mkdirSync(cwd, { recursive: true });
  for (const file of writes.files) {
    const absolute = path.join(cwd, file.relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, file.content, 'utf8');
    clack.log.success(`${file.existing ? 'Updated' : 'Created'} ${file.relative}`);
  }
  for (const skill of writes.skillInstalls) writeSkill(cwd, skill);
  if (writes.skillDirs.length === 0) {
    clack.log.info(
      `Skipped the agent skill; install it later with ${execCommand(writes.manager, 'e2e init --yes --skills .agents/skills,.claude/skills --mcp none')} or read node_modules/e2e/skills/e2e/SKILL.md`,
    );
  }
  for (const { write, error } of writeAgentInstructions(writes.instructions)) {
    if (error === undefined) clack.log.success(`${write.existing ? 'Updated' : 'Created'} ${write.relative} (e2e skill pointer)`);
    else clack.log.warn(`Could not update ${write.relative} (${error}); add the line: ${write.line}`);
  }
  for (const registration of writes.mcpRegistrations) {
    mkdirSync(path.dirname(registration.absolute), { recursive: true });
    writeFileSync(registration.absolute, registration.content, 'utf8');
    clack.log.success(`${registration.existing ? 'Updated' : 'Created'} ${registration.relative} (e2e mcp server)`);
    if (registration.relative === '.codex/config.toml') {
      clack.log.info('Codex loads project MCP settings only in trusted projects; start a new Codex session after installing dependencies.');
    }
  }
  if (writes.mcpFiles.length === 0) {
    clack.log.info('Skipped the MCP server; register it later with: e2e init --yes --skills none --mcp .codex/config.toml,.mcp.json,.cursor/mcp.json');
  }
  writeGitignore(writes.gitignore);
}

/** Installs one agent skill as a link or a copy, removing the stale links it replaces first. */
function writeSkill(cwd: string, skill: SkillInstall): void {
  for (const link of skill.links) unlinkSync(path.join(cwd, link.relative));
  if (skill.kind === 'link') {
    const absolute = path.join(cwd, skill.relative);
    if (skill.existing) rmSync(absolute, { recursive: true });
    mkdirSync(path.dirname(absolute), { recursive: true });
    symlinkSync(skill.target, absolute, process.platform === 'win32' ? 'junction' : 'dir');
    clack.log.success(`Linked ${skill.relative} -> ${skill.target}${linkReplaces(skill, 'replaced')}`);
    return;
  }
  writeSkillCopy(cwd, skill);
  const verb = skill.links.length > 0 ? 'Replaced' : skill.existing ? 'Updated' : 'Created';
  clack.log.success(`${verb} ${skill.relative}/ (${describeCopy(skill)})`);
}

/** Appends the missing entries, and says the replay cache is ignored when that entry is new. */
function writeGitignore({ path: file, existing, missing }: GitignorePlan): void {
  if (missing.length === 0) return;
  const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n';
  writeFileSync(file, `${existing}${prefix}${missing.join('\n')}\n`, 'utf8');
  clack.log.success(`Updated .gitignore (${missing.length} entries)`);
  if (missing.includes(CACHE_IGNORE_ENTRY)) {
    clack.log.info(`${CACHE_IGNORE_ENTRY} is ignored; committing agent.act replays is opt-in, see ${DOCS_URL}/cache#commit-the-replay-cache`);
  }
}
