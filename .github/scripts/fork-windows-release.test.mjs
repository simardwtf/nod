import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import {
  checkBundle,
  nextForkVersion,
  plan,
  publish,
  releaseAssets,
  releaseClients,
  releaseMarker,
  releaseNotes,
  verify,
} from './fork-windows-release.mjs';

const repository = 'example/nod';
const source = 'a'.repeat(40);
const clients = {
  NOD_CLAUDE_OAUTH_CLIENT_ID: 'fork-claude-client',
  NOD_GROK_OAUTH_CLIENT_ID: 'fork-grok-client',
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function bundle(t, version = '0.10.12', options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'nod-fork-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const installer = Buffer.from('installer bytes');
  const runtime = Buffer.from('runtime archive bytes');
  await writeFile(join(directory, 'nod-Setup-x64.exe'), installer);
  await writeFile(join(directory, 'nod-Runtime-win32-x64.tar.gz'), runtime);
  const manifest = {
    version,
    source,
    platform: 'win32-x64',
    signing: { mode: 'unsigned' },
    installer: { file: 'nod-Setup-x64.exe', bytes: installer.length, sha256: hash(installer) },
    runtime: {
      file: 'nod-Runtime-win32-x64.tar.gz',
      bytes: runtime.length,
      sha256: hash(runtime),
    },
    ...options.manifest,
  };
  await writeFile(join(directory, 'release-win32-x64.json'), JSON.stringify(manifest));
  await writeFile(
    join(directory, 'SHA256SUMS'),
    `${hash(installer)}  nod-Setup-x64.exe\n${hash(runtime)}  nod-Runtime-win32-x64.tar.gz\n`,
  );
  const application = join(directory, 'Nod-win32-x64');
  await mkdir(join(application, 'resources/app'), { recursive: true });
  await mkdir(join(application, 'resources/engine/windows-runtime'), { recursive: true });
  await writeFile(
    join(application, 'resources/app/package.json'),
    JSON.stringify({
      version,
      nodBuild: {
        source,
        platform: 'win32-x64',
        signing: 'unsigned',
        releaseRepository: repository,
        claudeOAuthClientId: clients.NOD_CLAUDE_OAUTH_CLIENT_ID,
        grokOAuthClientId: clients.NOD_GROK_OAUTH_CLIENT_ID,
        ...options.nodBuild,
      },
    }),
  );
  await writeFile(
    join(application, 'resources/engine/windows-runtime/manifest.json'),
    JSON.stringify({
      releaseTag: `nod-v${version}`,
      guest: { bytes: runtime.length, sha256: hash(runtime) },
      ...options.pinned,
    }),
  );
  return { directory, application };
}

function fakeGitHub({ releases = [], tags = {}, corrupt } = {}) {
  const state = {
    releases: structuredClone(releases),
    tags: { ...tags },
    deleted: [],
    nextId: 100,
  };
  return {
    state,
    publishedTags: () =>
      state.releases.filter((entry) => !entry.draft).map((entry) => entry.tag_name),
    publishedRelease: (tag) =>
      state.releases.find((entry) => !entry.draft && entry.tag_name === tag),
    tagCommit: (tag) => (state.tags[tag] ? { type: 'commit', sha: state.tags[tag] } : undefined),
    drafts: (tag) =>
      state.releases
        .filter((entry) => entry.draft && entry.tag_name === tag)
        .map((entry) => ({ id: entry.id, ours: entry.body.includes(releaseMarker) })),
    deleteDraft(id) {
      state.deleted.push(id);
      state.releases = state.releases.filter((entry) => entry.id !== id);
    },
    createDraft({ tag, source: target, title, notes }) {
      const id = state.nextId++;
      state.releases.push({
        id,
        tag_name: tag,
        target_commitish: target,
        name: title,
        body: notes,
        draft: true,
        assets: [],
      });
      return id;
    },
    // Report sizes and digests the way GitHub does for uploaded assets; `corrupt` misreports one.
    upload(tag, files) {
      const release = state.releases.find((entry) => entry.draft && entry.tag_name === tag);
      release.assets = files.map((file) => {
        const bytes = readFileSync(file);
        return {
          name: basename(file),
          state: 'uploaded',
          size: bytes.length,
          digest: `sha256:${basename(file) === corrupt ? '0'.repeat(64) : hash(bytes)}`,
        };
      });
    },
    release: (id) => structuredClone(state.releases.find((entry) => entry.id === id)),
    publish(id) {
      const release = state.releases.find((entry) => entry.id === id);
      release.draft = false;
      state.tags[release.tag_name] = release.target_commitish;
      state.latest = release.tag_name;
      return {
        ...release,
        html_url: `https://github.com/${repository}/releases/tag/${release.tag_name}`,
      };
    },
    latestTag: () => state.latest,
  };
}

const publishEnv = (version) => ({
  ...clients,
  GITHUB_REPOSITORY: repository,
  NOD_FORK_SOURCE: source,
  NOD_FORK_VERSION: version,
  NOD_FORK_PUBLISH: 'true',
});

test('public releases need both fork client IDs and never another app’s', () => {
  assert.throws(
    () => releaseClients({ NOD_CLAUDE_OAUTH_CLIENT_ID: 'fork-claude-client' }),
    /Set the repository variable NOD_GROK_OAUTH_CLIENT_ID/,
  );
  assert.throws(
    () => releaseClients({}),
    /NOD_CLAUDE_OAUTH_CLIENT_ID and NOD_GROK_OAUTH_CLIENT_ID/,
  );
  assert.throws(
    () =>
      releaseClients({
        ...clients,
        NOD_CLAUDE_OAUTH_CLIENT_ID: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      }),
    /Claude Code's client ID/,
  );
  assert.deepEqual(releaseClients(clients), {
    claudeOAuthClientId: 'fork-claude-client',
    grokOAuthClientId: 'fork-grok-client',
  });
});

test('fork versions skip copied upstream tags and stay above published fork releases', () => {
  const taken = new Set(['nod-v0.10.11']);
  const tagExists = (tag) => taken.has(tag);
  assert.equal(nextForkVersion({ packageVersion: '0.10.11', published: [], tagExists }), '0.10.12');
  assert.equal(
    nextForkVersion({
      packageVersion: '0.10.11',
      published: ['nod-v0.10.12', 'other', 'nod-v0.10.14'],
      tagExists,
    }),
    '0.10.15',
  );
  assert.equal(
    nextForkVersion({ packageVersion: '0.11.0', published: ['nod-v0.10.14'], tagExists }),
    '0.11.0',
  );
});

test('development builds need no client IDs and keep the package version', async () => {
  const github = { publishedTags: () => assert.fail('no GitHub lookup for development builds') };
  assert.deepEqual(
    await plan({
      env: { GITHUB_REPOSITORY: repository, NOD_FORK_SOURCE: source },
      packageVersion: '0.10.11',
      github,
    }),
    { repository, source, version: '0.10.11' },
  );
  await assert.rejects(
    plan({
      env: { GITHUB_REPOSITORY: repository, NOD_FORK_SOURCE: source, NOD_FORK_PUBLISH: 'true' },
      packageVersion: '0.10.11',
      github,
    }),
    /need both sign-in client IDs/,
  );
  await assert.rejects(
    plan({
      env: { ...clients, GITHUB_REPOSITORY: 'n8n-io/nod', NOD_FORK_SOURCE: source },
      packageVersion: '0.10.11',
      github,
    }),
    /never publish to n8n-io\/nod/,
  );
});

test('verify accepts the fork build and rejects upstream pins or missing clients', async (t) => {
  const good = await bundle(t);
  await verify({ env: publishEnv('0.10.12'), ...good });
  await verify({
    env: { GITHUB_REPOSITORY: repository, NOD_FORK_SOURCE: source, NOD_FORK_VERSION: '0.10.12' },
    ...(await bundle(t, '0.10.12', {
      nodBuild: { claudeOAuthClientId: undefined, grokOAuthClientId: undefined },
    })),
  });
  await assert.rejects(
    verify({
      env: publishEnv('0.10.12'),
      ...(await bundle(t, '0.10.12', { nodBuild: { releaseRepository: undefined } })),
    }),
    /from example\/nod, not n8n-io\/nod/,
  );
  await assert.rejects(
    verify({
      env: publishEnv('0.10.12'),
      ...(await bundle(t, '0.10.12', { nodBuild: { grokOAuthClientId: undefined } })),
    }),
    /NOD_GROK_OAUTH_CLIENT_ID/,
  );
  await assert.rejects(
    verify({
      env: publishEnv('0.10.12'),
      ...(await bundle(t, '0.10.12', { pinned: { releaseTag: 'nod-v0.10.11' } })),
    }),
    /runtime pin/,
  );
  await assert.rejects(
    verify({
      env: publishEnv('0.10.12'),
      ...(await bundle(t, '0.10.12', {
        nodBuild: { updateSourceUrl: 'https://updates.example.invalid' },
      })),
    }),
    /update service/,
  );
});

test('bundle checks catch a swapped runtime archive and stale checksums', async (t) => {
  const { directory } = await bundle(t);
  await writeFile(join(directory, 'nod-Runtime-win32-x64.tar.gz'), 'runtime archive bytez');
  await assert.rejects(
    checkBundle({ directory, version: '0.10.12', source }),
    /nod-Runtime-win32-x64.tar.gz does not match/,
  );
  const fresh = await bundle(t);
  await writeFile(join(fresh.directory, 'SHA256SUMS'), 'stale\n');
  await assert.rejects(
    checkBundle({ directory: fresh.directory, version: '0.10.12', source }),
    /SHA256SUMS does not match/,
  );
});

test('publish uploads all four assets, checks digests, then makes the fork release latest', async (t) => {
  const { directory } = await bundle(t);
  const stale = {
    id: 7,
    tag_name: 'nod-v0.10.12',
    draft: true,
    body: `${releaseMarker}\nold`,
    assets: [],
  };
  const github = fakeGitHub({ releases: [stale], tags: { 'nod-v0.10.11': 'b'.repeat(40) } });
  const result = await publish({ env: publishEnv('0.10.12'), directory, github });
  assert.deepEqual(result, {
    tag: 'nod-v0.10.12',
    url: `https://github.com/${repository}/releases/tag/nod-v0.10.12`,
    download: `https://github.com/${repository}/releases/latest/download/nod-Setup-x64.exe`,
  });
  assert.deepEqual(github.state.deleted, [7]);
  const [release] = github.state.releases;
  assert.equal(release.draft, false);
  assert.equal(release.target_commitish, source);
  assert.deepEqual(
    release.assets.map((asset) => asset.name),
    releaseAssets,
  );
  assert.equal(github.state.tags['nod-v0.10.12'], source);
  assert.match(release.body, /releases\/download\/nod-v0\.10\.12\/nod-Runtime-win32-x64\.tar\.gz/);
  assert.match(release.body, /never in n8n-io\/nod/);
});

test('publish never replaces releases, reuses taken tags or publishes a bad upload', async (t) => {
  const { directory } = await bundle(t);
  const env = publishEnv('0.10.12');
  await assert.rejects(
    publish({
      env,
      directory,
      github: fakeGitHub({
        releases: [{ id: 1, tag_name: 'nod-v0.10.12', draft: false, body: '' }],
      }),
    }),
    /already published/,
  );
  await assert.rejects(
    publish({ env, directory, github: fakeGitHub({ tags: { 'nod-v0.10.12': 'b'.repeat(40) } }) }),
    /Tag nod-v0.10.12 already exists/,
  );
  const foreign = fakeGitHub({
    releases: [{ id: 3, tag_name: 'nod-v0.10.12', draft: true, body: 'someone else' }],
  });
  await assert.rejects(publish({ env, directory, github: foreign }), /didn't create/);
  assert.deepEqual(foreign.state.deleted, []);
  const corrupt = fakeGitHub({ corrupt: 'nod-Runtime-win32-x64.tar.gz' });
  await assert.rejects(
    publish({ env, directory, github: corrupt }),
    /integrity check failed: nod-Runtime-win32-x64.tar.gz/,
  );
  assert.equal(corrupt.state.releases[0].draft, true);
  assert.equal(corrupt.state.latest, undefined);
  await assert.rejects(
    publish({ env: { ...env, NOD_GROK_OAUTH_CLIENT_ID: '' }, directory, github: fakeGitHub() }),
    /NOD_GROK_OAUTH_CLIENT_ID/,
  );
});

test('release notes warn about unsigned builds and pin the installer hash', () => {
  const manifest = {
    signing: { mode: 'unsigned' },
    installer: { sha256: 'c'.repeat(64) },
  };
  const notes = releaseNotes({
    repository,
    tag: 'nod-v0.10.12',
    version: '0.10.12',
    source,
    manifest,
  });
  assert.ok(notes.startsWith(releaseMarker));
  assert.match(notes, /not code-signed/);
  assert.match(notes, new RegExp(`Expected installer SHA-256: \`${'c'.repeat(64)}\``));
});
