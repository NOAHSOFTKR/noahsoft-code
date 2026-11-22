import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { worktreeSnapshot, worktreeDiff, captureTurnFiles, compareTurnFiles } from '../dist/worktree-diff.js';
import { tempWorkspace } from './helpers.mjs';

test('worktree compares previously dirty, staged, and untracked paths within cwd', async () => {
  const ws = tempWorkspace();
  const git = (...args) => execFileSync('git', args, { cwd: ws.work, stdio: 'pipe' });
  const write = (name, value) => fs.writeFileSync(path.join(ws.work, name), value);
  try {
    fs.mkdirSync(path.join(ws.work, 'nested'));
    git('init', '-q');
    write('nested/staged.txt', 'original\n');
    write('nested/dirty.txt', 'original\n');
    write('outside.txt', 'original\n');
    git('add', '.');
    git('-c', 'user.name=CVP fixture', '-c', 'user.email=cvp@example.invalid', 'commit', '-qm', 'initial');

    write('nested/staged.txt', 'first staged\n');
    git('add', 'nested/staged.txt');
    write('nested/staged.txt', 'worktree version\n');
    write('nested/dirty.txt', 'already dirty\n');
    write('nested/new.txt', 'untracked text\n');
    const cwd = path.join(ws.work, 'nested');
    const before = await worktreeSnapshot(cwd);
    assert.ok(before);
    assert.deepEqual([...before.keys()].sort(), ['dirty.txt', 'new.txt', 'staged.txt']);

    write('nested/staged.txt', 'different staged\n');
    git('add', 'nested/staged.txt');
    write('nested/staged.txt', 'worktree version\n');
    write('nested/dirty.txt', 'edited again\n');
    write('nested/new.txt', 'updated untracked\n');
    write('outside.txt', 'changed outside scope\n');
    const after = await worktreeSnapshot(cwd);
    assert.ok(after);
    assert.deepEqual([...after.keys()].sort(), ['dirty.txt', 'new.txt', 'staged.txt']);
    for (const name of before.keys()) assert.notEqual(before.get(name), after.get(name), name);

    const patch = await worktreeDiff(cwd);
    assert.match(patch, /\+different staged/);
    assert.match(patch, /\+worktree version/);
    assert.match(patch, /\+edited again/);
    assert.match(patch, /미추적 파일 \(내용 제외\)\nnew\.txt/);
    assert.doesNotMatch(patch, /updated untracked|changed outside scope/);
  } finally {
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

test('worktree diff does not require repo-provided clean filters', async () => {
  const ws = tempWorkspace();
  const git = (...args) => execFileSync('git', args, { cwd: ws.work, stdio: 'pipe' });
  const write = (name, value) => fs.writeFileSync(path.join(ws.work, name), value);
  try {
    assert.equal(await worktreeSnapshot(ws.work), undefined);
    git('init', '-q');
    write('file.txt', 'original\n');
    git('add', 'file.txt');
    git('-c', 'user.name=CVP fixture', '-c', 'user.email=cvp@example.invalid', 'commit', '-qm', 'initial');
    write('.gitattributes', 'file.txt filter=fixture\n');
    git('config', 'filter.fixture.clean', 'false');
    git('config', 'filter.fixture.required', 'true');
    write('file.txt', 'changed content\n');
    const snapshot = await worktreeSnapshot(ws.work);
    assert.ok(snapshot?.has('file.txt'));
    assert.match(await worktreeDiff(ws.work), /\+changed content/);
  } finally {
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

test('worktree snapshot and staged diff support a repository before its first commit', async () => {
  const ws = tempWorkspace();
  const git = (...args) => execFileSync('git', args, { cwd: ws.work, stdio: 'pipe' });
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(ws.work, 'first.txt'), 'first addition\n');
    git('add', 'first.txt');
    const snapshot = await worktreeSnapshot(ws.work);
    assert.ok(snapshot?.has('first.txt'));
    const patch = await worktreeDiff(ws.work);
    assert.match(patch, /^스테이징된 변경/);
    assert.match(patch, /\+first addition/);
  } finally {
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

test('turn patch isolates incremental dirty changes and captures files committed during the turn', async () => {
  const ws = tempWorkspace();
  const git = (...args) => execFileSync('git', args, { cwd: ws.work, stdio: 'pipe' });
  const put = (name, content) => fs.writeFileSync(path.join(ws.work, name), content);
  const commit = (message) => git('-c', 'user.name=CVP fixture', '-c', 'user.email=cvp@example.invalid', 'commit', '-qm', message);
  try {
    git('init', '-q');
    put('dirty.txt', 'head version\n');
    put('stable.txt', 'initial stable\n');
    put('deleted.txt', 'remove this\n');
    git('add', '.');
    commit('start');
    put('dirty.txt', 'before turn\n');
    put('stable.txt', 'existing user edit\n');
    const before = await captureTurnFiles(ws.work);
    assert.ok(before);

    put('dirty.txt', 'after turn\n');
    put('new.txt', 'new file\n');
    put('binary.dat', Buffer.from([0, 1, 2]));
    fs.unlinkSync(path.join(ws.work, 'deleted.txt'));
    git('add', '.');
    commit('finish within turn');
    const after = await captureTurnFiles(ws.work);
    assert.ok(after);
    const result = await compareTurnFiles(before, after);
    assert.deepEqual(result.paths, ['binary.dat', 'deleted.txt', 'dirty.txt', 'new.txt']);
    assert.match(result.patch, /-before turn\r?\n\+after turn/);
    assert.match(result.patch, /\+new file/);
    assert.match(result.patch, /-remove this/);
    assert.doesNotMatch(result.patch, /head version|existing user edit|cvp-turn-patch/);
    assert.match(result.patch, /binary.dat.+생략/);
    assert.equal(result.limited, true);
  } finally {
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});
