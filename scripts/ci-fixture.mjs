// Used only in the disposable checkout of this repository's own CI job.
import { execFileSync } from 'node:child_process';
import { createDemo } from '../src/demo.mjs';

if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('This script is for a disposable GitHub runner.');
const fixture = createDemo();
try {
  execFileSync('git', ['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules',
    fixture.cwd, 'refs/heads/main:refs/mergecue/base',
    ...fixture.refs.map(ref => `refs/heads/${ref}:refs/mergecue/${ref}`),
  ]);
} finally {
  fixture.dispose();
}
