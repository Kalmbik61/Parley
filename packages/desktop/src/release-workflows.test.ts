/**
 * Страж workflow GitHub Actions (`.github/workflows/`, план релиза 0.1.0, V4 и V5). Файлы выполняются только на
 * GitHub, а ошибка в них всплывает в худший момент — при выпуске. Тест держит то, что нельзя менять случайно:
 * безопасность (имя тега и другие строки извне не попадают в `run`, токен — только в `env` шага, который зовёт
 * `gh`, действия закреплены по SHA, права задач), состав шагов CI и цепочку create-release → build-mac →
 * publish-release.
 *
 * YAML не разбирается: пакета для этого в зависимостях нет, а файлы пишутся в одном ровном стиле — хватает
 * регулярных выражений по тексту, как в `release-config.test.ts`. Шаг проверки «коммит тега — в master» тест
 * ещё и выполняет: берёт его `run` из файла и гоняет в настоящем git-репозитории во временном каталоге.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');
const names = readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name));
const read = (name: string): string => readFileSync(path.join(workflowsDir, name), 'utf8');
const ci = read('ci.yml');
const release = read('release.yml');
const pages = read('pages.yml');

/**
 * Действия, которые workflow вправе брать: каждое — по полному SHA коммита, версия — в комментарии рядом. Подвижный
 * тег (`@v4`) переставляют без единого коммита в этом репозитории, и чужой код исполнялся бы в задаче с токеном на
 * запись; SHA не переставить. Новое действие или новая версия — осознанная правка этого списка вместе с workflow
 * (SHA — `git ls-remote --tags <репозиторий> <тег>`, у аннотированного тега — строка с `^{}`).
 */
const ALLOWED_ACTIONS: Record<string, { sha: string; version: string }> = {
  'actions/cache': { sha: '0057852bfaa89a56745cba8c7296529d2fc39830', version: 'v4.3.0' },
  'actions/checkout': { sha: '11d5960a326750d5838078e36cf38b85af677262', version: 'v4.4.0' },
  'actions/deploy-pages': { sha: '368f82528645a54fb793d4d04e342629a3f51346', version: 'v5.0.1' },
  'actions/setup-node': { sha: '49933ea5288caeca8642d1e84afbd3f7d6820020', version: 'v4.4.0' },
  'actions/upload-artifact': { sha: 'ea165f8d65b6e75b540449e92b4886f43607fa02', version: 'v4.6.2' },
  'actions/upload-pages-artifact': {
    sha: 'fc324d3547104276b827a68afc52ff2a11cc49c9',
    version: 'v5.0.0',
  },
  'docker/setup-buildx-action': { sha: 'e468171a9de216ec08956ac3ada2f0791b6bd435', version: 'v3.11.1' },
  'docker/setup-qemu-action': { sha: '29109295f81e9208d7d86ff1c6c12d2833863392', version: 'v3.6.0' },
  'pnpm/action-setup': { sha: 'b906affcce14559ad1aafd4ab0e942779e9f58b1', version: 'v4.3.0' },
};

/** Тексты всех `run:` файла: однострочные и блочные (`|`, `>` с `-`/`+`). Комментарии не попадают. */
function runScripts(workflow: string): string[] {
  const lines = workflow.split('\n');
  const scripts: string[] = [];
  for (const [index, line] of lines.entries()) {
    const match = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const indent = (match[1] ?? '').length;
    const rest = (match[2] ?? '').trim();
    if (!/^[|>][+-]?\d*$/.test(rest)) {
      scripts.push(rest);
      continue;
    }
    const body: string[] = [];
    for (const next of lines.slice(index + 1)) {
      if (next.trim() !== '' && next.length - next.trimStart().length <= indent) break;
      body.push(next);
    }
    scripts.push(body.join('\n'));
  }
  return scripts;
}

/** Задачи файла: имя → текст от `  имя:` до следующей задачи. */
function jobsOf(workflow: string): Map<string, string> {
  const start = workflow.indexOf('\njobs:\n');
  const text = workflow.slice(start + '\njobs:\n'.length);
  const headers = [...text.matchAll(/^ {2}([\w-]+):\n/gm)];
  const jobs = new Map<string, string>();
  for (const [index, header] of headers.entries()) {
    const end = headers[index + 1]?.index ?? text.length;
    jobs.set(header[1] ?? '', text.slice(header.index, end));
  }
  return jobs;
}

