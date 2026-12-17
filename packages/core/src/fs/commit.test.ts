import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitNoOverwrite } from './commit.js';

describe('commitNoOverwrite', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wirehop-commit-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const stage = async (content: string): Promise<string> => {
    const path = join(dir, `.wirehop-${Math.random().toString(16).slice(2)}.part`);
    await writeFile(path, content);
    return path;
  };

  it('moves the temporary file to the requested name', async () => {
    const final = await commitNoOverwrite(await stage('hello'), dir, 'greeting.txt');
    expect(final).toBe(join(dir, 'greeting.txt'));
    expect(await readFile(final, 'utf8')).toBe('hello');
    expect(await readdir(dir)).toEqual(['greeting.txt']);
  });

  it('never overwrites an existing file and picks the next free name', async () => {
    await writeFile(join(dir, 'photo.jpg'), 'original');
    const first = await commitNoOverwrite(await stage('second'), dir, 'photo.jpg');
    const second = await commitNoOverwrite(await stage('third'), dir, 'photo.jpg');
    expect(first).toBe(join(dir, 'photo (1).jpg'));
    expect(second).toBe(join(dir, 'photo (2).jpg'));
    expect(await readFile(join(dir, 'photo.jpg'), 'utf8')).toBe('original');
    expect(await readFile(first, 'utf8')).toBe('second');
    expect(await readFile(second, 'utf8')).toBe('third');
    expect((await readdir(dir)).sort()).toEqual(['photo (1).jpg', 'photo (2).jpg', 'photo.jpg']);
  });

  it('gives concurrent commits of the same name distinct files', async () => {
    const staged = await Promise.all(['a', 'b', 'c', 'd'].map(stage));
    const finals = await Promise.all(staged.map((tmp) => commitNoOverwrite(tmp, dir, 'same.bin')));
    expect(new Set(finals).size).toBe(4);
    const contents = await Promise.all(finals.map((path) => readFile(path, 'utf8')));
    expect(contents.sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(await readdir(dir)).toHaveLength(4);
  });

  it('refuses a name that would leave the destination directory', async () => {
    const tmp = await stage('escape');
    await expect(commitNoOverwrite(tmp, dir, '../outside.txt')).rejects.toThrow(/outside/);
    await expect(commitNoOverwrite(tmp, dir, 'sub/inside.txt')).rejects.toThrow(/outside/);
    expect(await readFile(tmp, 'utf8')).toBe('escape');
  });
});
