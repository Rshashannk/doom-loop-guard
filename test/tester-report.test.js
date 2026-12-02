'use strict';
// Findings from a real tester's Unreal run (2026-12-02): report in the wrong folder,
// an unrelated step in "what was tried", a goal line that was only "build it again",
// and a stop that denied the agent deleting its own scratch file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('../scripts/guard');
const { leadingCd, findRoot, resolveProject } = require('../lib/project');

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-tester-'));
  const home = path.join(root, 'home');
  const game = path.join(home, 'Projects', 'Ashwake');
  fs.mkdirSync(path.join(game, 'Source', 'Ashwake'), { recursive: true });
  fs.mkdirSync(path.join(game, '.git'));
  fs.writeFileSync(path.join(game, 'Ashwake.uproject'), '{}');
  // the session starts in the home folder, as the tester's did
  const env = { CLAUDE_PROJECT_DIR: home, DOOM_LOOP_GUARD_STATE_DIR: path.join(root, 'state'), HOME: home };
  let t = Date.parse('2026-12-02T10:00:00Z');
  const ev = (o) => { t += 60000; return run({ session_id: 's1', cwd: home, ...o }, env, new Date(t).toISOString()); };
  return { root, home, game, env, ev };
}
const fail = (command, error) => ({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command }, error });
const pre = (tool, input) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
const UBT_ERR = 'Exit code 6\nScratch.cpp(12): error C2065: \'Undeclared\': undeclared identifier';
const build = (game) => `cd "${game}" && Engine/Build/BatchFiles/Build.bat AshwakeEditor Win64 Development`;

// ---------- 1. project root follows the work ----------
test('T01 a session started in home that builds via `cd <project> &&` writes report and memory in the project', () => {
  const { home, game, ev } = world();
  ev({ hook_event_name: 'SessionStart', source: 'startup' });
  ev(fail(build(game), UBT_ERR));
  ev(fail(build(game), UBT_ERR));
  const s = ev(fail(build(game), UBT_ERR));
  assert.equal(s.continue, false);
  assert.ok(fs.existsSync(path.join(game, 'LOOP-REPORT.md')), 'report in the project');
  assert.ok(fs.existsSync(path.join(game, '.claude', 'doom-loop-guard', 'memory.json')), 'memory in the project');
  assert.ok(!fs.existsSync(path.join(home, 'LOOP-REPORT.md')), 'nothing in home');
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'doom-loop-guard', 'memory.json')));
  // the session started elsewhere, so the path is absolute and findable
  assert.ok(s.stopReason.includes(path.join(game, 'LOOP-REPORT.md')), s.stopReason);
});

test('T02 edits to project files from a home-started session are recorded as attempts in the project memory', () => {
  const { game, ev } = world();
  const file = path.join(game, 'Source', 'Ashwake', 'Scratch.cpp');
  fs.writeFileSync(file, 'int x = Undeclared;');
  ev(fail(build(game), UBT_ERR));
  ev({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file, old_string: 'Undeclared;', new_string: 'Undeclared ;' } });
  ev({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file, old_string: 'int x', new_string: 'int y' } });
  ev(fail(build(game), UBT_ERR));
  const mem = JSON.parse(fs.readFileSync(path.join(game, '.claude', 'doom-loop-guard', 'memory.json'), 'utf8'));
  const f = Object.values(mem.failures)[0];
  assert.equal(f.attempts.length, 2);
  for (const a of f.attempts) assert.equal(a.file, 'Source/Ashwake/Scratch.cpp'); // project-relative, not home-relative
});

test('T03 a session started in a real project keeps it when the agent cds into a subfolder (monorepo)', () => {
  const { game, env } = world();
  const sub = path.join(game, 'Source');
  const r = resolveProject({ cwd: game, tool_name: 'Bash', tool_input: { command: `cd ${sub} && make` } }, { ...env, CLAUDE_PROJECT_DIR: game });
  assert.equal(r.projectDir, game);
  assert.equal(r.sessionDir, game);
});

