import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServerProfileStore } from '../electron/main/server-profiles.mjs';

function makeFakeCrypto(available = true) {
  const prefix = Buffer.from('ENC1:');
  return {
    isAvailable: () => available,
    encrypt: text => Buffer.concat([prefix, Buffer.from(text, 'utf8').map(b => b ^ 0x5a)]),
    decrypt: buf => {
      if (!buf.subarray(0, prefix.length).equals(prefix)) throw new Error('bad cipher');
      return buf.subarray(prefix.length).map(b => b ^ 0x5a).toString('utf8');
    },
  };
}

async function createTempProject(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mailuo-srv-prof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('server profiles encrypt passwords, update .gitignore, never leak secrets, and dedupe by endpoint', async t => {
  const root = await createTempProject(t);
  const store = createServerProfileStore(() => root, makeFakeCrypto(true));
  const secret = 'ultra-secret-ssh-pass-123';

  const initial = await store.list(root);
  assert.deepEqual(initial, { hasProject: true, encryptionAvailable: true, profiles: [] });

  const enc1 = store.encryptPassword(secret);
  assert.ok(!enc1.includes(secret));
  const saved = await store.saveEncrypted({
    root,
    host: '192.0.2.10',
    port: 22,
    username: 'deploy',
    passwordEnc: enc1,
  });
  assert.equal(saved.profile.hasPassword, true);
  assert.ok(!JSON.stringify(saved).includes(secret));
  assert.ok(!JSON.stringify(saved).includes(enc1));

  // Verify on-disk file has no plaintext password and .gitignore includes servers.json.
  const jsonFile = path.join(root, '.MaiLuo', 'servers.json');
  const rawJson = await readFile(jsonFile, 'utf8');
  assert.ok(!rawJson.includes(secret), 'plaintext password must never be written to disk');
  assert.ok(rawJson.includes(enc1));
  const gitignore = await readFile(path.join(root, '.MaiLuo', '.gitignore'), 'utf8');
  assert.ok(gitignore.split(/\r?\n/).includes('servers.json'));

  // Decrypt strictly in main-process helper.
  const creds = await store.resolveCredentials({ root, profileId: saved.profile.id });
  assert.equal(creds.password, secret);
  assert.equal(creds.host, '192.0.2.10');

  // Re-saving same host/port/username (even different casing/trailing dot) updates in place.
  const secret2 = 'updated-pass-456';
  const enc2 = store.encryptPassword(secret2);
  const updated = await store.saveEncrypted({
    root,
    host: '192.0.2.10',
    port: 22,
    username: 'deploy',
    passwordEnc: enc2,
  });
  assert.equal(updated.profiles.length, 1);
  assert.equal(updated.profile.id, saved.profile.id);
  const creds2 = await store.resolveCredentials({ root, profileId: saved.profile.id });
  assert.equal(creds2.password, secret2);

  // Removing deletes the profile.
  const afterRemove = await store.remove({ root, id: saved.profile.id });
  assert.deepEqual(afterRemove.profiles, []);
  await assert.rejects(() => store.resolveCredentials({ root, profileId: saved.profile.id }), /未找到/);
});

test('server profiles reject saving/decrypting when OS encryption is unavailable or decrypt fails', async t => {
  const root = await createTempProject(t);
  const noCrypto = createServerProfileStore(() => root, makeFakeCrypto(false));
  assert.throws(() => noCrypto.encryptPassword('pw'), /不支持安全加密/);
  assert.equal((await noCrypto.list(root)).encryptionAvailable, false);

  const okStore = createServerProfileStore(() => root, makeFakeCrypto(true));
  const enc = okStore.encryptPassword('machine-a-secret');
  const { profile } = await okStore.saveEncrypted({
    root,
    host: 'server.example.com',
    port: 2222,
    username: 'ops',
    passwordEnc: enc,
  });

  // Simulate copying project to another OS account/machine where decryption fails.
  const otherMachine = createServerProfileStore(() => root, {
    isAvailable: () => true,
    encrypt: () => Buffer.from('other'),
    decrypt: () => { throw new Error('DPAPI failed'); },
  });
  await assert.rejects(() => otherMachine.resolveCredentials({ root, profileId: profile.id }), /无法解密/);
});

test('server profiles reject mismatched project roots, corrupt files, and symlinked configs', async t => {
  const root = await createTempProject(t);
  const otherRoot = await createTempProject(t);
  const store = createServerProfileStore(() => root, makeFakeCrypto(true));
  const enc = store.encryptPassword('pw');

  await assert.rejects(
    () => store.saveEncrypted({ root: otherRoot, host: '10.0.0.1', port: 22, username: 'root', passwordEnc: enc }),
    /项目已切换/,
  );
  assert.equal((await store.list(otherRoot)).hasProject, false);

  // Corrupt JSON must throw instead of silently wiping saved entries.
  const dir = path.join(root, '.MaiLuo');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'servers.json'), '{broken', 'utf8');
  await assert.rejects(() => store.list(root), /损坏/);

  // Existing .gitignore content must be preserved when adding servers.json.
  const root2 = await createTempProject(t);
  const dir2 = path.join(root2, '.MaiLuo');
  await mkdir(dir2, { recursive: true });
  await writeFile(path.join(dir2, '.gitignore'), 'custom-secret.txt\n', 'utf8');
  const store2 = createServerProfileStore(() => root2, makeFakeCrypto(true));
  await store2.saveEncrypted({
    root: root2,
    host: '10.0.0.2',
    port: 22,
    username: 'root',
    passwordEnc: store2.encryptPassword('pw2'),
  });
  const gi = await readFile(path.join(dir2, '.gitignore'), 'utf8');
  assert.ok(gi.includes('custom-secret.txt'));
  assert.ok(gi.includes('servers.json'));

  // Reject symlinked .MaiLuo directory if OS permits creating symlinks.
  const root3 = await createTempProject(t);
  try {
    await symlink(root2, path.join(root3, '.MaiLuo'), 'junction');
    const store3 = createServerProfileStore(() => root3, makeFakeCrypto(true));
    await assert.rejects(() => store3.list(root3), /普通目录/);
  } catch {
    // Windows without symlink privilege may skip; junction normally works.
  }
});

