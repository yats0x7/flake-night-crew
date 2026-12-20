import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const lock = readFileSync(new URL('package-lock.json', import.meta.url), 'utf8');
assert(!/@omega(?:\/|%2f)/i.test(lock), 'Forbidden @omega scope in dependency lock');
assert.equal(JSON.parse(lock).packages['node_modules/@future-agi/omega-core'].version, '1.8.2');
console.log('Lock verified: Omega Core 1.8.2, no @omega packages or aliases');
