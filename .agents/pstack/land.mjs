#!/usr/bin/env node
// Installed by the sync-pstack skill.
// Usage: node .agents/pstack/land.mjs [--message <file>] [--check <command>]... [--dry]
// Squashes the worktree into one commit with a Lead: trailer, rebases onto <branch>
// (preserving mtimes of unchanged blobs, rebuilding generated conflicts and matching
// `always` entries, and re-execing once if the rebase updates helpers or pstack.json),
// runs lintFix, landChecks, and each --check, then delivers per `pstack.delivery`:
// `push` pushes <branch> to origin; PR mode pushes a topic branch, opens a PR into
// upstream (or origin) using the single changed dated plan or commit body, and arms
// GitHub auto-merge. Without --message it keeps HEAD's message. With --dry it validates
// the message and runs landChecks on the working tree without committing.
// When `companion.dir` exists, both repos rebase and check together, pushing <branch>
// first and the companion with `Lands-With: <sha>`; missing companion files block until
// restored or staged deleted, and concurrent moves retry up to 3 times (exit 75 past
// retries, transient outages, or the 55m check deadline). Reserves cores via proof.mjs
// and runs checks in their own process group with PSTACK_LAND_CHECK=1.

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectiveModelsSheet, findLead, isBannedLeadModel, leadLabel, maxEffort, pluginLag, runtimeFromEnv, sheetMisses } from './lead.mjs';
import { LAND_CHECK, reserve } from './proof.mjs';
import { remoteWorkingBranch } from './working-branch.mjs';
import { findings } from './writing-check.mjs';

const USAGE = 'Usage: node .agents/pstack/land.mjs [--message <file>] [--check <command>]... [--dry]';
const SUBJECT = /^(feat|fix|docs|refactor|test|chore|perf)(\([^()\s]+\))?!?: \S(.*\S)?$/u;
const withoutHtmlComments = (text) => text.replace(/<!--[\s\S]*?-->/gu, '');
const SESSION = /^Session: \S/mu;
const PLAN = /^Plan: \S/mu;
const TRAILER = /^(?:Session|Plan|Lands-With): \S/u;
const STAMP_LINES = /^(?:Session|Plan|Lead|Lands-With): .*$/gmu;
const INTRODUCED = /^Introduced-by:(.*)$/gmu;
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::\s*|\s+)(?:[\w.-]+\/([\w.-]+)#\d+|#\d+|GH-\d+|https?:\/\/github\.com\/[^/\s]+\/([^/\s]+)\/(?:issues|pull)\/\d+)(?!\w)/giu;
const DATED = /^\d{4}-\d\d-\d\d-[^/]+\.md$/u;
const PR_SECTIONS = ['Why', 'Verification'];
const RETRIES = 3;
// One core covers the git work and the generators, and makes the pool count a
// check that reserves none.
const LAND_WORKERS = 2;
const OUTAGE_WAITS = [1, 2, 4, 8, 16];
const COMMAND_LIMIT = 60 * 60_000;
const DEADLINE = COMMAND_LIMIT - 5 * 60_000;
// A run that went on in a new process after a rebase changed the helpers counts the minutes of the process before it, because the hour limit covers both.
const spent = Number(process.env.PSTACK_LAND_SPENT_MS) || 0;
const elapsed = () => spent + performance.now();
const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const EX_TEMPFAIL = 75;
const MOVED = /\[rejected\]|fetch first|non-fast-forward|cannot lock ref/u;
// A 5xx or a lost connection can pass on a later try; a 4xx refuses the request.
const TRANSIENT = /^fatal: unable to access '[^']*': (?!The requested URL returned error: 4)|^ssh: (?:connect to host|Could not resolve hostname) |^error: RPC failed; (?!HTTP 4)/mu;
const RECHECK_LOCAL = 'The squashed commit stays local, so run land.mjs again with the same --check options and no --message; it rebases and checks it.';
const session = process.env.CLAUDE_CODE_HOST_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_SESSION_ID || process.env.T3CODE_THREAD_ID || '';

const fail = (message, code = 1) => {
  console.error(`land.mjs: ${message}`);
  process.exit(code);
};
const scale = process.env.PSTACK_LAND_WAIT_SCALE ?? '1';
if (!/^\d+(\.\d+)?$/u.test(scale)) fail(`PSTACK_LAND_WAIT_SCALE must be a decimal number of at least 0, not "${scale}"`, 2);
const MINUTE = 60_000 * Number(scale);
const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
function signerNote(prefix = [], rerun = 'run land.mjs again with the same --check options and no --message, because its commit stays local') {
  const read = (...args) => spawnSync('git', [...prefix, 'config', ...args], { encoding: 'utf8' }).stdout?.trim() ?? '';
  if (read('--type=bool', '--get', 'commit.gpgsign') !== 'true') return '';
  const format = read('--get', 'gpg.format') || 'openpgp';
  const keys = format === 'openpgp' ? '^gpg\\.(openpgp\\.)?program$' : `^gpg\\.${format}\\.program$`;
  const signer = read('--get-regexp', keys).split('\n').at(-1).replace(/^\S+\s?/u, '') || ({ openpgp: 'gpg', ssh: 'ssh-keygen', x509: 'gpgsm' }[format] ?? format);
  return `\nThis repository signs its commits with ${signer}. When the error comes from it and its key and settings are right, only a person can unlock or approve it, so ask the owner once, leave signing on and, after they answer, ${rerun}.`;
}
const must = (...args) => {
  const run = git(...args);
  if (run.status !== 0) fail(`git ${args.join(' ')} failed: ${run.stderr.trim()}${args[0] === 'commit' ? signerNote() : ''}`);
  return run.stdout.trim();
};
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const tempFile = (name, text) => { const file = join(mkdtempSync(join(tmpdir(), 'land-')), name); if (text !== undefined) writeFileSync(file, text); return file; };

// GitHub sometimes declines a push with GH006 and no reason, then accepts a push of the same change later, sometimes more than an hour later.
function declinedWithoutReason(stderr) {
  const lines = stderr.split('\n');
  const at = lines.findIndex((line) => line.startsWith('remote: error: GH006: '));
  if (at < 0) return false;
  const after = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith('remote:')) break;
    after.push(line.replace(/^remote:(\s*error:)?/u, '').trim());
  }
  return after.length > 0 && after.every((text) => text === '');
}

