import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { requestEdit } from '../src/ops/adviser.mjs';

function executable(t, body, name = 'adapter') {
  const dir = mkdtempSync(join(tmpdir(), 'mc-test-ai-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
  return file;
}
const context = { source: 'sent via stdin', mode: 'imports' };

test('adapters get a narrow stdin request, isolated cwd and no inherited GitHub credentials', async t => {
  const command = executable(t, `
    let raw = '';
    process.stdin.on('data', c => raw += c);
    process.stdin.on('end', () => {
      const req = JSON.parse(raw);
      if (req.schemaVersion !== 1 || !req.instructions || process.argv.length !== 2 ||
          process.env.MERGECUE_GITHUB_TOKEN || process.env.MERGECUE_TEST_PRIVATE) process.exit(9);
      console.log(JSON.stringify({before:req.context.source, after:process.cwd()}));
    });
  `, 'trusted adapter');
  process.env.MERGECUE_TEST_PRIVATE = 'synthetic-test-value';
  t.after(() => { delete process.env.MERGECUE_TEST_PRIVATE; });
  const edit = await requestEdit(context, { command });
  assert.equal(edit.before, context.source);
  assert.match(edit.after, /mergecue-adviser-/);
  assert.equal(existsSync(edit.after), false);
});

test('a rejected response, output overflow or failed command never discloses its contents', async t => {
  for (const body of [
    'console.log("bad private-data")',
    'console.log(JSON.stringify({before:"x",after:"private-data",path:"y"}))',
    'console.log("private-data".repeat(400000))',
    'console.error("private-data");process.exit(7)',
  ]) {
    const command = executable(t, body);
    await assert.rejects(requestEdit(context, { command }), e => !e.message.includes('private-data'));
  }
  await assert.rejects(requestEdit(context, { command: './adapter' }), /absolute/);
  await assert.rejects(requestEdit(context, { command: '/nonexistent/mergecue-test-adapter' }), /not found/);
});

test('timeout and cancellation end the child and remove temporary resources', async t => {
  const command = executable(t, 'setInterval(()=>{},5000);');
  await assert.rejects(requestEdit(context, { command, timeoutMs: 100 }), /timed out/);
  const controller = new AbortController();
  const task = requestEdit(context, { command, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(task, /canceled/);
  await assert.rejects(requestEdit(context, { command, signal: controller.signal }), { name: 'AbortError' });
});

test('new edits require an explicit adapter and never try an unrelated program from PATH', async () => {
  await assert.rejects(requestEdit(context), /requires --ai-command/);
});

test('an adapter must return a single edit, without event envelopes or competing edits', async t => {
  const edit = JSON.stringify({ before: 'one', after: 'two' });
  for (const output of [edit + edit, 'commentary ' + edit, JSON.stringify({ result: edit })]) {
    const command = executable(t, 'console.log(' + JSON.stringify(output) + ');');
    await assert.rejects(requestEdit(context, { command }), /valid before/);
  }
  const command = executable(t, 'console.log(' + JSON.stringify(edit) + ');');
  assert.deepEqual(await requestEdit(context, { command }), { before: 'one', after: 'two' });
});
