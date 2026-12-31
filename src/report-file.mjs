import { lstatSync, writeFileSync, renameSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function writeHtml(target, html, force) {
  const path = resolve(target);
  if (!force) {
    try { writeFileSync(path, html, { flag: 'wx', mode: 0o600 }); }
    catch (err) {
      if (err.code === 'EEXIST') throw new Error(`${target} already exists. Use --force to replace the report.`);
      throw err;
    }
    return;
  }
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current && !current.isFile()) throw new Error('Refusing to replace a non-regular file.');
  const scratch = mkdtempSync(join(dirname(path), '.mergecue-'));
  try {
    const temporary = join(scratch, 'report.html');
    writeFileSync(temporary, html, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
