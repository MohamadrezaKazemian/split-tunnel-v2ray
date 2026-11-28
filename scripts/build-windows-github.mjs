import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

function run(program, args, inherit = false) {
  const result = spawnSync(program, args, { encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe' });
  if (result.error) throw new Error(`Could not start ${program}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${program} failed${result.stderr ? `: ${result.stderr.trim()}` : ` (exit ${result.status})`}`);
  return result.stdout?.trim() ?? '';
}

try {
  const status = run('git', ['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude)windows-build/**']);
  if (status) throw new Error('The working tree has uncommitted changes. Commit and push the changes you want in the build first.\n' + status);
  const branch = run('git', ['branch', '--show-current']);
  if (!branch) throw new Error('Check out a branch before building.');
  const head = run('git', ['rev-parse', 'HEAD']);
  const remote = run('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]).split(/\s+/)[0];
  if (remote !== head) throw new Error('The current commit is not the head of this branch on origin. Push it first.');
  console.log(`Starting Windows build for ${branch} (${head.slice(0, 12)})...`);
  const dispatch = run('gh', ['workflow', 'run', 'windows.yml', '--ref', branch]);
  const id = dispatch.match(/\/actions\/runs\/(\d+)/)?.[1];
  if (!id) throw new Error('GitHub accepted the request but did not return its run URL. Find it with: gh run list --workflow windows.yml');
  console.log(dispatch);
  // Verify the run before downloading, including when the branch moved during dispatch.
  const details = JSON.parse(run('gh', ['run', 'view', id, '--json', 'headSha,event,workflowName']));
  if (details.headSha !== head || details.event !== 'workflow_dispatch' || details.workflowName !== 'Windows build') throw new Error(`Run ${id} does not match the requested commit and workflow; no artifact was downloaded.`);
  run('gh', ['run', 'watch', id, '--exit-status'], true);
  const directory = resolve('windows-build', `run-${id}`);
  mkdirSync(directory, { recursive: true });
  run('gh', ['run', 'download', id, '--name', 'split-tunnel-windows-x64', '--dir', directory], true);
  console.log(`Windows installer downloaded to ${directory}`);
} catch (error) {
  console.error(`Windows build failed: ${error.message}`);
  process.exitCode = 1;
}
