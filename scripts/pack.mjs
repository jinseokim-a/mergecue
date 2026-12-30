// GitHub-source installs need normal dependencies. Mark them bundled only in
// the offline archive, where the locked packages are physically present.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const destination = resolve(process.argv[2] || '.');
const directory = mkdtempSync(join(tmpdir(), 'mergecue-package-'));
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  pkg.bundleDependencies = Object.keys(pkg.dependencies);
  delete pkg.scripts;
  delete pkg.devDependencies;
  writeFileSync(join(directory, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const copy = path => cpSync(join(root, path), join(directory, path), { recursive: true });
  for (const path of pkg.files) copy(path);
  for (const [path, info] of Object.entries(lock.packages)) {
    if (!path || info.dev) continue;
    const actual = JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));
    if (actual.version !== info.version) throw new Error(`Run npm ci before packaging ${path}.`);
    copy(path);
  }
  const filename = execFileSync('npm',
    ['pack', '--silent', '--ignore-scripts', '--offline', '--pack-destination', destination],
    { cwd: directory, encoding: 'utf8' }).trim();
  process.stdout.write(filename + '\n');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
