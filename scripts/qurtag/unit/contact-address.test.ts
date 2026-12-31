import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONTACT } from '../../../src/lib/contact';

const root = new URL('../../../', import.meta.url).pathname;
function files(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(root, path)).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

test('every page gives QuR Tag\'s own support address, never the company inbox', () => {
  assert.equal(CONTACT, 'support@qurtag.com');
  const wrong = [...files('src'), ...files('server/routes')].filter((path) =>
    readFileSync(join(root, path), 'utf8').split('\n').some((line) => /info@impactconsulting\.ai/.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line)));
  assert.deepEqual(wrong, []);
});