const args = process.argv.slice(2);
let messageFile = null;
let dry = false;
const checks = [];
const rerunArgs = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--message' && args[i + 1]) messageFile = args[++i];
  else if (args[i] === '--dry') dry = true;
  else if (args[i] === '--check' && args[i + 1]) {
    checks.push(args[++i]);
    rerunArgs.push('--check', args[i]);
  } else fail(USAGE, 2);
}
// Read before the chdir, because the path is relative to the caller's directory.
const messageText = messageFile === null ? null : readFileSync(messageFile, 'utf8');

process.chdir(must('rev-parse', '--show-toplevel'));
const helpersDir = relative(realpathSync(process.cwd()), realpathSync(dirname(fileURLToPath(import.meta.url))));
const common = must('rev-parse', '--path-format=absolute', '--git-common-dir');
const config = JSON.parse(readFileSync('.agents/pstack.json', 'utf8'));
const { branch, protected: guarded, lintFix, plans = 'docs/plans', companion, generated = [], freshEnv = [], landChecks = [], postLand = [] } = config;
checks.splice(0, checks.length, ...new Set([...landChecks, ...checks]));
const fresh = freshEnv.find((assignment) => {
  const at = assignment.indexOf('=');
  return process.env[assignment.slice(0, at)] === assignment.slice(at + 1);
});
if (!branch) fail('.agents/pstack.json names no branch');
const pair = companion?.dir && existsSync(companion.dir) ? companion : null;
const delivery = git('config', '--get', 'pstack.delivery').stdout.trim();
const mode = delivery === 'push' || (pair && delivery === '') ? 'push' : 'pr';
const forked = mode === 'pr' && git('remote', 'get-url', 'upstream').status === 0;
const canonical = forked ? 'upstream' : 'origin';
const upstream = `refs/remotes/${canonical}/${branch}`;
const target = `${canonical}/${branch}`;
const working = remoteWorkingBranch(canonical);
if (working && working !== branch) {
  fail(`this checkout's .agents/pstack.json lands on ${branch}, but ${canonical} now works on ${working}, so this checkout was cut from a retired branch. Run \`git rebase --onto ${canonical}/${working} ${canonical}/${branch}\`, then run land.mjs again`);
}
const current = must('branch', '--show-current');
if (guarded && current === guarded) fail(`this checkout is on ${guarded}; land from a worktree cut from ${target}`);

if (pair && mode !== 'push') fail(`${pair.dir} lands only in push mode; run \`git config pstack.delivery push\``);
// A PR's panel ran on its author's own models sheet, so a sheet that seats a weaker panel than the project asks stops the PR before it opens.
const runtime = mode === 'pr' ? runtimeFromEnv(process.env) : null;
if (runtime) {
  const sheet = effectiveModelsSheet(runtime);
  const misses = sheetMisses(sheet.text ?? '', maxEffort());
  if (misses.length) {
    fail(`${sheet.paths.join(' with ')} runs panels on models or efforts this project does not allow, so this PR's panel ran weaker than the project asks. Fix the sheet, run the panel on the diff again, then run land.mjs again:\n${misses.map((miss) => `- ${miss}`).join('\n')}`);
  }
}
// A session on older pstack than the pin follows rules the project has moved past, so its work does not land.
const lag = pluginLag(runtimeFromEnv(process.env));
if (lag) {
  fail(`pstack ${lag.installed ?? 'is not installed'}${lag.installed ? ' is older than' : ', and'} .claude/settings.json pins v${lag.pin}, so this session ran older pstack rules. Run \`cd ${lag.cwd} && ${lag.command}\`, restart the session, then run land.mjs again`);
}
if (companion?.dir && !pair && mode === 'push') {
  fail(`this checkout has no ${companion.dir}, so landing would push ${branch} without its companion half or that half's checks; attach the companion repository first, then run land.mjs again`);
}
const side = pair ? [`--git-dir=${join(process.cwd(), pair.dir)}`, `--work-tree=${process.cwd()}`] : [];
const cgit = (...args) => spawnSync('git', [...side, ...args], { encoding: 'utf8' });
const cmust = (...args) => {
  const run = cgit(...args);
  if (run.status !== 0) fail(`git ${args.join(' ')} in ${pair.dir} failed: ${run.stderr.trim()}${args[0] === 'commit' ? signerNote(side) : ''}`);
  return run.stdout.trim();
};
const cupstream = `refs/remotes/origin/${branch}`;
const PAIRED = /^Lands-With: (\S+)$/mu;

// A clean --no-commit revert leaves REVERT_HEAD behind, so only the sequencer marks a revert with commits left to apply.
const stopped = (run) => ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'sequencer'].some((name) => existsSync(run('rev-parse', '--git-path', name).stdout.trim()));
if (stopped(git)) fail('a rebase, merge or revert is in progress; resolve it, `git add` the paths, run `git rebase --continue` or `GIT_EDITOR=true git revert --continue`, then run land.mjs again');
if (pair && stopped(cgit)) fail(`a rebase or merge is in progress in ${pair.dir}; resolve it with \`git --git-dir=${pair.dir} --work-tree=.\`, then run land.mjs again`);

const dirty = () => must('status', '--porcelain', '--untracked-files=all') !== '';
const sideDirty = () => pair !== null && cmust('status', '--porcelain', '--untracked-files=no') !== '';

const gitAsync = (args) =>
  new Promise((resolve) => {
    const child = spawn('git', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stderr }));
  });

let fetched;
let share = null;
let moves = 0;
let declines = 0;
let outages = 0;

const takeCores = () => { share ??= reserve(LAND_WORKERS, 'land.mjs', { first: true }); };
const dropCores = () => { share?.(); share = null; };

function waitOut(tries, note) {
  const wait = OUTAGE_WAITS[tries];
  if (wait === undefined || elapsed() + wait * MINUTE > DEADLINE) return false;
  console.log(`${note} in ${wait} min (retry ${tries + 1} of ${OUTAGE_WAITS.length})`);
  dropCores();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait * MINUTE);
  return true;
}

function waitOutOutage(command) {
  if (!waitOut(outages, `${command} failed on the connection or with a server error; trying again`)) return false;
  outages += 1;
  return true;
}

async function rebaseOntoOrigin() {
  await fetchCompanionFirst(RECHECK_LOCAL);
  await rebaseFetched();
}

async function rebaseFetched() {
  const before = must('rev-parse', 'HEAD');
  const sideBefore = pair ? cmust('rev-parse', 'HEAD') : null;
  rebase();
  if (pair) rebase(true);
  await restartOnRebasedHelpers(before, sideBefore);
  refresh();
}

