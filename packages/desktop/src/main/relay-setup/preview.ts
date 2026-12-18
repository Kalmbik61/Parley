import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { shQuote } from './input.js';
import type { Plan, PlanCommand } from './plan.js';

export type PreviewImage = { arch: 'amd64' | 'arm64'; ref: string; id: string; file: string; sha256: string; config?: string };
export type PreviewImages = Partial<Record<'amd64' | 'arm64', PreviewImage>>;

const HEX = /^[a-f0-9]{64}$/;
const ID = /^sha256:[a-f0-9]{64}$/;
const refOf = (id: string) => `parley-relay:preview-${id.slice(7)}`;
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function readFile<T>(file: string, read: (fd: number, size: number) => T): T {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) throw new Error('Expected a regular file');
    return read(fd, stat.size);
  } finally { closeSync(fd); }
}

function archiveHash(file: string): string {
  return readFile(file, (fd) => {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let length: number;
    while ((length = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, length));
    return hash.digest('hex');
  });
}

export function loadPreviewImages(env: NodeJS.ProcessEnv, isPackaged: boolean): PreviewImages | undefined {
  const dir = env.PARLEY_RELAY_PREVIEW_DIR;
  if (isPackaged || !dir || !path.isAbsolute(dir)) return undefined;
  try {
    if (!lstatSync(dir).isDirectory()) return undefined;
    const manifest: unknown = readFile(path.join(dir, 'manifest.json'), (fd, size) => {
      if (size > 65_536) throw new Error('Manifest too large');
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const length = readSync(fd, data, offset, size - offset, null);
        if (length === 0) throw new Error('Truncated manifest');
        offset += length;
      }
      return JSON.parse(data.toString('utf8'));
    });
    if (!record(manifest) || Object.keys(manifest).sort().join(',') !== 'images,version' || manifest.version !== 1 ||
        !Array.isArray(manifest.images) || manifest.images.length < 1 || manifest.images.length > 2) return undefined;
    const images: PreviewImages = {};
    for (const entry of manifest.images) {
      if (!record(entry) || !['arch,file,id,sha256', 'arch,config,file,id,sha256'].includes(Object.keys(entry).sort().join(','))) return undefined;
      const { arch, id, file, sha256, config } = entry;
      if ((arch !== 'amd64' && arch !== 'arm64') || images[arch] || typeof id !== 'string' || !ID.test(id) ||
          (config !== undefined && (typeof config !== 'string' || !ID.test(config))) ||
          typeof sha256 !== 'string' || !HEX.test(sha256) || file !== `relay-${arch}.tar.gz`) return undefined;
      const local = path.join(dir, file);
      if (archiveHash(local) !== sha256) return undefined;
      // Legacy bundles use the classic Docker config ID. New bundles carry both verified IDs.
      images[arch] = { arch, id, ref: refOf(id), file: local, sha256, ...(config !== undefined ? { config } : {}) };
    }
    return images;
  } catch { return undefined; }
}

/** The caller supplies a valid update plan, whose intent remains `install` in the shared plan contract. */
export function withPreviewImage(plan: Plan, image: PreviewImage): Plan {
  if (plan.blocked !== null || ('unchanged' in plan && plan.unchanged) || plan.steps.length === 0 || plan.intent !== 'install') return plan;
  let config: string;
  try {
    if ((image.arch !== 'amd64' && image.arch !== 'arm64') || !ID.test(image.id) || !HEX.test(image.sha256) ||
        (image.config !== undefined && !ID.test(image.config)) || image.ref !== refOf(image.id) || !path.isAbsolute(image.file)) throw new Error('Invalid preview image');
    if (archiveHash(image.file) !== image.sha256) throw new Error('Changed preview archive');
    config = image.config ?? image.id;
  } catch {
    return { ...plan, blocked: 'The local preview image is invalid. Prepare the preview archive again.', steps: [] };
  }
  const ids = [...new Set([image.id, config])];
  const format = shQuote('{{.Id}}|{{.Os}}|{{.Architecture}}');
  const matches = (variable: string) => ids.map((id) => `[ "$${variable}" = ${shQuote(`${id}|linux|${image.arch}`)} ]`).join(' || ');
  const inspect = (target: string) => `docker image inspect --format ${format} ${target} 2>/dev/null`;
  const check = `actual=$(${inspect(shQuote(image.ref))}) && { ${matches('actual')}; }`;
  const command: PlanCommand & { stdinFile: string } = {
    stdinFile: image.file,
    show: `Verify SHA-256 and load the test image from this branch; tag ${image.ref}`,
    run: [
      'set -eu',
      'umask 077',
      'tmp=$(mktemp -d /tmp/parley-relay-preview.XXXXXXXXXX)',
      `trap 'rm -rf "$tmp"' EXIT`,
      `trap 'exit 1' HUP INT TERM`,
      'cat > "$tmp/image.tar.gz"',
      `printf '%s  %s\n' ${shQuote(image.sha256)} "$tmp/image.tar.gz" | sha256sum -c - >/dev/null`,
      'docker image load --input "$tmp/image.tar.gz" >/dev/null',
      "loaded=''",
      `for candidate in ${ids.map(shQuote).join(' ')}; do`,
      `  if actual=$(${inspect('"$candidate"')}) && [ "$actual" = "$candidate|linux|${image.arch}" ]; then loaded=$candidate; break; fi`,
      'done',
      '[ -n "$loaded" ]',
      `docker image tag "$loaded" ${shQuote(image.ref)}`,
      check,
    ].join('\n'),
  };
  const steps = plan.steps.flatMap((step) => {
    if (step.id !== 'image') return [step];
    const commands = step.commands.filter((c) => c.show !== `docker pull ${image.ref}`);
    return commands.length === 0 ? [] : [{ ...step, commands }];
  });
  return {
    ...plan,
    notes: [...plan.notes, 'A local test image from this branch will be transferred to the server. It is not a published release.'],
    steps: [{ id: 'preview', title: 'Test Relay image from this branch', check, checkShow: `Verify image ID and architecture: ${image.ref}`, commands: [command] }, ...steps],
  };
}
