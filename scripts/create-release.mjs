import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const run = (command, args, options = {}) => (execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }) ?? '').trim();
const read = path => readFileSync(path, 'utf8');
const files = ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'README.md', '.github/RELEASE_NOTES.md'];

try {
  const version = process.argv[2];
  if (process.argv.length !== 3 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? '')) throw new Error('Provide a stable version, for example: pnpm release <new-version>');
  const current = JSON.parse(read('package.json')).version;
  const oldParts = current.split('.').map(Number), newParts = version.split('.').map(Number);
  if (newParts.every((n, i) => n === oldParts[i]) || !newParts.some((n, i) => n > oldParts[i] && newParts.slice(0, i).every((v, j) => v === oldParts[j]))) throw new Error(`Version must be greater than ${current}.`);
  const status = run('git', ['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude)windows-build/**']);
  if (status) throw new Error(`Commit or otherwise resolve the working tree changes first:\n${status}`);
  const branch = run('git', ['branch', '--show-current']);
  if (!branch) throw new Error('Check out a branch before releasing.');
  const head = run('git', ['rev-parse', 'HEAD']);
  const remote = run('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]).split(/\s+/)[0];
  if (remote !== head) throw new Error('Push the current branch to origin before releasing.');
  const tag = `v${version}`;
  if (run('git', ['tag', '--list', tag]) || run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`])) throw new Error(`Tag ${tag} already exists.`);
  const secrets = run('gh', ['secret', 'list']);
  for (const name of ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD']) if (!secrets.split('\n').some(line => line.split(/\s+/)[0] === name)) throw new Error(`Missing GitHub Actions secret: ${name}`);

  const contents = new Map(files.map(path => [path, read(path)]));
  const replacements = [
    ['package.json', `"version": "${current}"`, `"version": "${version}"`],
    ['src-tauri/tauri.conf.json', `"version": "${current}"`, `"version": "${version}"`],
    ['src-tauri/Cargo.toml', `version = "${current}"`, `version = "${version}"`],
    ['src-tauri/Cargo.lock', `name = "split-tunnel-backend"\nversion = "${current}"`, `name = "split-tunnel-backend"\nversion = "${version}"`],
  ];
  for (const [path, before, after] of replacements) {
    const text = contents.get(path);
    if (!text.includes(before)) throw new Error(`Version mismatch in ${path}; expected ${current}.`);
    contents.set(path, text.replace(before, after));
  }
  for (const path of ['README.md', '.github/RELEASE_NOTES.md']) contents.set(path, contents.get(path).replaceAll(current, version));
  for (const [path, text] of contents) writeFileSync(path, text);
  run('git', ['add', '--', ...files]);
  run('git', ['commit', '-m', `Release ${tag}`, '-m', 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>']);
  run('git', ['tag', '-a', tag, '-m', `Release ${tag}`]);
  console.log(`Pushing ${tag} and the release commit...`);
  run('git', ['push', '--atomic', 'origin', `HEAD:refs/heads/${branch}`, `refs/tags/${tag}`], { stdio: 'inherit' });
  console.log(`Release workflow started for ${tag}. Watch it with: gh run list --workflow release.yml`);
  console.log('The workflow publishes the release after all Linux and Windows builds succeed.');
} catch (error) {
  console.error(`Release failed: ${error.stderr?.toString().trim() || error.message}`);
  console.error('If the failure occurred after version files were changed, inspect git status and the local tag before retrying.');
  process.exitCode = 1;
}
