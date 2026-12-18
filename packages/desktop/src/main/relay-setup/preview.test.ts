import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPreviewImages, withPreviewImage, type PreviewImage } from './preview.js';
import type { Plan } from './plan.js';

const roots: string[] = [];
const primary = `sha256:${hash(JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${hash(JSON.stringify({ architecture: 'amd64', os: 'linux' }))}` } }))}`;
const ref = `parley-relay:preview-${primary.slice(7)}`;
const script = path.resolve(import.meta.dirname, '../../../scripts/relay-preview.mjs');
const root = () => { const dir = mkdtempSync(path.join(os.tmpdir(), 'relay-preview-test-')); roots.push(dir); return dir; };
function hash(data: Buffer | string) { return createHash('sha256').update(data).digest('hex'); }

function fixture(arch: 'amd64' | 'arm64' = 'amd64', tags: string[] | null = null, blobs = false, blob: 'valid' | 'hash' | 'config' | 'missing' = 'valid') {
  const dir = root();
  const contents = path.join(dir, 'contents');
  mkdirSync(contents);
  const config = JSON.stringify({ architecture: arch, os: 'linux' });
  const configId = `sha256:${hash(config)}`;
  const configFile = blobs ? `blobs/sha256/${configId.slice(7)}` : `${configId.slice(7)}.json`;
  mkdirSync(path.dirname(path.join(contents, configFile)), { recursive: true });
  writeFileSync(path.join(contents, configFile), config);
  writeFileSync(path.join(contents, 'manifest.json'), JSON.stringify([{ Config: configFile, RepoTags: tags, Layers: [] }]));
  const manifestBody = JSON.stringify({ schemaVersion: 2, config: { digest: blob === 'config' ? `sha256:${'b'.repeat(64)}` : configId } });
  const id = `sha256:${hash(manifestBody)}`;
  const blobFile = `blobs/sha256/${id.slice(7)}`;
  mkdirSync(path.dirname(path.join(contents, blobFile)), { recursive: true });
  if (blob !== 'missing') writeFileSync(path.join(contents, blobFile), blob === 'hash' ? 'changed' : manifestBody);
  const file = path.join(dir, `relay-${arch}.tar.gz`);
  execFileSync('tar', ['-czf', file, '-C', contents, 'manifest.json', configFile, ...(blob === 'missing' ? [] : [blobFile])]);
  const image: PreviewImage = { arch, ref: `parley-relay:preview-${id.slice(7)}`, id, file, sha256: hash(readFileSync(file)), config: configId };
  const manifest = { version: 1, images: [{ arch, id, config: configId, file: path.basename(file), sha256: image.sha256 }] };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return { dir, image, configId, manifest };
}

function plan(image: PreviewImage): Plan {
  return {
    intent: 'install', blocked: null, address: 'relay.example.test', mode: 'caddy', proxy: null, web: null, notes: [],
    steps: [
      { id: 'files', title: 'Update files', check: null, checkShow: null, commands: [{ run: 'write config', show: 'write config' }] },
      { id: 'image', title: 'Images', check: 'docker image inspect relay caddy', checkShow: 'inspect images', interruptible: true,
        commands: [{ run: 'pull local', show: `docker pull ${image.ref}` }, { run: 'pull caddy', show: 'docker pull caddy@sha256:fixed' }] },
      { id: 'start', title: 'Restart', check: null, checkShow: null, commands: [{ run: 'restart', show: 'restart' }] },
    ],
  };
}

function fakeDocker(dir: string, body: string) {
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}\n${body}`, { mode: 0o700 });
  // macOS has shasum rather than sha256sum; the remote target is Linux.
  writeFileSync(path.join(bin, 'sha256sum'), '#!/bin/sh\nexec shasum -a 256 "$@"\n', { mode: 0o700 });
  return { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_DIR: dir };
}

afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('loadPreviewImages', () => {
  it('loads explicitly enabled unpackaged archives, computes the ref and supports either architecture', () => {
    for (const arch of ['amd64', 'arm64'] as const) {
      const { dir, image } = fixture(arch, null, arch === 'arm64');
      expect(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: dir }, false)).toEqual({ [arch]: image });
    }
    expect(loadPreviewImages({}, false)).toBeUndefined();
    expect(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: 'relative' }, false)).toBeUndefined();
    expect(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: fixture().dir }, true)).toBeUndefined();
  });

  it('keeps the legacy classic-ID manifest compatible without invoking tar', () => {
    const { dir, image, configId } = fixture();
    const legacy = { arch: image.arch, file: image.file, sha256: image.sha256 };
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: 1, images: [
      { arch: image.arch, id: configId, file: path.basename(image.file), sha256: image.sha256 },
    ] }));
    const previous = process.env.PATH;
    process.env.PATH = '';
    try {
      expect(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: dir }, false)).toEqual({ amd64: {
        ...legacy, id: configId, ref: `parley-relay:preview-${configId.slice(7)}`,
      } });
    } finally { process.env.PATH = previous; }
  });

  it('rejects malformed manifests, unexpected names, IDs, hashes, duplicates and extra fields', () => {
    const { dir, manifest } = fixture();
    const entry = manifest.images[0]!;
    for (const value of [null, {}, { ...manifest, version: 2 }, { ...manifest, images: [] },
      { ...manifest, images: [entry, entry] },
      ...[{ file: '../other.tar.gz' }, { arch: 's390x' }, { id: 'sha256:123' }, { config: 'sha256:123' }, { config: null }, { sha256: 'a'.repeat(63) }, { ref: 'foreign:tag' }]
        .map((patch) => ({ ...manifest, images: [{ ...entry, ...patch }] }))]) {
      writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(value));
      expect(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: dir }, false)).toBeUndefined();
    }
    writeFileSync(path.join(dir, 'manifest.json'), ' '.repeat(65_537));
    expect(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: dir }, false)).toBeUndefined();
  });

  it('rejects corrupt files, symlinks and directories', () => {
    for (const kind of ['hash', 'symlink', 'directory', 'manifest-link', 'root-link']) {
      const { dir, image } = fixture();
      let target = dir;
      if (kind === 'hash') writeFileSync(image.file, 'corrupted');
      if (kind === 'symlink' || kind === 'directory') {
        rmSync(image.file);
        if (kind === 'symlink') symlinkSync(path.join(dir, 'manifest.json'), image.file);
        else mkdirSync(image.file);
      }
      if (kind === 'manifest-link') {
        rmSync(path.join(dir, 'manifest.json'));
        symlinkSync(image.file, path.join(dir, 'manifest.json'));
      }
      if (kind === 'root-link') { target = path.join(root(), 'linked'); symlinkSync(dir, target); }
      expect(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: target }, false), kind).toBeUndefined();
    }
  });
});

