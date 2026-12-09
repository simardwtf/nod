// Plans, checks and publishes the fork's Windows installer on its own GitHub Releases.
// Commands: plan (pick the version), verify (check the built app), publish (create the release).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopBuildOptions, desktopOAuthClients } from '../../desktop/scripts/release-tools.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
export const installerFile = 'nod-Setup-x64.exe';
export const runtimeFile = 'nod-Runtime-win32-x64.tar.gz';
export const releaseAssets = [installerFile, runtimeFile, 'release-win32-x64.json', 'SHA256SUMS'];
export const releaseMarker = '<!-- nod-fork-windows-release -->';
const upstreamRepository = 'n8n-io/nod';
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const tagPattern = /^nod-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const shaPattern = /^[a-f0-9]{40}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const maximumAssetBytes = 2 * 1024 ** 3;
// Public client IDs that other apps registered. A fork must register its own.
const borrowedClients = new Map([['9d1c250a-e61b-44d9-88ed-5944d1962f5e', 'Claude Code']]);

function versionParts(value) {
  const match = versionPattern.exec(value ?? '');
  if (!match) throw new Error(`Invalid Nod version: ${value}`);
  return match.slice(1).map(Number);
}

export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
}

function nextPatch(version) {
  const [major, minor, patch] = versionParts(version);
  return `${major}.${minor}.${patch + 1}`;
}

export function forkRepository(value) {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value ?? ''))
    throw new Error('GITHUB_REPOSITORY must name the fork as owner/name.');
  if (value.toLowerCase() === upstreamRepository)
    throw new Error(`Fork releases never publish to ${upstreamRepository}.`);
  return value;
}

function sourceRevision(value) {
  if (!shaPattern.test(value ?? '')) throw new Error('NOD_FORK_SOURCE must be a full commit SHA.');
  return value;
}

export function releaseClients(env) {
  const options = desktopBuildOptions(
    Object.fromEntries(desktopOAuthClients.map(([name]) => [name, env[name]])),
  );
  const missing = desktopOAuthClients.filter(([, key]) => !options[key]).map(([name]) => name);
  if (missing.length)
    throw new Error(
      `Public fork releases need both sign-in client IDs. Set the repository ${missing.length > 1 ? 'variables' : 'variable'} ${missing.join(' and ')} to the public client IDs the providers issued for this fork.`,
    );
  for (const [name, key] of desktopOAuthClients) {
    const owner = borrowedClients.get(options[key].toLowerCase());
    if (owner)
      throw new Error(
        `${name} is ${owner}'s client ID. Register a client for this fork instead of reusing another app's.`,
      );
  }
  return Object.fromEntries(desktopOAuthClients.map(([, key]) => [key, options[key]]));
}

// Fork releases skip tags the fork copied from upstream.
// Each takes the first free tag newer than desktop/package.json and every published fork release.
export function nextForkVersion({ packageVersion, published, tagExists }) {
  let version = packageVersion;
  versionParts(version);
  for (const tag of published) {
    const match = tagPattern.exec(tag);
    if (match && compareVersions(match[1], version) >= 0) version = nextPatch(match[1]);
  }
  for (let attempt = 0; tagExists(`nod-v${version}`); attempt++) {
    if (attempt === 100) throw new Error('No free fork release tag within 100 patch versions.');
    version = nextPatch(version);
  }
  return version;
}

async function sha256(path) {
  const value = createHash('sha256');
  for await (const bytes of createReadStream(path)) value.update(bytes);
  return value.digest('hex');
}