// Re-exec once when either repo's rebase updates helpers or config, after companion rebase restores split helpers.
async function restartOnRebasedHelpers(before, sideBefore = null) {
  if (process.env.PSTACK_LAND_RESTARTED || helpersDir.startsWith('..') || isAbsolute(helpersDir)) return;
  const changed = (run, from) => from && run('diff', '--quiet', from, 'HEAD', '--', helpersDir, '.agents/pstack.json').status !== 0;
  const script = join(helpersDir, 'land.mjs');
  if ((!changed(git, before) && !changed(cgit, sideBefore)) || !existsSync(script)) return;
  console.log(`the rebase changed ${helpersDir} or .agents/pstack.json, so land.mjs goes on in a new process that loads the rebased copy`);
  dropCores();
  const child = spawn(process.execPath, [script, ...rerunArgs], {
    stdio: 'inherit',
    env: { ...process.env, PSTACK_LAND_RESTARTED: '1', PSTACK_LAND_SPENT_MS: String(Math.round(elapsed())) },
  });
  const pass = (signal) => child.kill(signal);
  for (const stop of STOPS) process.on(stop, pass);
  const [code, signal] = await new Promise((resolve) => child.on('close', (...end) => resolve(end)));
  for (const stop of STOPS) process.off(stop, pass);
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
}

async function fetchPastRaces(prefix, remote, ref, where) {
  const args = [...prefix, 'fetch', '--quiet', remote, `+refs/heads/${branch}:${ref}`];
  for (let attempt = 1; ; attempt += 1) {
    const run = await gitAsync(args);
    if (run.status === 0 || attempt === 3 || !/cannot lock ref/u.test(run.stderr)) return run;
    console.log(`another fetch moved ${where} while land.mjs fetched it; fetching again (retry ${attempt} of 2)`);
  }
}

const fetchTheirs = () => fetchPastRaces(side, 'origin', cupstream, `${pair.dir}'s origin/${branch}`);
const fetchOwn = () => fetchPastRaces([], canonical, upstream, target);

async function fetchCompanionFirst(rerun) {
  let crun;
  let run;
  do {
    crun = pair ? await fetchTheirs() : null;
    run = await fetchOwn();
  } while ([crun, run].some((one) => one && one.status !== 0 && TRANSIENT.test(one.stderr)) && waitOutOutage('git fetch'));
  failFetch(run, `git fetch --quiet ${canonical} +refs/heads/${branch}:${upstream}`, rerun);
  if (crun) failFetch(crun, `git fetch --quiet origin +refs/heads/${branch}:${cupstream} in ${pair.dir}`, rerun);
  // FETCH_HEAD is per worktree. Every worktree shares the upstream refs, and another session's push moves them.
  fetched = { own: must('rev-parse', 'FETCH_HEAD'), theirs: pair ? cmust('rev-parse', 'FETCH_HEAD') : null };
}

function failFetch(run, command, rerun) {
  if (run.status === 0) return;
  if (!TRANSIENT.test(run.stderr)) fail(`${command} failed: ${run.stderr.trim()}`);
  fail(`${command} still failed on the connection or with a server error. ${rerun}\n${run.stderr.trim()}`, EX_TEMPFAIL);
}

// A failed fetch reads as no move, because a flaky fetch of the other repository should not stop a push that its own origin accepts.
async function fetchedPastHead(fetch, run) {
  if ((await fetch()).status !== 0) return false;
  return run('merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD').status !== 0;
}

const companionMoved = () => fetchedPastHead(fetchTheirs, cgit);
const publicMoved = () => fetchedPastHead(fetchOwn, git);

async function lateCompanionHalf() {
  if (!pair || (await fetchTheirs()).status !== 0) return undefined;
  const commits = cmust('log', '--format=%B%x00', `${fetched.theirs}..FETCH_HEAD`).split('\0');
  const halves = commits.map((text) => [text.trim().split('\n')[0], text.match(/^Lands-With: (\S+)$/mu)?.[1]]);
  return halves.find(([subject, sha]) => sha && git('log', '-1', '--format=%s', sha).stdout.trim() === subject && git('merge-base', '--is-ancestor', sha, fetched.own).status === 0)?.[1];
}

const treeBlobs = (run, paths) =>
  new Map(
    paths.length === 0
      ? []
      : nul(run('ls-tree', '-r', '-z', 'HEAD', '--', ...literal(paths)).stdout).flatMap((entry) => {
          const tab = entry.indexOf('\t');
          const [mode, type, sha] = tab < 0 ? [] : entry.slice(0, tab).split(' ');
          return type === 'blob' && mode !== '120000' ? [[entry.slice(tab + 1), sha]] : [];
        })
  );

// Preserve pre-rebase mtimes on unchanged blobs so mtime-based checks do not mark them stale.
function keepRebaseMtimes(run, onto) {
  const base = run('merge-base', 'HEAD', onto).stdout.trim();
  const changed = base ? nul(run('diff', '-z', '--name-only', '--diff-filter=d', base, 'HEAD').stdout) : [];
  const saved = [...treeBlobs(run, changed)].flatMap(([path, sha]) => {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? [[path, sha, stat.atime, stat.mtime]] : [];
  });
  return () => {
    if (saved.length === 0) return;
    const current = treeBlobs(run, saved.map(([path]) => path));
    let restored = false;
    for (const [path, sha, atime, mtime] of saved) {
      if (current.get(path) !== sha) continue;
      try {
        utimesSync(path, atime, mtime);
        restored = true;
      } catch {}
    }
    if (restored) run('update-index', '-q', '--refresh');
  };
}

