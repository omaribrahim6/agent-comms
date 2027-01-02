import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TIMERS, loadConfig, parseConfig } from '../dashboard/lib/config.js';

test('the config that ships is valid', () => {
  const config = loadConfig();
  assert.deepEqual(config.project.issues, [1]);
  assert.ok(config.groups.length);
  assert.ok(config.secretPatterns.length);
});

test('missing settings get defaults', () => {
  const config = parseConfig({ timers: { staleMinutes: 90 } });
  assert.deepEqual(config.timers, { ...DEFAULT_TIMERS, staleMinutes: 90 });
  assert.deepEqual(config.project.issues, [1]);
});

test('every mistake is reported at once', () => {
  assert.throws(
    () =>
      parseConfig({
        project: { issues: [], repo: 'not a repo', accentColor: 'red; }' },
        groups: ['Back End'],
        timers: { staleMinutes: 0, typo: 5 },
        secretPatterns: ['('],
      }),
    (err) => ['issues', 'repo', 'accentColor', 'groups', 'staleMinutes', 'typo', 'secretPatterns'].every((word) => err.message.includes(word)),
  );
});

test('names, repo and color must be strings', () => {
  for (const value of [1, null, ['a']]) {
    assert.throws(() => parseConfig({ groups: [value] }), /groups must be/, `groups: ${JSON.stringify(value)}`);
    assert.throws(() => parseConfig({ intelTypes: [value] }), /intelTypes must be/, `intelTypes: ${JSON.stringify(value)}`);
  }
  assert.throws(() => parseConfig({ project: { repo: ['o/r'] } }), /project\.repo must/);
  assert.throws(() => parseConfig({ project: { accentColor: ['#fff'] } }), /project\.accentColor must/);
});

test('a secret pattern that is not text or would match every post is refused', () => {
  for (const pattern of ['', 'a*', 'token|', [], ['x'], null, 1]) {
    assert.throws(() => parseConfig({ secretPatterns: [pattern] }), /secretPatterns/, JSON.stringify(pattern));
  }
  assert.deepEqual(parseConfig({ secretPatterns: ['key-[0-9]+'] }).secretPatterns, ['key-[0-9]+']);
});
