'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('../gui')._test;
let url;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());
function post(route, body) {
  return fetch(url + '/api/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
test('one setup, two roles, no separate role screen', async () => {
  const html = await (await fetch(url)).text();
  assert.deepEqual(
    [...html.matchAll(/data-mode="(\w+)"/g)].map((m) => m[1]),
    ['host', 'client'],
  );
  assert.doesNotMatch(html, /advPanel|roleScreen|advanced setup|mesh/i);
  assert.match(html, /id="language"/);
});
test('the logo route serves the original artwork without substituting a color variant', async () => {
  const fs = require('node:fs');
  const original = fs.readFileSync(require.resolve('../logo.png'));
  const response = await fetch(url + '/logo.png');
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.length, original.length);
  assert.deepEqual(bytes, original);
});
test('desktop detection maps unique game executables to catalog presets only', () => {
  const names = require('../desktop/process-names');
  const catalog = require('../ui/games.json')
    .map((game) => game.id)
    .filter((id) => id !== 'custom');
  assert.deepEqual(Object.keys(names).sort(), catalog.sort());
  const aliases = Object.values(names)
    .flat()
    .map((name) => name.toLowerCase());
  assert.equal(new Set(aliases).size, aliases.length);
  for (const generic of ['chrome', 'steam', 'java', 'javaw', 'hl2'])
    assert.ok(!aliases.includes(generic));
  assert.ok(names.terraria.includes('terraria'));
  assert.ok(names.factorio.includes('factorio'));
});
test('game catalog and custom invite round trip', async () => {
  const games = await (await fetch(url + '/games.json')).json();
  assert.equal(games.find((g) => g.id === 'terraria').ports, 'tcp:7777');
  const fields = {
    bridgeId: 'abc',
    secret: 'xyz',
    game: 'custom',
    ports: 'tcp:7778,udp:7779',
    name: 'PC',
  };
  const { invite } = await (await post('invite', fields)).json();
  assert.deepEqual(await (await post('invite/parse', { text: invite })).json(), {
    kind: 'invite',
    ...fields,
  });
});
test('invalid inputs cannot start a bridge', async () => {
  const valid = { mode: 'client', bridgeId: 'example', ports: 'tcp:7777' };
  for (const cfg of [
    { bridgeId: '' },
    { mode: 'host', bridgeId: '--config' },
    { ports: 'tcp:65536' },
    { bind: 'bad' },
  ]) {
    assert.equal((await post('start', { ...valid, ...cfg })).status, 400);
  }
});
test('only the initiating tab can recover active credentials', async (t) => {
  const { setCfg, reset } = require('../gui')._test;
  const owner = require('node:crypto').randomUUID();
  const sessionId = require('node:crypto').randomUUID();
  const credentials = { bridgeId: 'a', secret: 'b' };
  setCfg({ mode: 'host', owner, sessionId, ...credentials });
  t.after(reset);
  assert.equal((await post('resume', { sessionId })).status, 403);
  assert.equal((await post('resume', { owner, sessionId: 'other' })).status, 403);
  assert.deepEqual(await (await post('resume', { owner, sessionId })).json(), credentials);
  reset();
  assert.equal((await post('resume', { owner, sessionId })).status, 403);
});
test('a reconnected panel sees only current friends and their last ping', async (t) => {
  const { ingest, reset, setCfg, state } = require('../gui')._test;
  setCfg({ mode: 'host' });
  t.after(reset);
  ingest(Buffer.from('CLIENT ping abc 29 First\nCLIENT ping def 15 Second\nCLIENT down abc\n'));
  assert.equal(state(), 'running');
  const response = await fetch(url + '/api/events', { signal: AbortSignal.timeout(5000) });
  const reader = response.body.getReader();
  let initial = '';
  while (!initial.includes('"name":"Second"')) {
    const { value, done } = await reader.read();
    if (done) break;
    initial += Buffer.from(value).toString();
  }
  await reader.cancel();
  assert.match(initial, /"ev":"reset"/);
  assert.match(initial, /"name":"Second"/);
  assert.doesNotMatch(initial, /First/);
  ingest(Buffer.from('CLIENT down def\n'));
  assert.equal(state(), 'waiting');
});
