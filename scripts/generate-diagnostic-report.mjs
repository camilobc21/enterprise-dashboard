#!/usr/bin/env node
/**
 * scripts/generate-diagnostic-report.mjs
 *
 * Regenerates DIAGNOSTIC_REPORT.json from the CURRENT state of the repo.
 *
 * Replaces the obsolete Manus-era scripts/diagnostic.mjs, which checked
 * infrastructure that no longer exists (.manus-logs/, .project-config.json,
 * Manus OAuth) and produced misleading numbers:
 *   - it only looked at `dependencies`, so it reported "Dependency vite is
 *     NOT installed" even though vite lives in `devDependencies`;
 *   - checkLogs() double-counted: regex pattern matches PLUS every line
 *     containing "ERROR" were summed, which inflated the old report to
 *     "1300 server errors";
 *   - it wrote no metadata (no date, no commit, no generator version) and
 *     embedded absolute /home/ubuntu paths, so reports were not comparable.
 *
 * What this generator does (all checks run for real, locally):
 *   1. Project structure: required files exist.
 *   2. package.json: required scripts exist; required deps exist in
 *      `dependencies` OR `devDependencies`.
 *   3. Environment variables: documented in `.env.example`, and set or not
 *      in the current process env. Only presence is recorded — values are
 *      NEVER printed or written to the report.
 *   4. Migrations: drizzle/*.sql files vs drizzle/meta/_journal.json.
 *      "Applied against a live MySQL" is NOT claimed here: without a live
 *      database the generator records that as `notVerified`, never as pass.
 *   5. Typecheck:   node_modules/.bin/tsc --noEmit
 *   6. Node tests:  node_modules/.bin/vitest run
 *   7. Flask tests: python3 -m unittest discover -s tests -v
 *   8. Lint:        node_modules/.bin/eslint .
 *   9. Build:       node_modules/.bin/vite build
 *  10. Runtime logs: there are no server/browser/network logs in this repo
 *      anymore, and no live server is started by this script, so server
 *      errors and browser console errors CANNOT be measured from a static
 *      checkout. They are recorded as `notVerified` — never as 0.
 *
 * Output: DIAGNOSTIC_REPORT.json at the repo root, keeping the old report's
 * top-level shape (errors / warnings / info / passed, as string lists) for
 * comparability, plus a `meta` block and a `notVerified` list and a
 * machine-readable `checks` array with one entry per check.
 *
 * Usage:
 *   node scripts/generate-diagnostic-report.mjs [--out <path>]
 *
 * Exit code: 1 when any check reports an error, 0 otherwise.
 * Requires: node_modules installed (tsc, vitest, eslint, vite) and python3
 * with the Flask test deps for section 7; if a binary is missing the check
 * is recorded as an error with the cause, not skipped silently.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

const GENERATED_AT = new Date().toISOString();
const REPORT_VERSION = 2;

// ---------------------------------------------------------------------------
// Report state (keeps the v1 top-level shape for comparability)
// ---------------------------------------------------------------------------
const report = {
  meta: {
    reportVersion: REPORT_VERSION,
    generatedAt: GENERATED_AT,
    generator: 'scripts/generate-diagnostic-report.mjs',
    repository: 'camilobc21/enterprise-dashboard',
    branch: gitInfo('rev-parse --abbrev-ref HEAD'),
    commit: gitInfo('rev-parse --short HEAD'),
    nodeVersion: process.version,
    note: 'v1 (July 2026) counted Manus-era logs that no longer exist and double-counted log lines; its 1300 server errors / 26 console errors are NOT comparable to this report. See notVerified for what this static run cannot measure.',
  },
  errors: [],
  warnings: [],
  info: [],
  passed: [],
  notVerified: [],
  checks: [],
};

function gitInfo(args) {
  try {
    const r = spawnSync('git', args.split(' '), { cwd: projectRoot, encoding: 'utf-8', timeout: 15000 });
    return r.status === 0 ? r.stdout.trim() : 'unknown';
  } catch {
    return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const SECRET_KEY = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL)/i;
function redact(text) {
  // Never let a secret value leak into the report through tool output.
  return String(text)
    .split('\n')
    .map((line) => (SECRET_KEY.test(line) && /=|:/.test(line) ? line.replace(/([=:]\s*).+$/, '$1[redacted]') : line))
    .join('\n');
}
function tail(text, maxLines = 25) {
  const lines = redact(text).split('\n');
  return lines.length > maxLines ? `... (${lines.length - maxLines} more lines)\n${lines.slice(-maxLines).join('\n')}` : lines.join('\n');
}
function record(name, status, detail) {
  // status: 'pass' | 'error' | 'warning' | 'notVerified'
  report.checks.push({ name, status, detail });
  const msg = `${name}: ${detail}`;
  if (status === 'pass') report.passed.push(msg);
  else if (status === 'error') report.errors.push(msg);
  else if (status === 'warning') report.warnings.push(msg);
  else report.notVerified.push(msg);
  const mark = { pass: 'PASS', error: 'ERROR', warning: 'WARN', notVerified: 'NOT VERIFIED' }[status];
  console.log(`[${mark}] ${msg}`);
}

function runCommand(name, cmd, args, opts = {}) {
  const started = Date.now();
  const result = spawnSync(cmd, args, {
    cwd: projectRoot,
    encoding: 'utf-8',
    timeout: opts.timeoutMs ?? 180000,
    maxBuffer: 10 * 1024 * 1024,
  });
  const durationMs = Date.now() - started;
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  return { ...result, output, durationMs };
}

function localBin(name) {
  const p = path.join(projectRoot, 'node_modules', '.bin', name);
  return fs.existsSync(p) ? p : null;
}

// ---------------------------------------------------------------------------
// 1. Project structure
// ---------------------------------------------------------------------------
function checkStructure() {
  console.log('\n== 1. Project structure ==');
  const required = [
    'package.json',
    'tsconfig.json',
    'vite.config.ts',
    'eslint.config.js',
    'server/_core/index.ts',
    'server/_core/env.ts',
    'client/src/App.tsx',
    'drizzle/schema.ts',
    'app.py',
    'requirements.txt',
    'tests/test_flask_api.py',
    'esp32_wifi_dashboard.ino',
    'Dockerfile',
    'Dockerfile.flask',
    'docker-compose.yml',
    'render.yaml',
    '.env.example',
    'docs/api.md',
    'README.md',
  ];
  for (const rel of required) {
    const p = path.join(projectRoot, rel);
    if (fs.existsSync(p)) record(`structure:${rel}`, 'pass', 'exists');
    else record(`structure:${rel}`, 'error', `NOT FOUND at ${p}`);
  }
}

// ---------------------------------------------------------------------------
// 2. package.json: scripts + dependencies (deps OR devDeps)
// ---------------------------------------------------------------------------
function checkPackageJson() {
  console.log('\n== 2. package.json ==');
  const pkgPath = path.join(projectRoot, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  } catch (e) {
    record('package.json:parse', 'error', `Failed to parse package.json: ${e.message}`);
    return;
  }
  for (const script of ['dev', 'build', 'start', 'check', 'lint', 'test', 'seed']) {
    if (pkg.scripts?.[script]) record(`package.json:script:${script}`, 'pass', `"${script}" script exists`);
    else record(`package.json:script:${script}`, 'error', `missing "${script}" script`);
  }
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  for (const dep of ['express', '@trpc/server', 'react', 'vite', 'vitest', 'typescript', 'eslint', 'drizzle-orm', 'mysql2', 'helmet', 'pino']) {
    if (allDeps[dep]) record(`package.json:dep:${dep}`, 'pass', `${dep} ${allDeps[dep]} (dependencies or devDependencies)`);
    else record(`package.json:dep:${dep}`, 'error', `${dep} is NOT installed (checked dependencies and devDependencies)`);
  }
  if (pkg.dependencies?.vite) record('package.json:vite-location', 'info', 'vite is a runtime dependency');
  else if (pkg.devDependencies?.vite) record('package.json:vite-location', 'info', 'vite is a devDependency (correct: the v1 report wrongly flagged this as missing)');
}

// ---------------------------------------------------------------------------
// 3. Environment variables: documented in .env.example + set in process env
//    Presence only — values are never recorded.
// ---------------------------------------------------------------------------
function checkEnvVars() {
  console.log('\n== 3. Environment variables ==');
  const examplePath = path.join(projectRoot, '.env.example');
  let documented = [];
  try {
    const content = fs.readFileSync(examplePath, 'utf-8');
    documented = [...content.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
  } catch (e) {
    record('env:.env.example', 'error', `Cannot read .env.example: ${e.message}`);
    return;
  }
  record('env:.env.example', 'pass', `${documented.length} variables documented in .env.example`);

  // Required at runtime (server/_core/env.ts validates, exits 1 if missing;
  // app.py reads ESP32_API_KEY / DASHBOARD_ORIGINS / WIFI_OWNER_EMAIL).
  const required = ['DATABASE_URL', 'JWT_SECRET', 'ESP32_API_KEY', 'FLASK_API_URL', 'ADMIN_EMAIL'];
  const recommended = ['NODE_ENV', 'PORT', 'DASHBOARD_ORIGINS', 'WIFI_OWNER_EMAIL'];
  // Legacy Manus-era vars still referenced by server/_core/env.ts but no
  // longer backed by Manus infrastructure; report separately, not as errors.
  const legacy = ['VITE_APP_ID', 'OAUTH_SERVER_URL', 'OWNER_OPEN_ID'];
  for (const name of required) {
    if (process.env[name]?.trim()) record(`env:${name}`, 'pass', 'set in process environment');
    else record(`env:${name}`, 'warning', `NOT set in this environment (server/_core/env.ts will exit 1 at startup without it; set it from .env.example — value not shown)`);
  }
  for (const name of recommended) {
    if (process.env[name]?.trim()) record(`env:${name}`, 'pass', 'set in process environment');
    else record(`env:${name}`, 'info', `not set in this environment (optional; see .env.example)`);
  }
  for (const name of legacy) {
    const doc = documented.includes(name) ? 'documented in .env.example' : 'NOT in .env.example';
    const set = process.env[name]?.trim() ? 'set' : 'not set';
    record(`env:legacy:${name}`, 'info', `legacy Manus-era variable (${doc}, ${set}); still read by server/_core/env.ts but Manus OAuth no longer exists`);
  }
}

// ---------------------------------------------------------------------------
// 4. Migrations: files on disk vs drizzle journal (NOT live-DB state)
// ---------------------------------------------------------------------------
function checkMigrations() {
  console.log('\n== 4. Migrations ==');
  const dir = path.join(projectRoot, 'drizzle');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort() : [];
  record('migrations:files', files.length > 0 ? 'pass' : 'error', `${files.length} migration file(s) in drizzle/: ${files.join(', ') || 'none'}`);
  let journalTags = [];
  try {
    const journal = JSON.parse(fs.readFileSync(path.join(dir, 'meta', '_journal.json'), 'utf-8'));
    journalTags = (journal.entries ?? []).map((e) => e.tag);
  } catch (e) {
    record('migrations:journal', 'error', `Cannot read drizzle/meta/_journal.json: ${e.message}`);
    return;
  }
  const missingInJournal = files.map((f) => f.replace(/\.sql$/, '')).filter((t) => !journalTags.includes(t));
  const missingOnDisk = journalTags.filter((t) => !files.includes(`${t}.sql`));
  if (missingInJournal.length === 0 && missingOnDisk.length === 0) {
    record('migrations:journal-match', 'pass', `journal and files agree on ${journalTags.length} migration(s), latest ${journalTags[journalTags.length - 1] ?? 'none'}`);
  } else {
    if (missingInJournal.length) record('migrations:journal-match', 'error', `files without journal entry: ${missingInJournal.join(', ')}`);
    if (missingOnDisk.length) record('migrations:journal-match', 'error', `journal entries without file: ${missingOnDisk.join(', ')}`);
  }
  if (journalTags.includes('0007_revoked_sessions')) {
    record('migrations:0007_revoked_sessions', 'pass', 'migration 0007_revoked_sessions exists (required: login fails without the revoked_sessions table)');
  } else {
    record('migrations:0007_revoked_sessions', 'error', 'migration 0007_revoked_sessions is MISSING (login/session revocation requires it)');
  }
  record(
    'migrations:applied-to-live-db',
    'notVerified',
    'Whether these migrations are applied to a real MySQL database was NOT checked: no live database is reachable from this static run. Verify with `pnpm db:push` / `drizzle-kit migrate` against the target database before deploying.',
  );
}

// ---------------------------------------------------------------------------
// 5-9. Real command checks (tsc, vitest, Flask tests, eslint, vite build)
// ---------------------------------------------------------------------------
function checkCommand({ key, title, bin, args, timeoutMs, parse }) {
  console.log(`\n== ${title} ==`);
  if (bin && !localBin(bin) && !fs.existsSync(bin)) {
    record(key, 'error', `binary "${bin}" not found — run the package manager install first (node_modules missing or incomplete)`);
    return;
  }
  const cmd = bin ? localBin(bin) ?? bin : args[0];
  const cmdArgs = bin ? args : args.slice(1);
  const r = runCommand(key, cmd, cmdArgs, { timeoutMs });
  const outcome = parse(r);
  record(key, outcome.status, `${outcome.summary} (exit ${r.status ?? 'killed/timeout'}, ${r.durationMs} ms)${outcome.detail ? `\n${tail(outcome.detail || r.output)}` : ''}`);
}

function runRealChecks() {
  const tsc = localBin('tsc');
  if (!tsc) {
    record('typecheck:tsc', 'error', 'node_modules/.bin/tsc not found — dependencies are not installed');
  } else {
    checkCommand({
      key: 'typecheck:tsc',
      title: '5. Typecheck (tsc --noEmit)',
      bin: 'tsc',
      args: ['--noEmit'],
      timeoutMs: 240000,
      parse: (r) => {
        if (r.status === 0) return { status: 'pass', summary: 'tsc --noEmit: no type errors' };
        const count = (r.output.match(/error TS\d+/g) || []).length;
        return { status: 'error', summary: `tsc --noEmit: ${count || 'unknown number of'} type error(s)`, detail: r.output };
      },
    });
  }

  const vitest = localBin('vitest');
  if (!vitest) {
    record('tests:vitest', 'error', 'node_modules/.bin/vitest not found — dependencies are not installed');
  } else {
    checkCommand({
      key: 'tests:vitest',
      title: '6. Node tests (vitest run)',
      bin: 'vitest',
      args: ['run'],
      timeoutMs: 300000,
      parse: (r) => {
        const files = r.output.match(/Test Files\s+(\d+) passed(?: \((\d+)\))?/);
        const tests = r.output.match(/Tests\s+(\d+) passed(?: \((\d+)\))?/);
        if (r.status === 0 && tests) return { status: 'pass', summary: `vitest: ${tests[1]} test(s) passed in ${files?.[1] ?? '?'} file(s)` };
        return { status: 'error', summary: `vitest run failed${tests ? ` (${tests[1]} passed)` : ''}`, detail: r.output };
      },
    });
  }

  checkCommand({
    key: 'tests:flask',
    title: '7. Flask tests (python3 -m unittest discover tests)',
    args: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-v'],
    timeoutMs: 180000,
    parse: (r) => {
      const ran = r.output.match(/Ran (\d+) test/);
      if (r.status === 0 && /OK/.test(r.output)) return { status: 'pass', summary: `Flask tests: ${ran?.[1] ?? '?'} test(s) passed` };
      return { status: 'error', summary: `Flask tests failed${ran ? ` (ran ${ran[1]})` : ''}`, detail: r.output };
    },
  });

  const eslintBin = localBin('eslint');
  if (!eslintBin) {
    record('lint:eslint', 'error', 'node_modules/.bin/eslint not found — dependencies are not installed');
  } else {
    checkCommand({
      key: 'lint:eslint',
      title: '8. Lint (eslint .)',
      bin: 'eslint',
      args: ['.'],
      timeoutMs: 300000,
      parse: (r) => {
        const m = r.output.match(/(\d+) problems? \((\d+) errors?, (\d+) warnings?\)/);
        if (m) {
          const [, , errors, warnings] = m;
          if (Number(errors) > 0) return { status: 'error', summary: `eslint: ${errors} error(s), ${warnings} warning(s)`, detail: r.output };
          if (Number(warnings) > 0) return { status: 'warning', summary: `eslint: 0 errors, ${warnings} warning(s) — warnings are not failures, but they are real code-smell debt`, detail: r.output };
          return { status: 'pass', summary: 'eslint: 0 errors, 0 warnings' };
        }
        if (r.status === 0) return { status: 'pass', summary: 'eslint: clean (no parseable summary line)' };
        return { status: 'error', summary: 'eslint failed', detail: r.output };
      },
    });
  }

  const vite = localBin('vite');
  if (!vite) {
    record('build:vite', 'error', 'node_modules/.bin/vite not found — dependencies are not installed');
  } else {
    checkCommand({
      key: 'build:vite',
      title: '9. Build (vite build)',
      bin: 'vite',
      args: ['build'],
      timeoutMs: 300000,
      parse: (r) => {
        const chunkWarn = /chunk size|exceeds the recommended limit/i.test(r.output);
        if (r.status === 0) {
          return {
            status: chunkWarn ? 'warning' : 'pass',
            summary: chunkWarn ? 'vite build succeeded, but a chunk exceeds the 500 kB recommended limit (warning, not an error)' : 'vite build succeeded',
            detail: r.output,
          };
        }
        return { status: 'error', summary: 'vite build FAILED', detail: r.output };
      },
    });
  }
}

// ---------------------------------------------------------------------------
// 10. Runtime logs — honestly not measurable from a static checkout
// ---------------------------------------------------------------------------
function checkRuntimeLogs() {
  console.log('\n== 10. Runtime logs (server / browser console / network) ==');
  const manusLogs = path.join(projectRoot, '.manus-logs');
  if (fs.existsSync(manusLogs)) {
    record('runtime:manus-logs', 'warning', '.manus-logs exists but is Manus-era infrastructure; its contents are stale and are not counted here');
  } else {
    record('runtime:logs-absent', 'notVerified', 'No .manus-logs/ (or any server/browser/network log) exists in this repo, so server errors and browser console errors CANNOT be counted from a static checkout.');
  }
  record(
    'runtime:server-errors',
    'notVerified',
    'Server error count is NOT measurable here: no live server was started by this script. The v1 report claimed "1300 server errors" from July 2026 Manus logs (a double-counted figure); that number is stale and must not be carried forward as current.',
  );
  record(
    'runtime:console-errors',
    'notVerified',
    'Browser console error count is NOT measurable here: no browser run was performed. The v1 report claimed "26 console errors" from July 2026; that number is stale and must not be carried forward as current. Verify by running the app and checking the browser console, or by adding Playwright/E2E tests.',
  );
  record(
    'runtime:network-errors',
    'notVerified',
    'Failed network requests are NOT measurable here: no live server or browser run was performed.',
  );
  record(
    'runtime:docker-build',
    'notVerified',
    'Docker build was NOT tested by this script (Docker is not assumed to be installed). Dockerfiles exist; verify with `docker build` on a machine with Docker.',
  );
  record(
    'runtime:esp32-firmware',
    'notVerified',
    'esp32_wifi_dashboard.ino was NOT compiled here (no Arduino toolchain in this environment). Verify by compiling in Arduino IDE / PlatformIO and testing on hardware.',
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function main() {
  const outArg = process.argv.indexOf('--out');
  const outPath = outArg >= 0 && process.argv[outArg + 1] ? path.resolve(process.argv[outArg + 1]) : path.join(projectRoot, 'DIAGNOSTIC_REPORT.json');

  console.log('ENTERPRISE DASHBOARD DIAGNOSTIC REPORT (v2 generator)');
  console.log(`Repo: ${report.meta.repository} | branch: ${report.meta.branch} | commit: ${report.meta.commit}`);
  console.log(`Generated at: ${GENERATED_AT}\n`);

  checkStructure();
  checkPackageJson();
  checkEnvVars();
  checkMigrations();
  runRealChecks();
  checkRuntimeLogs();

  report.summary = {
    passed: report.passed.length,
    warnings: report.warnings.length,
    errors: report.errors.length,
    notVerified: report.notVerified.length,
  };

  console.log('\n== DIAGNOSTIC SUMMARY ==');
  console.log(`Passed:       ${report.summary.passed}`);
  console.log(`Warnings:     ${report.summary.warnings}`);
  console.log(`Errors:       ${report.summary.errors}`);
  console.log(`Not verified: ${report.summary.notVerified} (not failures — checks this static run cannot perform)`);
  if (report.errors.length > 0) {
    console.log('\nERRORS TO FIX:');
    report.errors.forEach((e, i) => console.log(`${i + 1}. ${e.split('\n')[0]}`));
  }
  if (report.notVerified.length > 0) {
    console.log('\nNOT VERIFIED (needs a live environment, not more code):');
    report.notVerified.forEach((n, i) => console.log(`${i + 1}. ${n.split('\n')[0]}`));
  }

  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nFull diagnostic report saved to ${outPath}`);
  process.exit(report.errors.length > 0 ? 1 : 0);
}

main();