function rebase(inCompanion = false) {
  const run = inCompanion ? cgit : git;
  const onto = inCompanion ? fetched.theirs : fetched.own;
  const where = inCompanion ? `${pair.dir}'s origin/${branch}` : target;
  if (!inCompanion) rebuilt.clear();
  if (run('merge-base', '--is-ancestor', onto, 'HEAD').status === 0) return;
  const restoreMtimes = keepRebaseMtimes(run, onto);
  let rebased = run('rebase', '--quiet', onto);
  while (rebased.status !== 0) {
    const paths = unmerged(run);
    if (paths.length === 0) {
      run('rebase', '--abort');
      fail(`git rebase ${where} failed: ${rebased.stderr.trim()}${signerNote(inCompanion ? side : [])}`);
    }
    const hits = inCompanion ? [] : generated.map((entry) => unmerged(git, entry.paths));
    const owners = generated.filter((_, index) => hits[index]?.length > 0);
    const covered = new Set(hits.flat());
    if (paths.some((path) => !covered.has(path))) {
      const prefix = inCompanion ? `git --git-dir=${pair.dir} --work-tree=. ` : 'git ';
      const rebuilt = paths.filter((path) => covered.has(path));
      fail(
        `rebasing onto ${where} conflicts in:\n${paths.map((path) => `  ${path}`).join('\n')}\n` +
          `The rebase is still in progress. Resolve those paths, \`${prefix}add\` them, \`${prefix}rebase --continue\`, then run land.mjs again without --message.` +
          (rebuilt.length > 0
            ? `\nOf those, ${rebuilt.join(', ')} ${rebuilt.length === 1 ? 'is' : 'are'} generated: once the others are resolved, take ${where}'s side with \`git checkout --ours -- <path>\`, or \`git rm <path>\` where that side deleted it, run ${owners.map((entry) => `\`${entry.command}\``).join(' and ')} and add the output.`
            : '')
      );
    }
    rebased = rebuild(paths, owners);
  }
  restoreMtimes();
}

const nul = (text) => text.split('\0').filter(Boolean);
const literal = (paths) => paths.map((path) => `:(literal)${path}`);
const unmerged = (run, globs) => nul(run('diff', '-z', '--name-only', '--diff-filter=U', ...(globs ? ['--', ...globs.map((glob) => `:(glob)${glob}`)] : [])).stdout);
const rebuilt = new Set();

function worktreeTree(prefix = [], add = '--all') {
  const run = (args, env) => spawnSync('git', [...prefix, ...args], { encoding: 'utf8', env });
  const index = tempFile('index');
  copyFileSync(run(['rev-parse', '--git-path', 'index']).stdout.trim(), index);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  if (run(['add', add], env).status !== 0) fail(`git add ${add} into a scratch index failed while rebuilding the generated paths`);
  const tree = run(['write-tree'], env);
  if (tree.status !== 0) fail(`git write-tree failed while rebuilding the generated paths: ${tree.stderr.trim()}`);
  return tree.stdout.trim();
}

function rebuild(paths, owners) {
  console.log(`rebasing onto ${target} conflicts only in generated paths, so land.mjs takes ${target}'s side of them and rebuilds them`);
  const resume = '`git rebase --continue`, then run land.mjs again without --message.';
  const kept = paths.filter((path) => git('cat-file', '-e', `HEAD:${path}`).status === 0);
  const gone = paths.filter((path) => !kept.includes(path));
  if (kept.length > 0) must('checkout', 'HEAD', '--', ...literal(kept));
  if (gone.length > 0) must('rm', '--quiet', '--force', '--', ...literal(gone));
  const { own: written } = regenerate(
    owners,
    (command) => {
      git('checkout', '--merge', '--', ...literal(paths));
      fail(`${command} failed, so land.mjs put the conflicts back. The rebase is still in progress. Fix the cause, resolve the conflicts, \`git add\` them, ${resume}`);
    },
    `The rebase is still in progress. Add or discard those files, ${resume}`
  );
  for (const entry of owners) rebuilt.add(entry);
  if (written.length > 0) must('add', '--all', '--', ...literal(written));
  return spawnSync('git', ['rebase', '--continue'], { encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } });
}

function touchesSources({ paths, sources }) {
  if (!Array.isArray(sources) || sources.length === 0) return true;
  const specs = ['--', ...sources.concat(paths).map((glob) => `:(glob)${glob}`)];
  const hit = (run, base) => nul(run('diff', '-z', '--name-only', base, 'HEAD', ...specs).stdout).length > 0;
  return (landing.own && hit(git, fetched.own)) || Boolean(pair && landing.theirs && hit(cgit, fetched.theirs));
}

function refresh() {
  const owners = generated.filter((entry) => entry.always && !rebuilt.has(entry) && touchesSources(entry));
  if ((!landing.own && !landing.theirs) || owners.length === 0) return;
  const rerun = 'then run land.mjs again without --message.';
  const { own, theirs } = regenerate(owners, (command) => fail(`${command} failed while rebuilding its generated paths after the rebase. Fix the cause, ${rerun}`), `Add or discard those files, ${rerun}`);
  if (own.length + theirs.length === 0) return;
  console.log(`land.mjs rebuilt ${[...own, ...theirs].join(', ')} after the rebase and folds the output into the commit`);
  if (own.length > 0) {
    must('add', '--all', '--', ...literal(own));
    if (landing.own) must('commit', '--quiet', '--amend', '--no-edit');
    else {
      const msg = cmust('log', '-1', '--format=%B').replace(/^Lands-With:.*$\n?/gmu, '').trimEnd();
      must('commit', '--quiet', '--message', msg);
      landing.own = true;
    }
  }
  if (theirs.length === 0) return;
  cmust('add', '--all', '--', ...literal(theirs));
  if (landing.theirs) cmust('commit', '--quiet', '--amend', '--no-edit');
  else cmust('commit', '--quiet', '--message', must('log', '-1', '--format=%B'));
  landing.theirs = true;
}

// The companion's tree takes `--update`, because with `--all` its git would take every file of this checkout.
function regenerate(owners, failed, outsideHint) {
  takeCores();
  const own = [];
  const theirs = [];
  let before = worktreeTree();
  let sideBefore = pair && worktreeTree(side, '--update');
  for (const { command, paths: globs } of owners) {
    console.log(`$ ${command}`);
    if (spawnSync(command, { shell: true, stdio: 'inherit' }).status !== 0) failed(command);
    const after = worktreeTree();
    const outside = nul(git('diff', '-z', '--name-only', before, after, '--', '.', ...globs.map((glob) => `:(exclude,glob)${glob}`)).stdout);
    if (outside.length > 0) fail(`${command} also changed files outside its generated paths:\n${outside.map((path) => `  ${path}`).join('\n')}\n${outsideHint}`);
    own.push(...nul(git('diff', '-z', '--name-only', before, after).stdout));
    before = after;
    if (pair) {
      const sideAfter = worktreeTree(side, '--update');
      theirs.push(...nul(cgit('diff', '-z', '--name-only', sideBefore, sideAfter).stdout));
      sideBefore = sideAfter;
    }
  }
  return { own, theirs };
}

// The companion's git never reads this clone's .git/info/exclude, so a path only that file ignores is local, not companion work.
function companionOwnedUntracked() {
  const tracked = new Set(nul(git('ls-files', '-z').stdout));
  const others = nul(cgit('ls-files', '-z', '--others', '--exclude-standard').stdout).filter((path) => !tracked.has(path));
  if (others.length === 0) return [];
  const ignored = (list) => nul(spawnSync('git', ['-c', `core.excludesFile=${list}`, 'check-ignore', '-z', '--stdin'], { encoding: 'utf8', input: others.join('\0') }).stdout);
  const here = new Set(ignored(devNull));
  return ignored(join(process.cwd(), pair.list)).filter((path) => !here.has(path));
}

function stageCompanion() {
  const missing = nul(cgit('ls-files', '-z', '--deleted').stdout);
  if (missing.length > 0) {
    const one = missing.length === 1;
    fail(
      `${missing.length} ${one ? 'file' : 'files'} that ${pair.dir} tracks ${one ? 'is' : 'are'} missing from disk, such as ${missing[0]}, and land.mjs never lands a missing file as a deletion. ` +
        `Put ${one ? 'it' : 'them'} back with \`${pair.restore ?? `git --git-dir=${pair.dir} --work-tree=. checkout -- <path>`}\`, or stage each deletion the task makes with \`git --git-dir=${pair.dir} --work-tree=. rm --cached -- <path>\`, then run land.mjs again.`
    );
  }
  cmust('add', '--update');
  const owned = companionOwnedUntracked();
  if (owned.length === 0) return;
  const run = spawnSync('git', [...side, 'add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], { encoding: 'utf8', input: owned.join('\0') });
  if (run.status !== 0) fail(`git add in ${pair.dir} failed: ${run.stderr.trim()}`);
}

function pairedPublic(text, subject) {
  const sha = text.match(PAIRED)?.[1];
  const full = sha ? git('rev-parse', '--verify', '--quiet', `${sha}^{commit}`).stdout.trim() : '';
  if (!full || git('merge-base', '--is-ancestor', full, fetched.own).status !== 0 || git('log', '-1', '--format=%s', full).stdout.trim() !== subject) return null;
  return cgit('log', '--format=%s', `--grep=^Lands-With: ${full}$`, fetched.theirs).stdout.split('\n').includes(subject) ? null : full;
}

async function pushCompanion(lead, publicLanded, pushPublic) {
  const stampWith = (sha) => {
    const text = cmust('log', '-1', '--format=%B');
    const [subject, ...rest] = text.split('\n');
    const body = rest.join('\n').replace(/^Lands-With:.*$\n?/gmu, '').trim();
    const stamped = `${subject}\n\n${trailers(body, null, lead)}\nLands-With: ${sha}`;
    if (stamped === text) return;
    cmust('commit', '--quiet', '--amend', '--only', '--file', tempFile('message', `${stamped}\n`));
  };
  const initial = cmust('log', '-1', '--format=%B');
  let pairedWith = publicLanded ? must('rev-parse', 'HEAD') : pairedPublic(initial, initial.split('\n')[0]);
  if (pairedWith) stampWith(pairedWith);
  for (;;) {
    if (!publicLanded && landing.own && pushPublic) {
      await pushPublic();
      publicLanded = true;
      pairedWith = must('rev-parse', 'HEAD');
    }
    if (!publicLanded && (await publicMoved())) { await retry(target); continue; }
    stampWith(pairedWith ?? must('rev-parse', 'HEAD'));
    const run = cgit('push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
    if (run.status === 0) break;
    if (!MOVED.test(run.stderr)) fail(`git push of the ${pair.dir} commit failed after the rest of the task landed. That commit stays local, so run land.mjs again with no --message; it rebases and checks that commit, then pushes it.\n${run.stderr.trim()}`, EX_TEMPFAIL);
    await retry(`${pair.dir}'s origin/${branch}`);
  }
  console.log(`Landed ${cmust('rev-parse', '--short', 'HEAD')} on ${pair.dir}'s origin/${branch}`);
  return cmust('rev-parse', 'HEAD');
}

// The owner and name of a remote's repository, from its URL's last two path parts.
function repo(remote) {
  const match = must('remote', 'get-url', remote).match(/([^/:]+)\/([^/]+?)(?:\.git)?\/?$/u);
  if (!match) fail(`cannot read an owner/name from the ${remote} remote's URL`);
  return [match[1], match[2]];
}

function validate(text) {
  const [subject, ...after] = text.trim().split('\n');
  const problems = [];
  if (!SUBJECT.test(subject) || subject.endsWith('.')) {
    problems.push(`the subject "${subject}" is not one Conventional Commit, \`type(scope): subject\` with type feat, fix, docs, refactor, test, chore or perf and no trailing period`);
  }
  if (after.length > 0 && after[0] !== '') problems.push('a blank line must separate the subject from the body');
  const body = after.join('\n');
  const broken = findings(text.replace(STAMP_LINES, ''));
  if (broken.length > 0) {
    problems.push(`the message breaks the Writing rule, as writing-check.mjs reads it; reword each line, or put literal text in backticks:\n${broken.map(({ line, rule, match, text: shown }) => `  line ${line}, ${rule} "${match}": ${shown}`).join('\n')}`);
  }
  for (const closing of text.matchAll(CLOSING)) {
    const name = closing[1] ?? closing[2] ?? git('remote', 'get-url', canonical).stdout.trim().match(/([^/:]+?)(?:\.git)?\/*$/u)?.[1] ?? '<repo>';
    problems.push(`${JSON.stringify(closing[0])} closes an issue once it reaches the default branch, because a form of close, fix or resolve comes right before its reference; write \`${name}#<N>\`, which links nothing`);
  }
  if (SUBJECT.exec(subject)?.[1] === 'fix') problems.push(...introduced(body));
  if (problems.length > 0) fail(`fix every problem below in the message, then run land.mjs again with --message:\n- ${problems.join('\n- ')}`);
  return { subject, body: body.trim() };
}

function introduced(body) {
  const lines = [...body.matchAll(INTRODUCED)].map((match) => match[1]);
  if (lines.length === 0) return [];
  const trace =
    `Trace the cause with \`git log -L <start>,<end>:<file> ${target}\`, \`git blame ${target} -- <file>\` or \`git bisect\`. ` +
    '`none` fits only a cause older than the history or outside the repository, such as a dependency or the platform; code that was broken when it landed names the commit that landed it.';
  const problems = [];
  if (lines.some((rest) => rest.trim() !== '' && !rest.startsWith(' '))) problems.push('write each line as `Introduced-by: <value>`, with a space after the colon');
  const values = lines.map((rest) => rest.trim());
  if (values.includes('none')) {
    if (values.length > 1) problems.push('`Introduced-by: none` cannot stand beside another `Introduced-by:` line; keep the commits or write `none` alone');
  } else {
    for (const value of values) {
      if (value === '') problems.push(`an \`Introduced-by:\` line has no value; name a commit on ${target} or write \`none\``);
      else if (!/^[0-9a-f]{7,40}$/u.test(value)) problems.push(`Introduced-by: ${value} is not a lowercase sha of 7 to 40 characters; write the commit's sha alone`);
      else {
        const landed = [[git, upstream], ...(pair ? [[cgit, cupstream]] : [])].map(([run, onto]) => {
          const sha = run('rev-parse', '--verify', '--quiet', `${value}^{commit}`).stdout.trim();
          return sha ? run('merge-base', '--is-ancestor', sha, onto).status === 0 : null;
        });
        if (landed.every((known) => known === null)) problems.push(`Introduced-by: ${value} names no commit this clone knows; name it by its sha`);
        else if (!landed.includes(true)) problems.push(`Introduced-by: ${value} names a commit ${target}${pair ? ` or ${pair.dir}'s origin/${branch}` : ''} does not contain; name the landed commit that introduced the bug`);
      }
    }
  }
  if (problems.length > 0) problems.push(trace);
  return problems;
}

const isPlan = (path) => path.startsWith(`${plans}/`) && DATED.test(path.slice(plans.length + 1)) && statSync(path, { throwIfNoEntry: false })?.isFile() === true;

function planOf(staged) {
  const touched = staged.filter(isPlan);
  return touched.length === 1 ? touched[0] : null;
}

function leadOf() {
  const { run, miss } = findLead();
  if (run) {
    if (isBannedLeadModel(run.model) && process.env.PSTACK_ALLOW_BANNED_LEAD !== '1') {
      fail(`refusing to land from banned lead model \`${run.model}\`: Hydrogen is read-only fact mining only; run edits and land on gemini-4-neon @high (or @medium for trivial acts)`);
    }
    return leadLabel(run);
  }
  console.error(`land.mjs: the commit says \`Lead: unknown\`, because ${miss}`);
  return 'unknown';
}

// A rerun takes its message from the commit an earlier run wrote, so the new lines join that run's trailer block and an unchanged lead leaves the message as it was.
function trailers(body, plan, lead) {
  const kept = body.replace(/^Lead:.*$\n?/gmu, '').trimEnd();
  const lines = [];
  if (session && !SESSION.test(kept)) lines.push(`Session: ${session}`);
  if (!PLAN.test(kept) && plan) lines.push(`Plan: ${plan}`);
  lines.push(`Lead: ${lead}`);
  if (!kept) return lines.join('\n');
  const block = kept.split('\n\n').at(-1).split('\n').every((line) => TRAILER.test(line));
  return `${kept}${block ? '\n' : '\n\n'}${lines.join('\n')}`;
}

const hasPlan = (plan) => Boolean(plan && existsSync(plan));

const sectionUntilNextHeading = (body, name) =>
  body.match(new RegExp(`^## ${name}[ \\t]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'mu'))?.[1] ?? '';
const missingSections = (body) => PR_SECTIONS.filter((name) => sectionUntilNextHeading(withoutHtmlComments(body), name).trim() === '');

// The PR body file: the changed dated plan's Markdown (minus YAML frontmatter) when one plan changed, else the commit body.
const prBody = (plan, body) =>
  tempFile('body', `${hasPlan(plan) ? readFileSync(plan, 'utf8').replace(/^---\n[\s\S]*?\n---\n?/u, '').trim() : body}\n`);

function refuseEarly({ body }, plan) {
  const missing = mode === 'pr' && !hasPlan(plan) ? missingSections(body) : [];
  if (missing.length > 0) {
    fail(
      `a PR whose body is the commit body needs ${missing.map((name) => `a \`## ${name}\` section`).join(' and ')} with text; ` +
        'add the missing text to the message and run land.mjs again with --message, or change exactly one dated plan so its Markdown becomes the body'
    );
  }
}

// Squashes the task into one commit in each repository that it changes; a companion-only task leaves HEAD at its base here.
function squash({ subject, body }) {
  const head = must('rev-parse', 'HEAD');
  const base = must('merge-base', 'HEAD', upstream);
  must('add', '--all');
  const staged = (run, from) => nul(run('diff', '-z', '--cached', '--name-only', from).stdout);
  const own = staged(git, base);
  let sideHead = null;
  let sideBase = null;
  let theirs = [];
  if (pair) {
    stageCompanion();
    sideHead = cmust('rev-parse', 'HEAD');
    sideBase = cmust('merge-base', 'HEAD', cupstream);
    theirs = staged(cgit, sideBase);
  }
  if (own.length === 0 && theirs.length === 0) fail(`nothing to land: the task changes nothing against ${target}`);
  const plan = planOf([...own, ...theirs]);
  refuseEarly({ body }, plan);
  const lead = leadOf();
  must('reset', '--quiet', '--soft', base);
  if (pair) cmust('reset', '--quiet', '--soft', sideBase);
  const undo = () => {
    must('reset', '--quiet', '--soft', head);
    if (pair) cmust('reset', '--quiet', '--soft', sideHead);
  };
  const file = tempFile('message', `${subject}\n\n${trailers(body, plan, lead)}\n`);
  const commit = (prefix) => spawnSync('git', [...prefix, 'commit', '--quiet', '--file', file], { stdio: 'inherit' }).status === 0;
  const failed = own.length > 0 && !commit([]) ? [] : theirs.length > 0 && !commit(side) ? side : null;
  if (failed) {
    undo();
    fail(`git commit failed; the task commits are back as they were${signerNote(failed, 'run the same land.mjs command again')}`);
  }
  return { plan, lead, own: own.length > 0, theirs: theirs.length > 0 };
}

await fetchCompanionFirst('This run committed nothing, so run land.mjs again with the same options.');
// <branch>'s config, because a branch cut before the split still carries the config from before it.
const settled = JSON.parse(git('show', `${upstream}:.agents/pstack.json`).stdout || '{}');
const ahead = Number(must('rev-list', '--count', `${upstream}..HEAD`));
const sideAhead = pair ? Number(cmust('rev-list', '--count', `${cupstream}..HEAD`)) : 0;
if (messageText === null && ahead === 0 && sideAhead === 0) fail(`HEAD has no task commit to take a message from; pass --message <file>\n${USAGE}`);
const split = companion ?? settled.companion;
if (split?.list) {
  const listed = (rev) => git('cat-file', '-e', `${rev}:${split.list}`).status === 0;
  if (listed(upstream) && !listed(must('merge-base', 'HEAD', upstream))) {
    fail(
      `this branch was cut before ${split.list} existed on ${target}, so its commits still track files that ${split.dir} owns now. ` +
        `${split.migrate ? `Run \`${split.migrate}\`, which saves a patch of the branch and moves its work onto both repositories, then run` : `Move its work onto a worktree cut from ${target}, then run`} land.mjs again.`
    );
  }
}
const message = validate(messageText ?? (ahead > 0 ? must('log', '-1', '--format=%B') : cmust('log', '-1', '--format=%B')));
if (dry) {
  const paths = [
    ...new Set([
      ...nul(must('diff', '-z', '--name-only', must('merge-base', 'HEAD', upstream))),
      ...nul(must('ls-files', '-z', '--others', '--exclude-standard')),
      ...(pair ? [...nul(cmust('diff', '-z', '--name-only', cmust('merge-base', 'HEAD', cupstream))), ...companionOwnedUntracked()] : []),
    ]),
  ];
  if (paths.length === 0) fail(`nothing to land: the task changes nothing against ${target}`);
  refuseEarly(message, planOf(paths));
  const dryMessageFile = tempFile('message', `${message.subject}${message.body ? `\n\n${message.body}` : ''}\n`);
  const failed = [];
  for (const command of landChecks) {
    const run = await runCheck(command, { asLanding: false, messageFile: dryMessageFile });
    if (run.stopped) {
      rmSync(dirname(dryMessageFile), { force: true, recursive: true });
      fail(`land.mjs --dry stopped ${command} at ${DEADLINE / 60_000} minutes into the run; nothing was committed`);
    }
    if (run.status !== 0) failed.push(command);
  }
  rmSync(dirname(dryMessageFile), { force: true, recursive: true });
  if (failed.length > 0) fail(`land checks failed on the working tree, and nothing was committed:\n${failed.map((command) => `  ${command}`).join('\n')}`);
  console.log("land.mjs --dry: the message and the config's landChecks pass; nothing was committed.");
  process.exit(0);
}
const landing = squash(message);
const { plan, lead } = landing;
await rebaseFetched();

const record = must('rev-parse', '--git-path', 'pstack-land-checked');
const stamp = () =>
  JSON.stringify({
    tree: must('rev-parse', 'HEAD^{tree}'),
    parent: must('rev-parse', 'HEAD^'),
    message: must('log', '-1', '--format=%B'),
    ...(pair ? { companion: cmust('rev-parse', 'HEAD^{tree}') } : {}),
    lintFix: lintFix ?? null,
    checks,
  });

// The check gets a process group of its own, so the deadline stops every step it started. A signal to land.mjs passes on to that group, then ends land.mjs as it would have, so the run log counts the run as stopped.
function runCheck(command, { asLanding = true, messageFile: dryMessageFile = null } = {}) {
  if (elapsed() >= DEADLINE) return Promise.resolve({ stopped: true });
  return new Promise((resolve) => {
    const env = { ...process.env };
    if (asLanding) {
      env[LAND_CHECK] = '1';
      delete env.PSTACK_SLOT;
    } else {
      delete env[LAND_CHECK];
    }
    if (dryMessageFile) env.PSTACK_LAND_MESSAGE_FILE = dryMessageFile;
    else delete env.PSTACK_LAND_MESSAGE_FILE;
    const child = spawn(command, { shell: true, stdio: ['ignore', 'inherit', 'inherit'], detached: true, env });
    const killGroup = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
      }
    };
    const pass = (signal) => {
      killGroup(signal);
      for (const stop of STOPS) process.off(stop, pass);
      process.kill(process.pid, signal);
    };
    for (const stop of STOPS) process.on(stop, pass);
    let stopped = false;
    const timer = setTimeout(() => {
      stopped = true;
      killGroup('SIGTERM');
    }, DEADLINE - elapsed());
    child.on('close', (status) => {
      clearTimeout(timer);
      for (const stop of STOPS) process.off(stop, pass);
      if (!stopped) return resolve({ status });
      setTimeout(() => {
        killGroup('SIGKILL');
        resolve({ stopped: true });
      }, MINUTE / 2);
    });
  });
}

let checkTimings = [];
async function check(rebased = false) {
  rmSync(record, { force: true });
  checkTimings = [];
  const changed = [
    ...nul(must('diff', '-z', '--name-only', '--diff-filter=d', fetched.own, 'HEAD')),
    ...(landing.theirs ? nul(cmust('diff', '-z', '--name-only', '--diff-filter=d', fetched.theirs, 'HEAD')) : []),
  ];
  if (lintFix && changed.length > 0) {
    const tLint = Date.now();
    const run = spawnSync(`${lintFix} ${changed.map(quote).join(' ')}`, { shell: true, stdio: 'inherit' });
    checkTimings.push({ command: lintFix, durationMs: Date.now() - tLint });
    if (run.status !== 0) fail(`${lintFix} failed on the changed files; fix them and run land.mjs again`);
    if (landing.own && dirty()) { must('add', '--all'); must('commit', '--quiet', '--amend', '--no-edit'); }
    if (landing.theirs && sideDirty()) { cmust('add', '--update'); cmust('commit', '--quiet', '--amend', '--no-edit'); }
  }
  for (const command of checks) {
    const tCheck = Date.now();
    const run = await runCheck(command);
    checkTimings.push({ command, durationMs: Date.now() - tCheck });
    if (run.stopped) fail(`land.mjs stopped ${command} at ${DEADLINE / 60_000} minutes into the run. ${RECHECK_LOCAL}`, EX_TEMPFAIL);
    if (run.status === 0) continue;
    const late = await lateCompanionHalf();
    if (late) {
      console.log(`check failed: ${command}; it ran on ${late} without that commit's ${pair.dir} half, which reached origin/${branch} after land.mjs read it, so land.mjs checks both halves again.`);
      return retry(`${pair.dir}'s origin/${branch}`);
    }
    fail(`check failed: ${command}; the squashed commit stays local${rebased ? `, rebased onto the commits origin/${branch} gained while its checks ran, which may cause the failure` : ''}`);
  }
  if (dirty() || sideDirty()) {
    const status = [must('status', '--short'), pair ? cmust('status', '--short', '--untracked-files=no') : ''].filter(Boolean).join('\n');
    fail(`the checks changed files; review them and run land.mjs again, which folds them into the commit:\n${status}`);
  }
  writeFileSync(record, stamp());
}

async function retry(where) {
  if (moves >= RETRIES || elapsed() >= DEADLINE) {
    fail(`${where} moved, and ${moves >= RETRIES ? `it had moved ${RETRIES} times already while land.mjs checked` : `the run has reached ${DEADLINE / 60_000} minutes`}. ${RECHECK_LOCAL}`, EX_TEMPFAIL);
  }
  moves += 1;
  console.log(`${where} moved; rebasing and pushing again (retry ${moves} of ${RETRIES})`);
  await rebaseOntoOrigin();
  takeCores();
  await check(true);
}

if (fresh) {
  console.log(`${fresh} is set, so land.mjs runs the checks again whatever it recorded.`);
  takeCores();
  await check();
} else if (existsSync(record) && readFileSync(record, 'utf8') === stamp()) {
  console.log('land.mjs recorded this commit in an earlier run, so it pushes without running the checks again.');
} else {
  takeCores();
  await check();
}

if (mode === 'push') {
  const keptLocal = `The squashed commit stays local and land.mjs recorded it, so run land.mjs again with the same --check options and no --message; it skips the checks unless origin/${branch} has moved since this run last rebased onto it.`;
  const logLanding = (sha, privateSha) => {
    try {
      const log = join(common, 'pstack-landings.jsonl');
      appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), branch, sha, worktree: basename(process.cwd()), privateSha, durationMs: elapsed(), checks: checkTimings })}\n`);
      if (statSync(log).size > 2 * 1024 * 1024) {
        writeFileSync(log, `${readFileSync(log, 'utf8').trimEnd().split('\n').slice(-2000).join('\n')}\n`);
      }
    } catch {}
  };
  const pushPublic = async () => {
    while (landing.own) {
      if (pair && (await companionMoved())) { await retry(`${pair.dir}'s origin/${branch}`); continue; }
      const run = git('push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
      if (run.status === 0) break;
      const declined = declinedWithoutReason(run.stderr);
      if (MOVED.test(run.stderr)) await retry(`origin/${branch}`);
      else if (declined && waitOut(declines, `GitHub declined the push to ${branch} with an empty GH006; pushing again`)) declines += 1;
      else if (declined) fail(`GitHub declined the push to ${branch} with an empty GH006 ${declines === 0 ? 'once' : `${declines + 1} times`}, over the ${Math.round(elapsed() / 60_000)} minutes land.mjs has run. ${keptLocal}\n${run.stderr.trim()}`, EX_TEMPFAIL);
      else if (TRANSIENT.test(run.stderr)) {
        if (waitOutOutage(`git push origin HEAD:${branch}`)) continue;
        fail(`git push origin HEAD:${branch} still failed on the connection or with a server error. ${keptLocal}\n${run.stderr.trim()}`, EX_TEMPFAIL);
      } else fail(`git push origin HEAD:${branch} failed: ${run.stderr.trim()}`);
    }
    if (!landing.own) return false;
    console.log(`Landed ${must('rev-parse', '--short', 'HEAD')} on origin/${branch}: ${message.subject}`);
    logLanding(must('rev-parse', 'HEAD'), null);
    landing.own = false;
    return true;
  };
  const pushesPublic = await pushPublic();
  if (landing.theirs) logLanding(null, await pushCompanion(lead, pushesPublic, pushPublic));
  const scanScript = join(dirname(common), '.agents', 'skills', 'cleanup', 'scripts', 'scan.mjs');
  if (existsSync(scanScript)) try { spawn(process.execPath, [scanScript, '--drain', '--repo', dirname(common)], { cwd: dirname(common), detached: true, stdio: 'ignore' }).unref(); } catch {}
  for (const command of Array.isArray(postLand) ? postLand : []) {
    if (typeof command !== 'string' || !command.trim()) continue;
    try { spawn('sh', ['-c', command], { cwd: process.cwd(), detached: true, stdio: 'ignore' }).unref(); } catch {}
  }
} else {
  const slug = message.subject.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 50);
  const topic = current && current !== branch ? current : `land/${slug}`;
  // Rendered before the push, because its links name HEAD, which is the commit pushed next, and a refusal then leaves nothing pushed.
  const body = prBody(plan, message.body);
  const pushed = git('push', '--quiet', 'origin', `HEAD:refs/heads/${topic}`);
  if (pushed.status !== 0 && !forked && /denied|\b403\b/iu.test(pushed.stderr)) {
    fail('this clone cannot push to origin: fork the repository, point origin at the fork, add the canonical repository as `upstream`, then run land.mjs again');
  }
  if (pushed.status !== 0) {
    fail(`git push origin HEAD:${topic} failed, and land.mjs never forces: ${pushed.stderr.trim()}\nPush follow-up commits to the open PR yourself, or land from a new branch.`);
  }
  const head = forked ? `${repo('origin')[0]}:${topic}` : topic;
  const into = forked ? ['--repo', repo('upstream').join('/')] : [];
  const pr = spawnSync('gh', ['pr', 'create', '--base', branch, '--head', head, '--title', message.subject, '--body-file', body, ...into], { encoding: 'utf8' });
  if (pr.status !== 0) fail(`gh pr create failed after pushing ${topic}: ${`${pr.stderr}${pr.stdout}`.trim()}`);
  const url = pr.stdout.trim();
  console.log(`Pushed ${topic} and opened a PR into ${branch}: ${url}`);
  console.log(armAutoMerge((forked ? repo('upstream') : repo('origin')).join('/'), url));
}

// Every PR land.mjs opens gets auto-merge, so a green, approved PR never waits on a maintainer to press merge (owner's word, 2026-11-12).
// An unreadable rule set constrains nothing here, because GitHub refuses a method the base forbids and that refusal is reported.
function armAutoMerge(slug, url) {
  const rules = spawnSync('gh', ['api', `repos/${slug}/rules/branches/${branch}`], { encoding: 'utf8' });
  const reviews = rules.status === 0 ? JSON.parse(rules.stdout).filter((rule) => rule.type === 'pull_request').map((rule) => rule.parameters ?? {}) : [];
  const method = ['squash', 'merge', 'rebase'].find((name) => reviews.every((rule) => (rule.allowed_merge_methods ?? [name]).includes(name)));
  if (!method) return `Auto-merge stays off: ${branch}'s rules allow no merge method in common.`;
  const run = spawnSync('gh', ['pr', 'merge', url, '--auto', `--${method}`], { encoding: 'utf8' });
  if (run.status !== 0) return `Auto-merge stays off: gh pr merge --auto failed: ${`${run.stderr}${run.stdout}`.trim()}`;
  return `Armed auto-merge (${method}): the PR merges once its required checks and reviews pass.`;
}
