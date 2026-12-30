import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const descriptions = {
  'pr/41': 'Re-export the date helpers',
  'pr/42': 'Add a date formatter',
  'pr/43': 'Format the invoice total',
};

export const fixLine = "export { format } from './money.mjs';";

// Build a real commit graph, including the competing exports. No fixtures are
// special-cased by the checker. A constant identity and timestamp make it portable.
export function createDemo({ fixed = false, noise = 0 } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'mergecue-demo-'));
  const dispose = () => rmSync(cwd, { recursive: true, force: true });
  const env = {
    PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'MergeCue Demo', GIT_AUTHOR_EMAIL: 'demo@example.invalid',
    GIT_COMMITTER_NAME: 'MergeCue Demo', GIT_COMMITTER_EMAIL: 'demo@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  const git = (args, input) => execFileSync('git', args, {
    cwd, env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  const blobs = new Map();
  function commit(branch, files, parent) {
    const lines = Object.entries(files).map(([file, source]) => {
      if (!blobs.has(source)) blobs.set(source, git(['hash-object', '-w', '--stdin'], source));
      return `100644 blob ${blobs.get(source)}\t${file}\n`;
    });
    const tree = git(['mktree'], lines.join(''));
    const sha = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', branch]);
    git(['update-ref', `refs/heads/${branch}`, sha]);
    return sha;
  }
  try {
    git(['init', '--bare', '--template=', '--initial-branch=main', '--quiet', '.']);
    const baseFiles = {
      'money.mjs': 'export const format = cents => (cents / 100).toFixed(2);\n',
      'date.mjs': 'export const now = () => new Date();\n',
      'index.mjs': "export * from './money.mjs';\n",
    };
    const base = commit('main', baseFiles);
    commit('pr/41', {
      ...baseFiles,
      'index.mjs': baseFiles['index.mjs'] + "export * from './date.mjs';\n" +
        (fixed ? fixLine + '\n' : ''),
    }, base);
    commit('pr/42', {
      ...baseFiles,
      'date.mjs': baseFiles['date.mjs'] + 'export const format = date => date.toISOString();\n',
    }, base);
    commit('pr/43', {
      ...baseFiles,
      'invoice.mjs': "import { format } from './index.mjs';\nexport const total = format(2500);\n",
    }, base);
    const refs = Object.keys(descriptions);
    for (let i = 0; i < noise; i++) {
      refs.push(`pr/${100 + i}`);
      commit(refs.at(-1), { ...baseFiles, [`extra-${i}.mjs`]: `export const n = ${i};\n` }, base);
    }
    return { cwd, base: 'main', refs, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