export async function checkBundle({ directory, version, source }) {
  const manifest = JSON.parse(await readFile(join(directory, 'release-win32-x64.json'), 'utf8'));
  if (
    manifest.version !== version ||
    manifest.platform !== 'win32-x64' ||
    manifest.source !== source ||
    manifest.installer?.file !== installerFile ||
    manifest.runtime?.file !== runtimeFile
  )
    throw new Error('release-win32-x64.json does not describe this fork build.');
  if ('updateSourceUrl' in manifest)
    throw new Error('Fork releases must not name an update service.');
  for (const entry of [manifest.installer, manifest.runtime]) {
    const path = join(directory, entry.file);
    const { size } = await stat(path);
    if (
      !hashPattern.test(entry.sha256) ||
      size !== entry.bytes ||
      size < 1 ||
      size >= maximumAssetBytes ||
      (await sha256(path)) !== entry.sha256
    )
      throw new Error(`${entry.file} does not match release-win32-x64.json.`);
  }
  const sums = await readFile(join(directory, 'SHA256SUMS'), 'utf8');
  if (
    sums !==
    `${manifest.installer.sha256}  ${installerFile}\n${manifest.runtime.sha256}  ${runtimeFile}\n`
  )
    throw new Error('SHA256SUMS does not match the installer and runtime archive.');
  return manifest;
}

export async function checkApplication({
  application,
  version,
  source,
  repository,
  clients,
  manifest,
}) {
  const { version: appVersion, nodBuild } = JSON.parse(
    await readFile(join(application, 'resources/app/package.json'), 'utf8'),
  );
  if (appVersion !== version || nodBuild?.source !== source || nodBuild.platform !== 'win32-x64')
    throw new Error('The packaged app does not match this fork build.');
  if (nodBuild.releaseRepository !== repository)
    throw new Error(
      `The app must download its runtime and updates from ${repository}, not ${nodBuild.releaseRepository ?? upstreamRepository}.`,
    );
  if (nodBuild.updateSourceUrl !== undefined)
    throw new Error('Fork builds must not name an update service.');
  if (nodBuild.signing !== manifest.signing?.mode)
    throw new Error('The packaged app and release-win32-x64.json disagree about signing.');
  for (const [name, key] of desktopOAuthClients)
    if (clients && nodBuild[key] !== clients[key])
      throw new Error(`The packaged app does not carry this fork's ${name}.`);
  const pinned = JSON.parse(
    await readFile(join(application, 'resources/engine/windows-runtime/manifest.json'), 'utf8'),
  );
  if (
    pinned.releaseTag !== `nod-v${version}` ||
    pinned.guest?.sha256 !== manifest.runtime.sha256 ||
    pinned.guest?.bytes !== manifest.runtime.bytes
  )
    throw new Error(`The app's runtime pin does not match ${runtimeFile} in this release.`);
}

export async function plan({ env, packageVersion, github }) {
  const repository = forkRepository(env.GITHUB_REPOSITORY);
  const source = sourceRevision(env.NOD_FORK_SOURCE);
  if (env.NOD_FORK_PUBLISH !== 'true') return { repository, source, version: packageVersion };
  releaseClients(env);
  const version = nextForkVersion({
    packageVersion,
    published: github.publishedTags(),
    tagExists: (tag) => github.tagCommit(tag) !== undefined,
  });
  return { repository, source, version };
}

export async function verify({ env, directory, application }) {
  const repository = forkRepository(env.GITHUB_REPOSITORY);
  const source = sourceRevision(env.NOD_FORK_SOURCE);
  const version = env.NOD_FORK_VERSION;
  const clients = env.NOD_FORK_PUBLISH === 'true' ? releaseClients(env) : undefined;
  const manifest = await checkBundle({ directory, version, source });
  await checkApplication({
    application,
    version,
    source,
    repository,
    clients,
    manifest,
  });
  return manifest;
}

