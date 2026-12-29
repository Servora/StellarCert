#!/usr/bin/env node
// Runs `npm audit` across the root, backend, and frontend packages and fails
// on any high/critical advisory that isn't recorded in the `.audit-ci.json`
// allowlist at the repo root (see .github/SECURITY.md#dependency-audit-waivers).
import { execSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../..');
const allowlistPath = path.join(repoRoot, '.audit-ci.json');

function loadAllowlist() {
  if (!existsSync(allowlistPath)) return new Set();
  const parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  return new Set(parsed.allowlist ?? []);
}

function runAudit(cwd) {
  try {
    execSync('npm audit --audit-level=high --json', { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    return { advisories: [] };
  } catch (err) {
    const output = err.stdout?.toString() ?? '{}';
    let json;
    try {
      json = JSON.parse(output);
    } catch {
      // npm audit printed something unparsable; fail closed.
      console.error(err.stderr?.toString() ?? output);
      process.exitCode = 1;
      return { advisories: [] };
    }
    const advisories = Object.values(json.vulnerabilities ?? {}).filter((v) =>
      ['high', 'critical'].includes(v.severity),
    );
    return { advisories };
  }
}

const allowlist = loadAllowlist();
const workspaces = ['.', 'backend', 'frontend'];
let failed = false;

for (const ws of workspaces) {
  const cwd = path.join(repoRoot, ws);
  const { advisories } = runAudit(cwd);
  for (const advisory of advisories) {
    const id = advisory.via?.find((v) => typeof v === 'object')?.source ?? advisory.name;
    const key = `${ws}:${advisory.name}`;
    if (allowlist.has(advisory.name) || allowlist.has(key)) {
      console.warn(`::warning::[${ws}] waived advisory in ${advisory.name} (${advisory.severity}) — id ${id}`);
      continue;
    }
    console.error(`[${ws}] unwaived ${advisory.severity} advisory in ${advisory.name} — id ${id}`);
    failed = true;
  }
}

if (failed) {
  console.error('\nSecurity audit failed: unwaived high/critical advisories found. See .github/SECURITY.md#dependency-audit-waivers.');
  process.exit(1);
}

console.log('Security audit passed (no unwaived high/critical advisories).');