/** Шаги задачи: текст от `      - name:` до следующего шага. */
function stepsOf(job: string): string[] {
  return job.split(/^(?= {6}- )/m).slice(1);
}

const stepName = (step: string): string => /^ {6}- name: (.+)$/m.exec(step)?.[1] ?? '(без имени)';

describe('workflow: общие правила безопасности', () => {
  it('есть ci.yml, release.yml и pages.yml', () => {
    expect(names).toEqual(expect.arrayContaining(['ci.yml', 'release.yml', 'pages.yml']));
  });

  it.each(names)(
    '%s: нет pull_request_target — код PR из форка не получает токен с записью',
    (name) => {
      expect(read(name)).not.toMatch(/pull_request_target/);
    },
  );

  it.each(names)(
    '%s: ни одной подстановки ${{ … }} в run — тег и прочие строки извне идут через env',
    (name) => {
      const scripts = runScripts(read(name));

      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) expect(script).not.toContain('${{');
    },
  );

  it.each(names)(
    '%s: действия — из закреплённого списка, по полному SHA коммита, с версией в комментарии',
    (name) => {
      const used = [...read(name).matchAll(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/gm)].map(
        (match) => match[1] ?? '',
      );

      expect(used.length).toBeGreaterThan(0);
      for (const line of used) {
        const match = /^([\w.-]+\/[\w.-]+)@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/.exec(line);
        expect(match, `${name}: «${line}» — не вида «имя@<40 hex> # vX.Y.Z»`).not.toBeNull();
        const [, action = '', sha, version] = match ?? [];
        expect(ALLOWED_ACTIONS[action], `${name}: ${action}`).toEqual({ sha, version });
      }
    },
  );

  it.each(names)('%s: checkout не оставляет токен в .git (persist-credentials: false)', (name) => {
    const text = read(name);
    const checkouts = text.match(/uses: actions\/checkout@[0-9a-f]{40}/g) ?? [];

    expect(checkouts.length).toBeGreaterThan(0);
    expect(text.match(/^\s+persist-credentials: false$/gm) ?? []).toHaveLength(checkouts.length);
  });

  it.each(names)(
    '%s: токен репозитория — только в env отдельного шага, не в env задачи или workflow',
    (name) => {
      const lines = read(name)
        .split('\n')
        .filter((line) => line.includes('secrets.'));

      for (const line of lines)
        expect(line).toMatch(/^ {10}GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/);
    },
  );

  it.each(names)('%s: права токена заданы явно на верхнем уровне', (name) => {
    expect(read(name)).toMatch(/^permissions:\n {2}contents: (?:read|write)\n(?! )/m);
  });
});

describe('ci.yml (V4)', () => {
  it('запускается на pull request и push в master, на macos-15, права — только чтение', () => {
    expect(ci).toMatch(/^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[master\]\n/m);
    expect(ci).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(ci).toMatch(/^ {4}runs-on: macos-15$/m);
  });

  it('шаги по порядку: проверка рабочих документов, install --frozen-lockfile, build, typecheck, lint, юнит-тесты всех пакетов с --retry=1', () => {
    const [guard, ...rest] = runScripts(ci);
    // Рабочие документы в репозиторий не попадают (AGENTS.md): шаг падает, если в docs/ отслеживается что-то кроме install-ru.md.
    expect(guard).toContain('git ls-files docs TODOS.md RUN.md .ralph .ralphrc .omc');
    expect(guard).toContain("grep -v -x 'docs/install-ru.md'");
    expect(rest).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'pnpm typecheck',
      'pnpm lint',
      'pnpm -r --workspace-concurrency=1 --no-bail run test --retry=1',
    ]);
  });

  it('pnpm — той версии, что в packageManager корня: своей version у action-setup нет', () => {
    for (const text of [ci, release]) {
      // Шаг — до пустой строки: от `uses:` и его `with:` (если есть).
      const step = text.slice(text.indexOf('uses: pnpm/action-setup@')).split('\n\n')[0] ?? '';
      expect(step).toContain('pnpm/action-setup@');
      expect(step).not.toMatch(/\bversion:/);
    }
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      packageManager?: string;
    };
    expect(manifest.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
  });
});

