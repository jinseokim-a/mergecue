import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isUtf8 } from 'node:buffer';

const digest = data => createHash('sha256').update(data).digest('hex');
const fileOptions = { flag: 'wx', mode: 0o600, flush: true };

export function saveReceipt(dir, change, test, diff) {
  const patch = join(dir, change.id + '.patch');
  const receipt = { id: change.id, sha: change.sha, file: change.file, test: test ?? null, digest: digest(diff) };
  writeFileSync(patch, diff, fileOptions);
  writeFileSync(patch + '.json', JSON.stringify(receipt) + '\n', fileOptions);
  return patch;
}

function privateText(file, maxBytes) {
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > maxBytes || stat.mode & 0o077) {
      throw new Error('Expected private repair files.');
    }
    const bytes = readFileSync(fd);
    if (!isUtf8(bytes)) throw new Error('Invalid repair encoding.');
    return bytes.toString('utf8');
  } finally { closeSync(fd); }
}

export function readReceipt(dir, { id, sha, file, test }) {
  const patch = join(dir, id + '.patch');
  let diff, receipt;
  try {
    diff = privateText(patch, 512 * 1024);
    receipt = JSON.parse(privateText(patch + '.json', 8192));
  } catch {
    throw new Error('Could not read the original private repair files.');
  }
  if (receipt?.id !== id || receipt.sha !== sha || receipt.file !== file || receipt.digest !== digest(diff)) {
    throw new Error('Saved repair metadata or patch has changed.');
  }
  if (receipt.test !== (test ?? null)) throw new Error('Retry with the same test selection used for verification.');
  return { diff, patch };
}
