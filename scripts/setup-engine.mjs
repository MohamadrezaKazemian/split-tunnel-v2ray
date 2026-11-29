import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFileSync, spawn } from 'node:child_process';

// Recreate the project's tiny placeholder icons without storing binary files in Git.
await mkdir('src-tauri/icons', { recursive: true });
await writeFile('src-tauri/icons/icon.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMApTg7hUgBg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAceQveApgBmoEcAAAAASUVORK5CYII=', 'base64'));
await writeFile('src-tauri/icons/icon.ico', Buffer.from('AAABAAEAICAAAAEAIABoAAAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAgAAAAIAgGAAAAc3p69AAAAC9JREFUeJztziEBAAAIAzAKU4O4VIAYNxPzq569pBIQEBAQEBAQEBAQEBAQEEgHHkL3gKYAZqBHAAAAAElFTkSuQmCC', 'base64'));

const version = '26.11.9';
const builds = {
  'linux-x64': ['linux', '64', 'b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82'],
  'linux-arm64': ['linux', 'arm64-v8a', '64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be'],
  'win32-x64': ['windows', '64', '1262522266337b824f07beb8e1375786b437683b3890105469088f8e17e0a69d'],
  'win32-arm64': ['windows', 'arm64-v8a', '9fdd48ff890e54ffdc37f92df9037c940fe4d4f914755b70cc644b97e9678a83'],
};
const build = builds[`${process.platform}-${process.arch}`];
if (!build) throw new Error(`Unsupported platform: ${process.platform}/${process.arch}; supported: Linux and Windows x64/arm64`);
const [os, archiveArch, expectedHash] = build;
const arch = process.arch === 'x64' ? 'amd64' : 'arm64';
const triple = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)?.[1];
if (!triple || !(os === 'linux' ? triple.includes('linux') : triple.includes('windows')) || !(arch === 'amd64' ? triple.startsWith('x86_64-') : triple.startsWith('aarch64-'))) throw new Error(`Rust host target does not match this platform: ${triple ?? 'unknown'}`);
if (os === 'windows' && arch === 'amd64' && triple !== 'x86_64-pc-windows-msvc') throw new Error('Windows x64 requires the x86_64-pc-windows-msvc Rust toolchain; install and select the MSVC toolchain first');
const name = `Xray-${os}-${archiveArch}`;
const extension = '.zip';
const member = `xray${os === 'windows' ? '.exe' : ''}`;
const sidecarDir = resolve('src-tauri/binaries');
const destination = join(sidecarDir, `xray-${triple}${os === 'windows' ? '.exe' : ''}`);
const tempDir = await mkdtemp(join(tmpdir(), 'split-tunnel-engine-'));
const archive = join(tempDir, name + extension);
const tempBinary = join(tempDir, member);
const tempXrayLicense = join(tempDir, 'Xray-LICENSE');
const tempWintun = join(tempDir, 'wintun.dll');
const tempWintunLicense = join(tempDir, 'LICENSE-Wintun');
const destinations = [
  { source: tempBinary, target: destination, mode: 0o755 },
  { source: tempXrayLicense, target: join(sidecarDir, 'Xray-LICENSE'), mode: 0o644 },
  ...(os === 'windows' ? [
    { source: tempWintun, target: join(sidecarDir, 'wintun.dll'), mode: 0o644 },
    { source: tempWintunLicense, target: join(sidecarDir, 'LICENSE-Wintun'), mode: 0o644 },
  ] : []),
];
async function extract(archivePath, archiveMember, outputPath) {
  const extractor = os === 'linux' ? 'unzip' : 'tar';
  const args = os === 'linux' ? ['-p', archivePath, archiveMember] : ['-xOf', archivePath, archiveMember];
  const child = spawn(extractor, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let errorOutput = '';
  child.stderr.on('data', chunk => { errorOutput += chunk.toString(); });
  const exit = new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolveExit() : reject(new Error(`Could not extract ${archiveMember} using ${extractor}: ${errorOutput.trim()}`)));
  });
  await Promise.all([pipeline(child.stdout, createWriteStream(outputPath, { flags: 'wx' })), exit]);
}
try {
  const url = `https://github.com/XTLS/Xray-core/releases/download/v${version}/${name}${extension}`;
  const maxAttempts = 3;
  let actualHash = '';
  console.log(`Downloading ${name}${extension}…`);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await unlink(archive).catch(() => {});
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000), headers: { 'user-agent': 'split-tunnel-engine-setup' } });
    if (!response.ok || !response.body) throw new Error(`Download failed: HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archive, { flags: 'wx' }));
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    actualHash = hash.digest('hex');
    if (actualHash === expectedHash) break;
    if (attempt < maxAttempts) {
      console.warn(`SHA-256 checksum mismatch on download ${attempt}/${maxAttempts}; retrying`);
      await new Promise(resolveDelay => setTimeout(resolveDelay, attempt * 500));
    }
  }
  if (actualHash !== expectedHash) throw new Error(`SHA-256 checksum mismatch; expected ${expectedHash}, got ${actualHash}; refusing to install the engine`);
  await extract(archive, member, tempBinary);
  await extract(archive, 'LICENSE', tempXrayLicense);
  if (os === 'windows') {
    await extract(archive, 'wintun.dll', tempWintun);
    await extract(archive, 'LICENSE-Wintun', tempWintunLicense);
  }
  if (os === 'linux') await chmod(tempBinary, 0o755);
  await mkdir(sidecarDir, { recursive: true });
  for (const { source, target, mode } of destinations) {
    const staging = `${target}.${process.pid}.tmp`;
    try {
      await pipeline(createReadStream(source), createWriteStream(staging, { flags: 'wx', mode }));
      await rename(staging, target);
    } finally { await unlink(staging).catch(() => {}); }
  }
  console.log(`Engine installed: ${destination}`);
  if (os === 'windows') console.log(`Wintun runtime and license installed in ${sidecarDir}`);
} finally {
  await unlink(archive).catch(() => {});
  await unlink(tempBinary).catch(() => {});
  await unlink(tempXrayLicense).catch(() => {});
  await unlink(tempWintun).catch(() => {});
  await unlink(tempWintunLicense).catch(() => {});
  await rmdir(tempDir).catch(() => {});
}