describe('release.yml (V5)', () => {
  it('запускается на теге v* и вручную; у ручного запуска dry_run, по умолчанию включён', () => {
    expect(release).toMatch(
      /^on:\n {2}push:\n {4}tags: \['v\*'\]\n {2}workflow_dispatch:\n {4}inputs:\n {6}dry_run:\n/m,
    );
    expect(release).toMatch(
      /^ {6}dry_run:\n(?: {8}.*\n)*? {8}type: boolean\n(?: {8}.*\n)*? {8}default: true\n/m,
    );
    expect(release).toMatch(/^ {6}release_tag:\n(?: {8}.*\n)*? {8}type: string\n/m);
  });

  it('права: по умолчанию чтение, запись — у трёх задач, packages: write — только у relay-image; один прогон на ref, прерывать нельзя', () => {
    expect(release).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
    const jobs = jobsOf(release);
    expect([...jobs.keys()]).toEqual([
      'create-release',
      'relay-image',
      'build-mac',
      'publish-release',
    ]);
    for (const [name, job] of jobs) {
      expect(job, `${name}: права задачи`).toMatch(
        name === 'relay-image'
          ? /^ {4}permissions:\n {6}contents: read\n {6}packages: write\n(?! {6})/m
          : /^ {4}permissions:\n {6}contents: write\n(?! {6})/m,
      );
    }
    expect(release.match(/packages: write/g)).toHaveLength(1);
    expect(release).toMatch(
      /^concurrency:\n {2}group: release-\$\{\{ inputs\.release_tag \|\| github\.ref \}\}\n {2}cancel-in-progress: false\n/m,
    );
  });

  it('четыре задачи по цепочке: create-release → relay-image → build-mac → publish-release', () => {
    expect(release).toMatch(
      /^ {2}create-release:\n[\s\S]*\n {2}relay-image:\n[\s\S]*\n {2}build-mac:\n[\s\S]*\n {2}publish-release:\n/m,
    );
    expect(release).toMatch(
      /^ {2}relay-image:\n(?: {4}.*\n| *\n)*? {4}needs: create-release\n/m,
    );
    expect(release).toMatch(
      /^ {2}build-mac:\n(?: {4}.*\n| *\n)*? {4}needs: \[create-release, relay-image\]\n/m,
    );
    expect(release).toMatch(
      /^ {2}publish-release:\n(?: {4}.*\n| *\n)*? {4}needs: \[create-release, relay-image, build-mac\]\n/m,
    );
    // Пробный прогон: create-release пропущена, и publish-release тоже; условия на publish-release нет.
    expect(release).toMatch(
      /^ {4}if: github\.event_name == 'push' \|\| inputs\.dry_run == false$/m,
    );
    expect(release.slice(release.indexOf('\n  publish-release:'))).not.toMatch(/^ {4}if:/m);
  });

  it('тег — только значением TAG в env, никогда в run', () => {
    for (const line of release.split('\n').filter((item) => item.includes('github.ref_name'))) {
      expect(line).toMatch(/^ {10}TAG: \$\{\{ inputs\.release_tag \|\| github\.ref_name \}\}$/);
    }
    expect(release).toMatch(/node scripts\/release\/prepare-release\.mjs/);
  });

  it('manual recovery builds the exact validated tag and raises macOS nofile before packaging', () => {
    const buildCheckout = stepsOf(jobsOf(release).get('build-mac') ?? '').find(
      (step) => stepName(step) === 'Checkout',
    );
    const packaging = stepsOf(jobsOf(release).get('build-mac') ?? '').find(
      (step) => stepName(step) === 'Package for macOS',
    );

    expect(buildCheckout).toMatch(/^ {10}ref: \$\{\{ inputs\.release_tag \|\| github\.ref \}\}$/m);
    expect(packaging).toContain('sudo sysctl -w kern.maxfiles=524288 kern.maxfilesperproc=262144');
    expect(packaging).toContain('ulimit -n 262144');
    expect(packaging).toContain('pnpm --filter @parley/desktop dist --mac --arm64 --x64 --publish never');
  });

  it('сборка на macos-15: install с повтором, build, fetch-node для двух архитектур, dist с электрон-билдером', () => {
    const scripts = runScripts(release).join('\n----\n');

    expect(release).toMatch(/^ {2}build-mac:\n(?: {4}.*\n)*? {4}runs-on: macos-15$/m);
    expect(scripts).toMatch(
      /for attempt in 1 2 3; do\n\s+if pnpm install --frozen-lockfile; then exit 0; fi/,
    );
    const order = [
      'pnpm build',
      'pnpm --filter @parley/desktop fetch-node arm64 x64',
      'pnpm --filter @parley/desktop dist --mac --arm64 --x64 --publish never',
      'bash scripts/release/verify-packaged-apps.sh',
    ].map((command) => scripts.indexOf(command));
    expect(
      order.every((position) => position >= 0),
      `команды на месте: ${order.join(', ')}`,
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('кэш electron и electron-builder — по pnpm-lock', () => {
    expect(release).toMatch(/uses: actions\/cache@[0-9a-f]{40} # v4\.\d+\.\d+/);
    expect(release).toMatch(/^ {12}~\/Library\/Caches\/electron$/m);
    expect(release).toMatch(/^ {12}~\/Library\/Caches\/electron-builder$/m);
    expect(release).toContain("hashFiles('pnpm-lock.yaml')");
  });

  it('загрузка в релиз — только в настоящем релизе; пробный прогон кладёт файлы в артефакты', () => {
    expect(release).toMatch(
      /- name: Upload the files to the draft release\n\s+if: needs\.create-release\.result == 'success'\n/,
    );
    expect(release).toMatch(
      /- name: Keep the files as run artifacts\n\s+if: needs\.create-release\.result == 'skipped'\n/,
    );
  });

  it('electron-builder ничего не публикует (--publish never) и токена у сборки нет: файлы в черновик кладёт шаг ниже', () => {
    const scripts = runScripts(release);
    expect(scripts.filter((script) => script.includes('--publish always'))).toEqual([]);
    expect(scripts.filter((script) => script.includes('--publish never'))).toHaveLength(1);
    // Шаг один на оба режима: пробный прогон и настоящий собирают одной командой.
    expect(release).not.toMatch(/- name: Package for macOS \(dry run\)/);
  });

  it('токен — только у шагов, которые зовут gh или скрипты scripts/release; сборка и установка зависимостей его не получают', () => {
    let withToken = 0;
    for (const [jobName, job] of jobsOf(release)) {
      for (const step of stepsOf(job)) {
        if (!step.includes('GH_TOKEN')) continue;
        withToken += 1;
        const script = runScripts(step).join('\n');
        const where = `${jobName} / ${stepName(step)}`;
        expect(script, where).toMatch(/\bgh (?:api|release) |node scripts\/release\/|\bdocker login /);
        expect(script, where).not.toMatch(/\b(?:pnpm|npm|npx|yarn|electron-builder)\b/);
      }
    }
    // create-release (черновик), relay-image (вход в GHCR), build-mac (загрузка, гейт), publish-release (проверка, публикация).
    expect(withToken).toBe(6);
  });

  it('загрузка в черновик — после сборки, проверки собранного и SHA256SUMS.txt: битые файлы в релиз не попадают', () => {
    const names = stepsOf(jobsOf(release).get('build-mac') ?? '').map(stepName);
    const at = (name: string): number => {
      expect(names, name).toContain(name);
      return names.indexOf(name);
    };

    expect(at('Package for macOS')).toBeLessThan(at('Verify the packaged apps'));
    expect(at('Verify the packaged apps')).toBeLessThan(at('Create SHA256SUMS.txt'));
    expect(at('Create SHA256SUMS.txt')).toBeLessThan(at('Upload the files to the draft release'));
    expect(at('Upload the files to the draft release')).toBeLessThan(
      at('Check the release is still a draft'),
    );
  });

  it('SHA256SUMS.txt по всем dmg и zip уходит в релиз вместе с файлами сборки', () => {
    const scripts = runScripts(release);

    expect(
      scripts.some((script) => script.includes('shasum -a 256 *.dmg *.zip > SHA256SUMS.txt')),
    ).toBe(true);
    // Те же файлы, что публиковал бы electron-builder (dmg, zip, blockmap, latest-mac.yml), и сверка сумм.
    expect(scripts).toContain(
      'gh release upload "$TAG" *.dmg *.zip *.blockmap latest-mac.yml SHA256SUMS.txt --clobber --repo "$GITHUB_REPOSITORY"',
    );
    expect(release).toMatch(
      /- name: Upload the files to the draft release\n(?: {8}.*\n)*? {8}working-directory: packages\/desktop\/dist\n/,
    );
  });

  it('гейты: после загрузки — релиз ещё черновик (с возвратом в черновик), перед публикацией — черновик и все файлы', () => {
    const scripts = runScripts(release);

    expect(scripts).toContain('node scripts/release/assert-github-release-is-draft.mjs --restore');
    const publish =
      scripts.find((script) => script.includes('verify-release-required-assets.mjs')) ?? '';
    expect(publish.indexOf('assert-github-release-is-draft.mjs')).toBeGreaterThanOrEqual(0);
    expect(publish).not.toContain('--restore');
    expect(publish.indexOf('assert-github-release-is-draft.mjs')).toBeLessThan(
      publish.indexOf('verify-release-required-assets.mjs'),
    );
  });

  it('публикует одна команда, в одной задаче: --draft=false и prerelease по тегу', () => {
    expect(release.match(/--draft=false/g)).toHaveLength(1);
    expect(runScripts(release)).toContain(
      'gh release edit "$TAG" --repo "$GITHUB_REPOSITORY" --draft=false --prerelease="$PRERELEASE"',
    );
    expect(release.slice(release.indexOf('\n  publish-release:'))).toContain('--draft=false');
  });

  it('черновик создаёт create-release: с названием «Parley <версия>», заметками из файла и --verify-tag', () => {
    const create = runScripts(release).find((script) => script.includes('gh release create')) ?? '';

    expect(create).toContain('--draft --verify-tag');
    expect(create).toContain(
      '--title "Parley $VERSION" --notes-file "$NOTES_FILE" --prerelease="$PRERELEASE"',
    );
  });

  it('create-release забирает всю историю: без неё нельзя проверить, что коммит тега лежит в master', () => {
    const checkout = stepsOf(jobsOf(release).get('create-release') ?? '').find(
      (step) => stepName(step) === 'Checkout',
    );

    expect(checkout).toMatch(/^ {10}fetch-depth: 0$/m);
    expect(checkout).toMatch(/^ {10}persist-credentials: false$/m);
  });

  it('проверка коммита тега идёт после разбора тега и до создания черновика', () => {
    const names = stepsOf(jobsOf(release).get('create-release') ?? '').map(stepName);
    const check = names.indexOf('Check the tagged commit is in master');

    expect(check).toBeGreaterThan(names.indexOf('Check the tag and read the release notes'));
    expect(check).toBeLessThan(names.indexOf('Create the draft release'));
  });

  describe('relay-image', () => {
    const job = (): string => jobsOf(release).get('relay-image') ?? '';
    const step = (name: string): string =>
      stepsOf(job()).find((item) => stepName(item) === name) ?? '';

    it('собирает packages/relay/Dockerfile для amd64 и arm64 с меткой source и пушит тег версии', () => {
      const script = runScripts(step('Build and push the image')).join('\n');

      expect(job()).toMatch(/^ {4}runs-on: ubuntu-latest$/m);
      expect(script).toContain('--platform linux/amd64,linux/arm64');
      expect(script).toContain('--file packages/relay/Dockerfile');
      expect(script).toContain(
        'org.opencontainers.image.source=https://github.com/Kalmbik61/Parley',
      );
      expect(script).toContain('--tag "ghcr.io/kalmbik61/parley-relay:$VERSION"');
      expect(script).toContain('--push');
      expect(job()).toMatch(/^ {6}digest: \$\{\{ steps\.push\.outputs\.digest \}\}$/m);
    });

    it('digest проверяется регулярным выражением sha256:<64 hex> до записи в output', () => {
      const script = runScripts(step('Build and push the image')).join('\n');

      expect(script).toContain('^sha256:[0-9a-f]{64}$');
      expect(script.indexOf('^sha256:[0-9a-f]{64}$')).toBeLessThan(
        script.indexOf('echo "digest=$digest"'),
      );
    });

    it('пробный прогон: вход и push пропускаются, digest пуст', () => {
      expect(step('Log in to GHCR')).toMatch(/^ {8}if: needs\.create-release\.result == 'success'$/m);
      const script = runScripts(step('Build and push the image')).join('\n');
      const dry = script.slice(0, script.indexOf('--push'));

      expect(step('Build and push the image')).toMatch(
        /^ {10}PUSH: \$\{\{ needs\.create-release\.result == 'success' \}\}$/m,
      );
      expect(dry).toContain('if [ "$PUSH" != "true" ]; then');
      expect(dry).toContain('echo "digest=" >> "$GITHUB_OUTPUT"');
    });

    it('образы QEMU и BuildKit закреплены по digest, а не по подвижному тегу', () => {
      expect(step('Set up QEMU')).toMatch(/^ {10}image: tonistiigi\/binfmt@sha256:[0-9a-f]{64}$/m);
      expect(step('Set up Buildx')).toMatch(
        /^ {10}driver-opts: image=moby\/buildkit@sha256:[0-9a-f]{64}$/m,
      );
    });

    it('токен — только у шага входа; сборка и push его не получают', () => {
      expect(step('Log in to GHCR')).toContain('GH_TOKEN');
      expect(step('Build and push the image')).not.toContain('GH_TOKEN');
      expect(step('Build and push the image')).not.toContain('secrets.');
    });
  });

  it('build-mac берёт digest образа через env сборки и в настоящем выпуске падает без него', () => {
    const steps = stepsOf(jobsOf(release).get('build-mac') ?? '');
    const find = (name: string): string => steps.find((item) => stepName(item) === name) ?? '';
    const env = /^ {10}PARLEY_RELAY_IMAGE_DIGEST: \$\{\{ needs\.relay-image\.outputs\.digest \}\}$/m;

    expect(find('Build')).toMatch(env);
    expect(find('Package for macOS')).toMatch(env);
    const check = find('Check the relay image digest');
    expect(check).toMatch(/^ {8}if: needs\.create-release\.result == 'success'$/m);
    expect(runScripts(check).join('\n')).toContain('^sha256:[0-9a-f]{64}$');
    expect(steps.map(stepName).indexOf('Check the relay image digest')).toBeLessThan(
      steps.map(stepName).indexOf('Build'),
    );
    expect(find('Check the relay image digest is baked into the app')).toContain(
      'grep -rqF "$DIGEST" packages/desktop/out/main',
    );
  });

  it('publish-release перед публикацией проверяет, что образ тянется без входа', () => {
    const steps = stepsOf(jobsOf(release).get('publish-release') ?? '');
    const names = steps.map(stepName);
    const gate = steps[names.indexOf('Check the relay image is public')] ?? '';
    const script = runScripts(gate).join('\n');

    expect(names.indexOf('Check the relay image is public')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('Check the relay image is public')).toBeLessThan(
      names.indexOf('Publish the release'),
    );
    expect(script).toContain('docker logout ghcr.io');
    expect(script).toContain('docker buildx imagetools inspect "ghcr.io/kalmbik61/parley-relay@$DIGEST"');
    expect(script).toContain('make the parley-relay package public');
    expect(gate).not.toContain('GH_TOKEN');
  });

  it('все скрипты, которые зовут workflow, лежат в репозитории', () => {
    const referenced = new Set(
      [...runScripts(release), ...runScripts(ci)].flatMap(
        (script) => script.match(/scripts\/release\/[\w.-]+/g) ?? [],
      ),
    );

    expect(referenced.size).toBeGreaterThanOrEqual(4);
    for (const script of referenced)
      expect(existsSync(path.join(repoRoot, script)), script).toBe(true);
  });
});

describe('pages.yml (сайт на GitHub Pages)', () => {
  it('запускается на push в master с изменениями сайта, на pull request, после Release и вручную', () => {
    expect(pages).toMatch(
      /^on:\n {2}push:\n {4}branches: \[master\]\n {4}paths: \['site\/\*\*', 'scripts\/site\/\*\*', '\.github\/workflows\/pages\.yml'\]\n {2}pull_request:\n {4}paths: \[[^\n]*'site\/\*\*'[^\n]*\]\n/m,
    );
    // Событие release от токена репозитория других workflow не запускает, а завершение Release — запускает.
    expect(pages).toMatch(
      /^ {2}workflow_run:\n {4}workflows: \[Release\]\n {4}types: \[completed\]\n/m,
    );
    expect(pages).toMatch(/^ {2}workflow_dispatch:\n/m);
    expect(pages).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
  });

  it('задачи: test, затем deploy; test гоняет тесты разбора заметок релиза', () => {
    const jobs = jobsOf(pages);

    expect([...jobs.keys()]).toEqual(['test', 'deploy']);
    expect(runScripts(jobs.get('test') ?? '')).toEqual([
      'node --test scripts/site/releases.test.mjs',
    ]);
  });

  it('deploy: после test, только не на pull request и только из master, права pages и id-token, окружение github-pages', () => {
    const deploy = jobsOf(pages).get('deploy') ?? '';

    expect(deploy).toMatch(/^ {4}needs: test$/m);
    expect(deploy).toMatch(
      /^ {4}if: github\.ref == 'refs\/heads\/master' && github\.event_name != 'pull_request'$/m,
    );
    expect(deploy).toMatch(
      /^ {4}permissions:\n {6}contents: read\n {6}pages: write\n {6}id-token: write\n(?! {6})/m,
    );
    expect(deploy).toMatch(/^ {4}environment:\n {6}name: github-pages\n/m);
  });

  it('в Pages уходит папка site; шаги deploy идут по порядку: снимок релизов, загрузка, выкладка', () => {
    const steps = stepsOf(jobsOf(pages).get('deploy') ?? '');

    expect(steps.map(stepName)).toEqual([
      'Checkout',
      'Snapshot the release list',
      'Upload the site',
      'Deploy',
    ]);
    expect(steps[2]).toMatch(/^ {10}path: site$/m);
  });

  it('снимок релизов отсекает черновики и пререлизы в jq и пишется токеном только в этом шаге', () => {
    const step =
      stepsOf(jobsOf(pages).get('deploy') ?? '').find(
        (item) => stepName(item) === 'Snapshot the release list',
      ) ?? '';
    const script = runScripts(step).join('\n');

    expect(script).toContain('select((.draft or .prerelease) | not)');
    expect(script).toContain('> site/releases.json');
    expect(step).toMatch(/^ {10}GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m);
    expect(pages.match(/secrets\./g)).toHaveLength(1);
  });

  it('один прогон на ref, выкладку не прерываем', () => {
    expect(pages).toMatch(
      /^concurrency:\n {2}group: pages-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false\n/m,
    );
  });

  it('тест, который гоняет workflow, и снимок в .gitignore лежат в репозитории', () => {
    expect(existsSync(path.join(repoRoot, 'scripts', 'site', 'releases.test.mjs'))).toBe(true);
    expect(readFileSync(path.join(repoRoot, '.gitignore'), 'utf8')).toMatch(
      /^site\/releases\.json$/m,
    );
  });
});

describe('release.yml: шаг «коммит тега лежит в master» — выполняется как написан', () => {
  const script =
    runScripts(release).find((text) => text.includes('merge-base --is-ancestor')) ?? '';
  let repo = '';

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.test',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.test',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]): string => {
    const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = (file: string): string => {
    writeFileSync(path.join(repo, file), file);
    git('add', file);
    git('commit', '-q', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  const runStep = (tag = 'v1.0.0') =>
    spawnSync('bash', ['-c', script], { cwd: repo, env: { ...env, TAG: tag }, encoding: 'utf8' });

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'rel-master-'));
    git('init', '-q');
    git('symbolic-ref', 'HEAD', 'refs/heads/master');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('шаг в файле есть', () => {
    expect(script).toContain('git rev-parse --verify "${TAG}^{commit}"');
    expect(script).toContain('git merge-base --is-ancestor "$tagged_commit" origin/master');
  });

  it('тег на коммите из истории master (и на его конце) — проходит', () => {
    const first = commit('a');
    commit('b');
    git('tag', 'v1.0.0', first);
    git('tag', 'v1.0.1', 'master');
    // Так выглядит master после `actions/checkout` с `fetch-depth: 0`: ветка — как удалённая `origin/master`.
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');

    expect(runStep('v1.0.0').status).toBe(0);
    expect(runStep('v1.0.1').status).toBe(0);
  });

  it('тег на коммите ветки, которой нет в master, — релиз не создаётся', () => {
    commit('a');
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    git('checkout', '-q', '-b', 'feat/release');
    commit('c');
    git('tag', 'v1.0.0', 'HEAD');

    const result = runStep();

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^::error::The tagged commit is not in the history of master/m);
  });

  it('master не найден (нет origin/master) — тоже отказ, а не тихий пропуск', () => {
    commit('a');
    git('tag', 'v1.0.0', 'HEAD');

    expect(runStep().status).not.toBe(0);
  });
});