test('T04 cd forms: quoted, Windows /d, pushd, Set-Location; no cd means no hint', () => {
  assert.equal(leadingCd('cd /p/game && make'), '/p/game');
  assert.equal(leadingCd('cd "C:\\Users\\me\\Ashwake" && Build.bat'), 'C:\\Users\\me\\Ashwake');
  assert.equal(leadingCd('cd /d "D:\\UE\\Game" && Build.bat'), 'D:\\UE\\Game');
  assert.equal(leadingCd("pushd 'my game'; make"), 'my game');
  assert.equal(leadingCd('Set-Location -Path C:\\Game; .\\Build.ps1'), 'C:\\Game');
  assert.equal(leadingCd('make && cd x'), null);
  assert.equal(leadingCd('cd x'), null); // a bare cd runs nothing in that folder
});

test('T05 without git, a .uproject marks the root, even from a file deep in Source/', () => {
  const { root, home, env } = world();
  const game2 = path.join(home, 'NoGit');
  fs.mkdirSync(path.join(game2, 'Source', 'X'), { recursive: true });
  fs.writeFileSync(path.join(game2, 'NoGit.uproject'), '{}');
  const r = resolveProject({ cwd: home, tool_name: 'Edit', tool_input: { file_path: path.join(game2, 'Source', 'X', 'a.cpp') } }, env);
  assert.equal(r.projectDir, game2);
  void root;
});

test('T06 the home folder is never a project root, even with ~/.git or ~/package.json', () => {
  const { home, env } = world();
  fs.mkdirSync(path.join(home, '.git'));
  fs.writeFileSync(path.join(home, 'package.json'), '{}');
  const loose = path.join(home, 'scratch');
  fs.mkdirSync(loose);
  assert.equal(findRoot(loose, home), null);
  const r = resolveProject({ cwd: home, tool_name: 'Bash', tool_input: { command: `cd ${loose} && node a.js` } }, env);
  assert.equal(r.projectDir, loose); // the folder the work happened in, not home
});

test('T07 a cd into a folder that does not exist falls back to the session folder', () => {
  const { home, env } = world();
  const r = resolveProject({ cwd: home, tool_name: 'Bash', tool_input: { command: 'cd /no/such/dir && make' } }, env);
  assert.equal(r.projectDir, home);
});

