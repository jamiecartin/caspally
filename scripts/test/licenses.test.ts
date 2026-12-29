import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCopyleft, licenseOf, spdxAllowed } from '../lib/licenses.ts';

test('approved permissive licenses pass', () => {
  for (const id of ['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Apache-2.0', 'PostgreSQL']) assert.equal(spdxAllowed(id), true, id);
});

test('copyleft and unknown licenses fail', () => {
  for (const id of ['GPL-3.0-only', 'AGPL-3.0', 'LGPL-2.1', 'MPL-2.0', 'SSPL-1.0', 'UNLICENSED', 'BUSL-1.1']) assert.equal(spdxAllowed(id), false, id);
});

test('OR passes when any choice is approved; AND needs every part', () => {
  assert.equal(spdxAllowed('(MIT OR GPL-3.0)'), true);
  assert.equal(spdxAllowed('GPL-2.0 OR Apache-2.0'), true);
  assert.equal(spdxAllowed('MIT AND ISC'), true);
  assert.equal(spdxAllowed('MIT AND LGPL-3.0'), false);
  assert.equal(spdxAllowed('(MIT AND (ISC OR GPL-3.0))'), true);
  assert.equal(spdxAllowed('Apache-2.0 WITH LLVM-exception'), true);
});

test('malformed expressions are reported, not silently passed', () => {
  assert.throws(() => spdxAllowed('(MIT OR'), /incomplete|unbalanced/);
  assert.throws(() => spdxAllowed('MIT ISC'), /unexpected/);
});

test('reads the old object and array license forms', () => {
  assert.equal(licenseOf({ license: 'MIT' }), 'MIT');
  assert.equal(licenseOf({ license: { type: 'ISC' } }), 'ISC');
  assert.equal(licenseOf({ licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] }), '(MIT OR Apache-2.0)');
  assert.equal(licenseOf({}), undefined);
});

test('recognises copyleft families', () => {
  assert.equal(isCopyleft('AGPL-3.0-or-later'), true);
  assert.equal(isCopyleft('MPL-2.0'), true);
  assert.equal(isCopyleft('Apache-2.0'), false);
});