describe('withPreviewImage', () => {
  it('prepends a streamed preview before writes, preserves Caddy and leaves the original plan intact', () => {
    const { image } = fixture();
    const original = plan(image);
    const result = withPreviewImage(original, image);
    expect(original.steps[1]!.commands).toHaveLength(2);
    expect(result.steps.map((step) => step.id)).toEqual(['preview', 'files', 'image', 'start']);
    expect(result.steps[0]!.commands[0]).toMatchObject({ stdinFile: image.file });
    expect(JSON.stringify(result.steps.map((step) => [step.checkShow, step.commands.map((c) => c.show)]))).not.toContain(image.file);
    expect(result.steps[2]!.commands).toEqual([original.steps[1]!.commands[1]]);
    expect(result.notes.join(' ')).toMatch(/test image.*branch/i);
  });

  it('does not modify blocked, unchanged, empty, rollback or remove plans', () => {
    const { image } = fixture();
    for (const patch of [{ blocked: 'blocked' }, { unchanged: true }, { steps: [] }, { intent: 'rollback' as const }, { intent: 'remove' as const }]) {
      const original = { ...plan(image), ...patch };
      expect(withPreviewImage(original, image)).toBe(original);
    }
    const original = plan(image);
    original.steps[1]!.commands.pop();
    expect(withPreviewImage(original, image).steps.some((s) => s.id === 'image')).toBe(false);
  });

  it.each(['missing', 'changed', 'symlink'])('blocks an archive that became %s before writes', (kind) => {
    const { dir, image } = fixture();
    rmSync(image.file);
    if (kind === 'changed') writeFileSync(image.file, 'changed');
    if (kind === 'symlink') symlinkSync(path.join(dir, 'manifest.json'), image.file);
    const result = withPreviewImage(plan(image), image);
    expect(result.blocked).toMatch(/local preview image is invalid/);
    expect(result.steps).toEqual([]);
    expect(result.blocked).not.toContain(image.file);
  });

  it.each(['manifest', 'config'])('loads and tags the exact %s ID, skips only the right image and cleans up', (mode) => {
    const { dir, image, configId } = fixture();
    const id = mode === 'manifest' ? primary : configId;
    const env = fakeDocker(dir, `
const fs = require('node:fs'), p = require('node:path');
const args = process.argv.slice(2), dir = process.env.TEST_DIR;
fs.appendFileSync(p.join(dir, 'calls'), JSON.stringify(args) + '\\n');
const loaded = p.join(dir, 'loaded'), tagged = p.join(dir, 'tagged');
if (args[1] === 'load') { fs.writeFileSync(loaded, args.at(-1)); process.exit(0); }
if (args[1] === 'tag') { if (args[2] !== ${JSON.stringify(id)}) process.exit(2); fs.writeFileSync(tagged, 'yes'); process.exit(0); }
if (args[1] === 'inspect' && fs.existsSync(loaded) && (args.at(-1) === ${JSON.stringify(id)} || (args.at(-1) === ${JSON.stringify(ref)} && fs.existsSync(tagged)))) {
 process.stdout.write(${JSON.stringify(`${id}|linux|amd64`)}); process.exit(0);
}
process.exit(1);`);
    const step = withPreviewImage(plan(image), image).steps[0]!;
    expect(spawnSync('sh', ['-c', step.check!], { env }).status).not.toBe(0);
    const run = spawnSync('sh', ['-c', step.commands[0]!.run], { env, input: readFileSync(image.file), encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(spawnSync('sh', ['-c', step.check!], { env }).status).toBe(0);
    const uploaded = readFileSync(path.join(dir, 'loaded'), 'utf8');
    expect(() => readFileSync(uploaded)).toThrow();
    expect(readFileSync(path.join(dir, 'calls'), 'utf8')).not.toContain('pull');
  });

  it('rejects a changed archive before load and wrong IDs or architectures before tag', () => {
    for (const failure of ['hash', 'id', 'arch', 'tag']) {
      const { dir, image } = fixture();
      const env = fakeDocker(dir, `
const fs = require('node:fs'), p = require('node:path');
const args = process.argv.slice(2), dir = process.env.TEST_DIR;
fs.appendFileSync(p.join(dir, 'calls'), args[1] + '\\n');
if (args[1] === 'load') process.exit(0);
if (args[1] === 'tag') process.exit(0);
if (args[1] === 'inspect') { process.stdout.write(${JSON.stringify(`${failure === 'id' ? `sha256:${'b'.repeat(64)}` : primary}|linux|${failure === 'arch' ? 'arm64' : 'amd64'}`)}); process.exit(${failure === 'tag' ? '(args.at(-1) === ' + JSON.stringify(ref) + ' ? 1 : 0)' : '0'}); }
process.exit(1);`);
      const command = withPreviewImage(plan(image), image).steps[0]!.commands[0]!.run;
      const result = spawnSync('sh', ['-c', command], { env, input: failure === 'hash' ? Buffer.from('changed') : readFileSync(image.file) });
      expect(result.status, failure).not.toBe(0);
      const calls = failure === 'hash' ? '' : readFileSync(path.join(dir, 'calls'), 'utf8');
      if (failure === 'hash') expect(readdirSync(dir)).not.toContain('calls');
      if (failure === 'id' || failure === 'arch') expect(calls).not.toContain('tag');
    }
  });
});

describe('relay-preview script (fake Docker only)', () => {
  it.each([{ args: ['amd64'], classic: false }, { args: ['arm64'], classic: true }, { args: [], classic: false }])('builds $args (classic=$classic), saves only IDs and publishes a loadable bundle last', ({ args, classic }) => {
    const amd64 = fixture();
    const arm64 = fixture('arm64', null, true);
    const dir = root();
    const sources = { amd64: { file: amd64.image.file, config: amd64.configId, id: amd64.image.id }, arm64: { file: arm64.image.file, config: arm64.configId, id: arm64.image.id } };
    const output = path.join(dir, 'output');
    const env = fakeDocker(dir, `
const fs = require('node:fs'), p = require('node:path');
const args = process.argv.slice(2), dir = process.env.TEST_DIR;
const sources = ${JSON.stringify(sources)}, classic = ${classic};
fs.appendFileSync(p.join(dir, 'calls'), JSON.stringify(args) + '\\n');
if (fs.existsSync(p.join(dir, 'output', 'manifest.json'))) process.exit(3);
if (args[0] === 'build' || args[0] === 'buildx') {
  const arch = args[args.indexOf('--platform') + 1].slice(6);
  fs.writeFileSync(p.join(dir, 'arch'), arch);
  if (args.includes('--metadata-file')) fs.writeFileSync(args[args.indexOf('--metadata-file') + 1], JSON.stringify({
    'containerimage.digest': sources[arch].id
  }));
  process.exit(0);
}
const arch = fs.readFileSync(p.join(dir, 'arch'), 'utf8');
if (args[1] === 'inspect') { process.stdout.write(JSON.stringify([{ Id: classic ? sources[arch].config : sources[arch].id, Os: 'linux', Architecture: arch }])); process.exit(0); }
if (args[0] === 'save') { process.stdout.write(require('node:zlib').gunzipSync(fs.readFileSync(sources[arch].file))); process.exit(0); }
if (args[1] === 'rm') process.exit(0);
process.exit(1);`);
    const result = spawnSync(process.execPath, [script, output, ...args], { env, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const arches = args.length ? args : ['amd64', 'arm64'];
    expect(Object.keys(loadPreviewImages({ PARLEY_RELAY_PREVIEW_DIR: output }, false)!)).toEqual(arches);
    expect(readdirSync(output).sort()).toEqual(['manifest.json', ...arches.map((arch) => `relay-${arch}.tar.gz`)]);
    for (const file of readdirSync(output)) expect(statSync(path.join(output, file)).mode & 0o777).toBe(0o600);
    const calls = readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
    expect(calls.filter((call) => call[0] === 'save')).toEqual(arches.map((arch) => ['save', classic ? sources[arch as keyof typeof sources].config : sources[arch as keyof typeof sources].id]));
    expect(calls.flat()).not.toContain('--push');
    for (const call of calls.filter((call) => call[0] === 'buildx')) {
      expect(call).toEqual(expect.arrayContaining(['build', '--provenance=false', '--load']));
    }
    const manifest = JSON.parse(readFileSync(path.join(output, 'manifest.json'), 'utf8'));
    expect(manifest.images.map((image: { config: string }) => image.config)).toEqual(arches.map((arch) => sources[arch as keyof typeof sources].config));
  });

  it.each(['build', 'inspect', 'save', 'hash', 'config', 'missing', 'tagged', 'arch'])('does not publish a partial manifest after %s fails', (failure) => {
    const { dir, image } = fixture(failure === 'arch' ? 'arm64' : 'amd64', failure === 'tagged' ? ['foreign:tag'] : null, true,
      failure === 'hash' || failure === 'config' || failure === 'missing' ? failure : 'valid');
    const output = path.join(dir, 'output');
    const env = fakeDocker(dir, `
const fs = require('node:fs'), p = require('node:path');
const args = process.argv.slice(2), dir = process.env.TEST_DIR;
if (args[1] === 'rm') { fs.writeFileSync(p.join(dir, 'cleaned'), args.at(-1)); process.exit(0); }
if (args[0] === 'buildx') {
  process.exit(${failure === 'build' ? 1 : 0});
}
if (args[1] === 'inspect') { process.stdout.write(JSON.stringify([{ Id: ${JSON.stringify(failure === 'inspect' ? `sha256:${'b'.repeat(64)}` : image.id)}, Os: 'linux', Architecture: 'amd64' }])); process.exit(0); }
if (args[0] === 'save') { process.stdout.write(require('node:zlib').gunzipSync(fs.readFileSync(${JSON.stringify(image.file)}))); process.exit(${failure === 'save' ? 1 : 0}); }
process.exit(1);`);
    const result = spawnSync(process.execPath, [script, output, 'amd64'], { env, encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(readdirSync(output)).toEqual([]);
    expect(readFileSync(path.join(dir, 'cleaned'), 'utf8')).toMatch(/^parley-relay:preview-build-/);
  });

  it('rejects invalid arguments and nonempty output without Docker', () => {
    const dir = root();
    writeFileSync(path.join(dir, 'keep'), 'unchanged');
    for (const args of [[], [dir, 's390x'], [dir]]) {
      const result = spawnSync(process.execPath, [script, ...args], { env: { ...process.env, PATH: '' }, encoding: 'utf8' });
      expect(result.status).not.toBe(0);
    }
    expect(readFileSync(path.join(dir, 'keep'), 'utf8')).toBe('unchanged');
  });
});