// ---------- 2. "what was tried" only lists this loop ----------
test('T08 an unrelated failed `ls` before the loop is left out of "what was tried"', () => {
  const { game, ev } = world();
  ev(fail(`cd "${game}" && ls Saved/Logs`, 'Exit code 1\nls: cannot access \'Saved/Logs\': No such file or directory'));
  ev(fail(build(game), UBT_ERR));
  ev(fail(build(game), UBT_ERR));
  ev(fail(build(game), UBT_ERR));
  const report = fs.readFileSync(path.join(game, 'LOOP-REPORT.md'), 'utf8');
  const tried = report.split('## What was tried')[1].split('##')[0];
  assert.doesNotMatch(tried, /ls Saved/);
  assert.match(tried, /^1\. Ran .*Build\.bat.*same error, #1/m);
  assert.match(tried, /earlier steps left out/);
});

test('T09 a different error in the middle of the loop is counted, not listed', () => {
  const { game, ev } = world();
  ev(fail(build(game), UBT_ERR));
  ev(fail(`cd "${game}" && git stash`, 'Exit code 1\nerror: could not write index'));
  ev(fail(build(game), UBT_ERR));
  ev(fail(build(game), UBT_ERR));
  const tried = fs.readFileSync(path.join(game, 'LOOP-REPORT.md'), 'utf8').split('## What was tried')[1].split('##')[0];
  assert.doesNotMatch(tried, /git stash/);
  assert.match(tried, /1 unrelated failed command left out/);
});

test('T10 a same-command stop lists every failure of that command, even with changing messages', () => {
  const { game, ev } = world();
  for (let i = 0; i < 6; i++) ev(fail(build(game), `Exit code 6\nScratch.cpp(12): error C2065: 'Name${i}': undeclared identifier`));
  const tried = fs.readFileSync(path.join(game, 'LOOP-REPORT.md'), 'utf8').split('## What was tried')[1].split('##')[0];
  assert.equal((tried.match(/Build\.bat/g) || []).length, 6);
});

// ---------- 3. the goal line ----------
test('T11 the task is the first real request; "build it again" and "yes" do not replace it', () => {
  const { game, ev } = world();
  ev({ hook_event_name: 'UserPromptSubmit', prompt: 'Add a scratch file with an undeclared identifier and build the editor target 3 times' });
  ev({ hook_event_name: 'UserPromptSubmit', prompt: 'yes' });
  ev({ hook_event_name: 'UserPromptSubmit', prompt: 'build it again' });
  ev({ hook_event_name: 'UserPromptSubmit', prompt: 'Use Development config instead of DebugGame this time' });
  for (let i = 0; i < 3; i++) ev(fail(build(game), UBT_ERR));
  const report = fs.readFileSync(path.join(game, 'LOOP-REPORT.md'), 'utf8');
  assert.match(report, /Task \(first request this session\): "Add a scratch file/);
  assert.match(report, /Latest instruction: "Use Development config/);
  assert.doesNotMatch(report, /"build it again"/);
  assert.match(report, /Goal: Add a scratch file/);
});

// ---------- 4. after a stop: let the agent clean up, tell the user what changed ----------
function stoppedWithScratch() {
  const w = world();
  const scratch = path.join(w.game, 'Source', 'Ashwake', 'Scratch.cpp');
  w.ev(pre('Write', { file_path: scratch, content: 'int x = Undeclared;' }));
  w.ev({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: scratch, content: 'int x = Undeclared;' }, tool_response: { type: 'create' } });
  fs.writeFileSync(scratch, 'int x = Undeclared;');
  for (let i = 0; i < 2; i++) w.ev(fail(build(w.game), UBT_ERR));
  const s = w.ev(fail(build(w.game), UBT_ERR));
  return { ...w, scratch, s };
}
const denied = (o) => Boolean(o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision === 'deny');

test('T12 the stop tells the agent exactly what to say, including the files it created', () => {
  const { s } = stoppedWithScratch();
  const c = s.hookSpecificOutput.additionalContext;
  assert.match(c, /Reply to the user with this, then stop/);
  assert.match(c, /Files I changed in this session: Source\/Ashwake\/Scratch\.cpp \(created\)/);
  assert.match(s.stopReason, /Files changed in this session: Source\/Ashwake\/Scratch\.cpp \(created\)/);
});

test('T13 after the stop, reading and deleting the scratch file it created are allowed; the next other call is stopped', () => {
  const { game, ev } = stoppedWithScratch();
  assert.equal(denied(ev(pre('Read', { file_path: path.join(game, 'LOOP-REPORT.md') }))), false);
  assert.equal(denied(ev(pre('Bash', { command: `cd "${game}" && rm Source/Ashwake/Scratch.cpp` }))), false);
  const next = ev(pre('Bash', { command: `cd "${game}" && Build.bat` }));
  assert.equal(denied(next), true);
  assert.equal(next.continue, false);
  // delivered once: the user's next message brings the tools back
  assert.equal(denied(ev(pre('Bash', { command: 'echo hi' }))), false);
});

test('T14 after the stop, deleting files it did not create, recursive deletes, globs and chains are all refused', () => {
  for (const cmd of [
    (g) => `cd "${g}" && rm Ashwake.uproject`,
    (g) => `rm -rf "${g}/Source"`,
    (g) => `cd "${g}" && rm Source/Ashwake/*.cpp`,
    (g) => `cd "${g}" && rm Source/Ashwake/Scratch.cpp && Build.bat`,
    (g) => `cd "${g}" && rm Source/Ashwake/Scratch.cpp > /dev/null`,
    () => 'git checkout -- .',
  ]) {
    const { game, ev } = stoppedWithScratch();
    const o = ev(pre('Bash', { command: cmd(game) }));
    assert.equal(denied(o), true, cmd(game));
  }
});

test('T15 at most 3 allowed calls slip through before the stop lands', () => {
  const { game, ev } = stoppedWithScratch();
  for (let i = 0; i < 3; i++) assert.equal(denied(ev(pre('Read', { file_path: path.join(game, `f${i}`) }))), false);
  assert.equal(denied(ev(pre('Read', { file_path: path.join(game, 'f9') }))), true);
});

test('T16 Windows delete of the created file is allowed too', () => {
  const { game, ev } = stoppedWithScratch();
  const rel = path.join('Source', 'Ashwake', 'Scratch.cpp');
  assert.equal(denied(ev(pre('PowerShell', { command: `Set-Location "${game}"; Remove-Item -Force "${rel}"` }))), false);
});