export function releaseNotes({ repository, tag, version, source, manifest }) {
  const download = (name) => `https://github.com/${repository}/releases/download/${tag}/${name}`;
  return [
    releaseMarker,
    `Nod ${version} for Windows x64, built from [${repository}@${source.slice(0, 12)}](https://github.com/${repository}/commit/${source}). This is a fork of [${upstreamRepository}](https://github.com/${upstreamRepository}) with **Sign in with Claude** and **Sign in with Grok**: no API key needed.`,
    '',
    '### Install',
    '',
    `1. Download [${installerFile}](${download(installerFile)}) and run it. Nod needs Windows 11 with WSL 2.`,
    `2. Nod downloads its runtime, [${runtimeFile}](${download(runtimeFile)}) from this release, and checks its SHA-256 before using it. If Windows needs to restart to turn on WSL, Nod continues setup after the restart.`,
    '3. Choose **Claude** or **Grok** and approve the sign-in in your browser. You can add the other one later in **Models**.',
    '',
    '### Check the download',
    '',
    ...(manifest.signing?.mode === 'unsigned'
      ? [
          'This build is not code-signed, so Windows SmartScreen may show **Unknown publisher**. Compare its hash with `SHA256SUMS` before you run it:',
        ]
      : ['Compare the installer hash with `SHA256SUMS`:']),
    '',
    '```powershell',
    `(Get-FileHash .\\${installerFile} -Algorithm SHA256).Hash.ToLower()`,
    `gh attestation verify .\\${installerFile} --repo ${repository}`,
    '```',
    '',
    `Expected installer SHA-256: \`${manifest.installer.sha256}\``,
    '',
    `This build looks for updates only in [${repository} releases](https://github.com/${repository}/releases), never in ${upstreamRepository}. When a newer release is out, Nod tells you and opens its page; install it from there.`,
    '',
  ].join('\n');
}

export async function publish({ env, directory, github }) {
  const repository = forkRepository(env.GITHUB_REPOSITORY);
  const source = sourceRevision(env.NOD_FORK_SOURCE);
  const version = env.NOD_FORK_VERSION;
  releaseClients(env);
  const manifest = await checkBundle({ directory, version, source });
  const tag = `nod-v${version}`;
  if (github.publishedRelease(tag))
    throw new Error(
      `${tag} is already published in ${repository}. Fork releases are never replaced; run the workflow again to publish the next version.`,
    );
  if (github.tagCommit(tag))
    throw new Error(
      `Tag ${tag} already exists in ${repository}. Run the workflow again so it picks a free version.`,
    );
  for (const draft of github.drafts(tag)) {
    if (!draft.ours)
      throw new Error(
        `A draft release for ${tag} exists that this workflow didn't create. Delete it, then run the workflow again.`,
      );
    github.deleteDraft(draft.id);
  }
  const expected = {
    [installerFile]: {
      size: manifest.installer.bytes,
      digest: `sha256:${manifest.installer.sha256}`,
    },
    [runtimeFile]: { size: manifest.runtime.bytes, digest: `sha256:${manifest.runtime.sha256}` },
  };
  for (const name of releaseAssets.slice(2)) {
    const path = join(directory, name);
    expected[name] = { size: (await stat(path)).size, digest: `sha256:${await sha256(path)}` };
  }
  const id = github.createDraft({
    tag,
    source,
    title: `Nod ${version} for Windows (${repository})`,
    notes: releaseNotes({ repository, tag, version, source, manifest }),
  });
  github.upload(
    tag,
    releaseAssets.map((name) => join(directory, name)),
  );
  const draft = github.release(id);
  if (
    draft?.draft !== true ||
    draft.tag_name !== tag ||
    draft.target_commitish !== source ||
    draft.assets?.length !== releaseAssets.length
  )
    throw new Error(`The ${tag} draft does not match this build.`);
  for (const asset of draft.assets) {
    const wanted = expected[asset.name];
    if (
      !wanted ||
      asset.state !== 'uploaded' ||
      asset.size !== wanted.size ||
      asset.digest !== wanted.digest
    )
      throw new Error(`Uploaded asset integrity check failed: ${asset.name}`);
  }
  const released = github.publish(id);
  if (released?.draft !== false || released.tag_name !== tag)
    throw new Error(`GitHub did not publish ${tag}.`);
  const commit = github.tagCommit(tag);
  if (commit?.type !== 'commit' || commit.sha !== source)
    throw new Error(`${tag} does not point at ${source}.`);
  if (github.latestTag() !== tag)
    throw new Error(
      `${tag} is not the latest release of ${repository}, so Nod would not offer it.`,
    );
  return {
    tag,
    url: released.html_url,
    download: `https://github.com/${repository}/releases/latest/download/${installerFile}`,
  };
}