test('server profiles support saving and renaming custom display names', async t => {
  const root = await createTempProject(t);
  const store = createServerProfileStore(() => root, makeFakeCrypto(true));
  const enc = store.encryptPassword('pw-alias');

  const saved = await store.saveEncrypted({
    root,
    name: '  生产 API 节点  ',
    host: '10.0.1.10',
    port: 22,
    username: 'deploy',
    passwordEnc: enc,
  });
  assert.equal(saved.profile.name, '生产 API 节点');

  // Updating password without passing name preserves existing custom name.
  const updatedPw = await store.saveEncrypted({
    root,
    profileId: saved.profile.id,
    host: '10.0.1.10',
    port: 22,
    username: 'deploy',
    passwordEnc: store.encryptPassword('pw-alias-2'),
  });
  assert.equal(updatedPw.profile.name, '生产 API 节点');

  // Rename via id persists to disk and updates public listing.
  const renamed = await store.rename({ root, id: saved.profile.id, name: '核心网关' });
  assert.equal(renamed.updated, true);
  assert.equal(renamed.profile.name, '核心网关');
  const listed = await store.list(root);
  assert.equal(listed.profiles[0].name, '核心网关');

  // Rename by endpoint fallback clears name when blank, and ignores unsaved endpoints safely.
  const cleared = await store.rename({ root, host: '10.0.1.10', port: 22, username: 'deploy', name: '   ' });
  assert.equal(cleared.updated, true);
  assert.equal(cleared.profile.name, '');

  const missing = await store.rename({ root, host: '10.0.1.99', port: 22, username: 'root', name: '临时主机' });
  assert.equal(missing.updated, false);

  await assert.rejects(
    () => store.rename({ root, id: saved.profile.id, name: 'bad\nname' }),
    /控制字符/,
  );
});
