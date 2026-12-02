'use strict';
// Which project does this hook event belong to? Claude Code passes the folder the
// session started in (CLAUDE_PROJECT_DIR) and the shell's cwd. Neither follows an
// agent that runs `cd C:\Game && Build.bat` from a session started in the home
// folder, so the report and memory ended up in the home folder. Here we look at
// where the event actually happened: the `cd` at the start of a command, or the
// folder of the file being edited. Then we walk up to the project root.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const STRONG = ['.git', '.doom-loop-guard.json', '.hg', '.svn'];
const BUILD_FILE = /\.(uproject|sln)$|^(package\.json|Cargo\.toml|go\.mod|pyproject\.toml|build\.gradle(\.kts)?|pom\.xml)$/i;

const isDir = (d) => { try { return Boolean(d) && fs.statSync(d).isDirectory(); } catch { return false; } };
const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() || path.resolve(a) === path.resolve(b);
function inside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// `cd dir && ...`, `cd /d "C:\x" && ...`, `pushd x; ...`, `Set-Location x; ...`
function leadingCd(cmd) {
  const m = /^\s*(?:cd|pushd|chdir|Set-Location|sl)\s+(?:\/d\s+|-Path\s+|-LiteralPath\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;|\|\|)/i.exec(String(cmd || ''));
  return m ? (m[1] || m[2] || m[3]) : null;
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (/^~[\\/]/.test(p)) return path.join(home, p.slice(2));
  return p.replace(/^\$HOME(?=[\\/]|$)/, home).replace(/^%USERPROFILE%(?=[\\/]|$)/i, home);
}

// The folder this event happened in, if the event says.
function hintDir(input, home) {
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const base = isDir(input.cwd) ? input.cwd : process.cwd();
  if (SHELL_TOOLS.has(input.tool_name)) {
    const cd = leadingCd(ti.command);
    if (cd) return path.resolve(base, expandHome(cd, home));
  }
  const file = ti.file_path || ti.notebook_path;
  if (typeof file === 'string' && file) return path.dirname(path.resolve(base, expandHome(file, home)));
  return isDir(input.cwd) ? path.resolve(input.cwd) : null;
}

// Nearest folder with a repo marker; failing that, the nearest with a build file.
// Never the home folder or the filesystem root: ~/.git or ~/package.json is not a project.
function findRoot(dir, home) {
  const chain = [];
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if ((home && same(d, home)) || path.dirname(d) === d) break;
    chain.push(d);
    if (chain.length > 40) break;
  }
  const strong = chain.find((d) => STRONG.some((m) => exists(path.join(d, m))));
  if (strong) return strong;
  return chain.find((d) => { try { return fs.readdirSync(d).some((n) => BUILD_FILE.test(n)); } catch { return false; } }) || null;
}

function resolveProject(input, env = process.env) {
  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());
  const sessionDir = path.resolve([env.CLAUDE_PROJECT_DIR, input.cwd].find(isDir) || process.cwd());
  const hint = hintDir(input, home);
  if (!hint || !isDir(hint)) return { projectDir: sessionDir, sessionDir };
  // A session started in a real project keeps it for anything inside it (monorepos
  // keep one memory). The home folder or a plain folder of projects is not one.
  const sessionIsProject = !same(sessionDir, home) && path.dirname(sessionDir) !== sessionDir
    && findRoot(sessionDir, home) !== null;
  if (sessionIsProject && inside(hint, sessionDir)) return { projectDir: sessionDir, sessionDir };
  const root = findRoot(hint, home);
  if (root) return { projectDir: root, sessionDir };
  return { projectDir: inside(hint, sessionDir) && !same(sessionDir, home) ? sessionDir : hint, sessionDir };
}

module.exports = { resolveProject, leadingCd, findRoot, hintDir };
