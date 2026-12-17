#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const digest = /^sha256:[a-f0-9]{64}$/;

function docker(args, capture = false) {
  const result = spawnSync('docker', args, { cwd: repo, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'], maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`docker ${args[0]} failed`);
  return result.stdout;
}

function archiveConfig(file, arch, id) {
  const extract = (name, maxBuffer) => {
    const result = spawnSync('tar', ['-xzOf', file, name], { maxBuffer, timeout: 30_000 });
    if (result.error || result.status !== 0) throw new Error('Invalid saved archive');
    return result.stdout;
  };
  const manifest = JSON.parse(extract('manifest.json', 65_536).toString('utf8'));
  if (!Array.isArray(manifest) || manifest.length !== 1 || !manifest[0] ||
      (manifest[0].RepoTags !== null && (!Array.isArray(manifest[0].RepoTags) || manifest[0].RepoTags.length !== 0))) throw new Error('Expected one untagged image');
  const config = manifest[0].Config;
  const match = typeof config === 'string' && /^(?:([a-f0-9]{64})\.json|blobs\/sha256\/([a-f0-9]{64}))$/.exec(config);
  if (!match) throw new Error('Invalid saved config path');
  const body = extract(config, 1024 * 1024);
  const hash = createHash('sha256').update(body).digest('hex');
  const value = JSON.parse(body.toString('utf8'));
  if (hash !== (match[1] ?? match[2]) || value.os !== 'linux' || value.architecture !== arch) throw new Error('Saved image architecture or config digest mismatch');
  const configId = `sha256:${hash}`;
  if (id !== configId) {
    const blob = extract(`blobs/sha256/${id.slice(7)}`, 1024 * 1024);
    if (`sha256:${createHash('sha256').update(blob).digest('hex')}` !== id) throw new Error('Saved image manifest digest mismatch');
    const manifest = JSON.parse(blob.toString('utf8'));
    if (manifest?.schemaVersion !== 2 || manifest.config?.digest !== configId) throw new Error('Saved image manifest does not match config');
  }
  return configId;
}

async function save(id, file) {
  const child = spawn('docker', ['save', id], { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('docker save failed')));
  });
  try {
    await Promise.all([exited, pipeline(child.stdout, createGzip(), createWriteStream(file, { flags: 'wx', mode: 0o600 }))]);
  } catch (error) { child.kill(); await exited.catch(() => {}); throw error; }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const [output, selected, ...extra] = process.argv.slice(2);
  if (!output || extra.length || (selected !== undefined && selected !== 'amd64' && selected !== 'arm64')) throw new Error('Usage: node packages/desktop/scripts/relay-preview.mjs <output-dir> [amd64|arm64]');
  const dir = path.resolve(output);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length !== 0) throw new Error('Output must be an empty, non-symlink directory');
  const temp = await mkdtemp(path.join(dir, '.preview-'));
  await chmod(temp, 0o700);
  const published = [];
  try {
    const images = [];
    for (const arch of selected ? [selected] : ['amd64', 'arm64']) {
      const tag = `parley-relay:preview-build-${randomUUID()}`;
      try {
        docker(['buildx', 'build', '--provenance=false', '--load', '--platform', `linux/${arch}`, '--file', path.join(repo, 'packages/relay/Dockerfile'), '--tag', tag, repo]);
        const inspected = JSON.parse(docker(['image', 'inspect', tag], true));
        const info = Array.isArray(inspected) && inspected.length === 1 ? inspected[0] : null;
        if (!info || !digest.test(info.Id) || info.Os !== 'linux' || info.Architecture !== arch) throw new Error('Built image ID or architecture mismatch');
        const file = `relay-${arch}.tar.gz`;
        const sha256 = await save(info.Id, path.join(temp, file));
        const config = archiveConfig(path.join(temp, file), arch, info.Id);
        images.push({ arch, id: info.Id, config, file, sha256 });
      } finally {
        // Remove only the unique build tag, leaving all pre-existing tags alone.
        const result = spawnSync('docker', ['image', 'rm', tag], { cwd: repo, stdio: 'ignore' });
        if (result.error || result.status !== 0) process.stderr.write('Could not remove the temporary preview build tag.\n');
      }
    }
    await writeFile(path.join(temp, 'manifest.json'), JSON.stringify({ version: 1, images }), { flag: 'wx', mode: 0o600 });
    for (const image of images) {
      await rename(path.join(temp, image.file), path.join(dir, image.file));
      published.push(image.file);
    }
    await rename(path.join(temp, 'manifest.json'), path.join(dir, 'manifest.json'));
    process.stdout.write(`Preview images prepared in ${dir}\n`);
  } catch (error) {
    for (const file of published) await rm(path.join(dir, file), { force: true });
    throw error;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