export function githubCli({ token = process.env.GH_TOKEN, run = execFileSync } = {}) {
  if (!token) throw new Error('GH_TOKEN is required.');
  return (args, input) => {
    try {
      return run('gh', args, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 ** 2,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        ...(input === undefined ? {} : { input }),
        env: { ...process.env, GH_TOKEN: token },
      }).trim();
    } catch (error) {
      const reason = String(error.stderr || error.message)
        .replaceAll(token, '[redacted]')
        .trim();
      if (args[0] === 'api' && reason.includes('(HTTP 404)')) return undefined;
      throw new Error(`GitHub ${args.slice(0, 2).join(' ')} failed: ${reason}`);
    }
  };
}

export function githubReleases(repository, gh) {
  const api = (route, { method, body } = {}) => {
    const result = gh(
      ['api', ...(method ? ['--method', method] : []), ...(body ? ['--input', '-'] : []), route],
      body && JSON.stringify(body),
    );
    return result ? JSON.parse(result) : undefined;
  };
  const tag = (value) => {
    if (!tagPattern.test(value)) throw new Error(`Invalid fork release tag: ${value}`);
    return value;
  };
  return {
    publishedTags: () =>
      gh([
        'api',
        '--paginate',
        `repos/${repository}/releases?per_page=100`,
        '--jq',
        '.[] | select(.draft | not) | .tag_name',
      ])
        .split('\n')
        .filter(Boolean),
    publishedRelease: (name) => api(`repos/${repository}/releases/tags/${tag(name)}`),
    tagCommit: (name) => api(`repos/${repository}/git/ref/tags/${tag(name)}`)?.object,
    drafts: (name) =>
      gh([
        'api',
        '--paginate',
        `repos/${repository}/releases?per_page=100`,
        '--jq',
        `.[] | select(.draft and .tag_name == "${tag(name)}") | "\\(.id)\\t\\(.body // "" | contains("${releaseMarker}"))"`,
      ])
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [id, ours] = line.split('\t');
          return { id: Number(id), ours: ours === 'true' };
        }),
    deleteDraft: (id) => api(`repos/${repository}/releases/${id}`, { method: 'DELETE' }),
    createDraft: ({ tag: name, source, title, notes }) =>
      api(`repos/${repository}/releases`, {
        method: 'POST',
        body: {
          tag_name: tag(name),
          target_commitish: source,
          name: title,
          body: notes,
          draft: true,
          make_latest: 'false',
        },
      }).id,
    upload: (name, files) => gh(['release', 'upload', tag(name), ...files, '--repo', repository]),
    release: (id) => api(`repos/${repository}/releases/${id}`),
    publish: (id) =>
      api(`repos/${repository}/releases/${id}`, {
        method: 'PATCH',
        body: { draft: false, make_latest: 'true' },
      }),
    latestTag: () => api(`repos/${repository}/releases/latest`)?.tag_name,
  };
}

async function report(lines, file) {
  if (file) await appendFile(file, `${lines.join('\n')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  const env = process.env;
  const directory = resolve(root, env.NOD_FORK_DIRECTORY || 'dist/windows');
  const github = () => githubReleases(forkRepository(env.GITHUB_REPOSITORY), githubCli());
  if (command === 'plan') {
    const { version: packageVersion } = JSON.parse(
      await readFile(join(root, 'desktop/package.json'), 'utf8'),
    );
    const result = await plan({
      env,
      packageVersion,
      github: env.NOD_FORK_PUBLISH === 'true' ? github() : undefined,
    });
    await report([`version=${result.version}`, `source=${result.source}`], env.GITHUB_OUTPUT);
    console.log(`Fork Windows build ${result.version} from ${result.source}.`);
  } else if (command === 'verify') {
    await verify({
      env,
      directory,
      application: resolve(root, env.NOD_FORK_APPLICATION || 'dist/windows/Nod-win32-x64'),
    });
    console.log('The installer, runtime archive, checksums and app pins match this fork build.');
  } else if (command === 'publish') {
    const result = await publish({ env, directory, github: github() });
    await report(
      [`## Published [${result.tag}](${result.url})`, '', `Installer: ${result.download}`],
      env.GITHUB_STEP_SUMMARY,
    );
    console.log(`Published ${result.url}`);
  } else throw new Error('Expected plan, verify or publish.');
}
