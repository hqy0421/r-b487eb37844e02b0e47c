import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from '../server/http.js';
import { edit } from '../editor/edit.js';
import { compile } from '../topology/compile.js';
import { report } from '../review/report.js';
import { makeTable, compareTables } from '../exchange/table.js';
import { variantImpact } from '../model/symbols.js';

const seed = JSON.parse(readFileSync(new URL('../fixtures/paper-signals.json', import.meta.url), 'utf8'));
const membersOf = (draft, endpoint, scenarioId) => report(draft, scenarioId).signals
  .find(signal => signal.members.some(end => end.key === endpoint)).members.map(end => end.key);

test('wires, same-name ports and equal-width aliases combine transitively', () => {
  assert.deepEqual(membersOf(seed, 'send/S1/out'), [
    'receive/B1/1', 'receive/O1/in', 'receive/O2/in', 'receive/P1/tap',
    'send/B1/1', 'send/J1/tap', 'send/J2/tap', 'send/M1/b', 'send/P1/tap',
    'send/S1/out', 'send/S1/ref', 'send/T1/tap',
  ]);
  assert.deepEqual(membersOf(seed, 'send/B1/0'), ['receive/B1/0', 'send/B1/0']);
  assert.deepEqual(membersOf(seed, 'send/B3/1'), ['send/B3/1']);
});

test('each scenario keeps shared wires and enables only its own local wires', () => {
  const s1 = membersOf(seed, 'send/S1/ref', 's1');
  assert.deepEqual(s1, ['send/J2/tap', 'send/M1/b', 'send/S1/ref']);
  assert.deepEqual(membersOf(seed, 'send/M1/b', 's1'), ['send/J2/tap', 'send/M1/b', 'send/S1/ref']);
  const s2 = membersOf(seed, 'send/S1/ref', 's2');
  assert.deepEqual(s2, [
    'receive/B1/1', 'receive/O1/in', 'receive/O2/in', 'receive/P1/tap',
    'send/B1/1', 'send/J1/tap', 'send/P1/tap', 'send/S1/out', 'send/S1/ref', 'send/T1/tap',
  ]);
  assert.deepEqual(membersOf(seed, 'send/M1/b', 's2'), ['send/J2/tap', 'send/M1/b']);
  assert.deepEqual(membersOf(seed, 'send/B1/0', 's1'), ['receive/B1/0', 'send/B1/0']);
  assert.ok(compile(seed, 's2').groups.some(group =>
    group.some(end => end.key === 'send/S1/out') && group.some(end => end.page === 'receive')));
  assert.throws(() => compile(seed, 'missing'), /校对情景不存在/);
});

test('scenario proofreading cannot borrow the other scenario local wire', () => {
  const s1Issues = report(seed, 's1').issues;
  const s2Issues = report(seed, 's2').issues;
  for (const issues of [s1Issues, s2Issues]) {
    assert.ok(issues.some(issue => issue.code === 'DANGLING_PIN' && issue.subject === 'receive/M2/a'));
    assert.ok(!issues.some(issue => issue.code === 'DANGLING_PIN' && issue.subject === 'send/S1/ref'));
  }
  assert.equal(report(seed, 's1').scenario, '双路讲台接法');
  assert.equal(report(seed, 's2').scenarioId, 's2');
});

test('the drawn crossing preserves separate identity until an explicit endpoint is connected', () => {
  assert.deepEqual(membersOf(seed, 'send/M1/b', 's1'), ['send/J2/tap', 'send/M1/b', 'send/S1/ref']);
  assert.deepEqual(membersOf(seed, 'send/M1/b', 's2'), ['send/J2/tap', 'send/M1/b']);
  const next = edit(seed, { type: 'connect', page: 'send', wire: {
    id: 'link', a: { node: 'J1', pin: 'tap' }, b: { node: 'J2', pin: 'tap' },
  } });
  assert.ok(membersOf(next, 'send/M1/b', 's1').includes('receive/O1/in'));
  const scenarioLink = edit(seed, { type: 'connect', page: 'send', wire: {
    id: 's2-link', scenario: 's2',
    a: { node: 'J1', pin: 'tap' }, b: { node: 'J2', pin: 'tap' },
  } });
  assert.ok(!membersOf(scenarioLink, 'send/M1/b', 's1').includes('receive/O1/in'));
  assert.ok(membersOf(scenarioLink, 'send/M1/b', 's2').includes('receive/O1/in'));
});

test('review exposes independent conflict, dangling, unmatched port and width evidence', () => {
  const issues = report(seed).issues;
  assert.ok(issues.some(issue => issue.code === 'LABEL_CONFLICT' && issue.members.includes('send/T1/tap')));
  assert.ok(issues.some(issue => issue.code === 'DANGLING_PIN' && issue.subject === 'receive/M2/a'));
  assert.ok(issues.some(issue => issue.code === 'UNPAIRED_PORT' && issue.subject === 'send/P2/tap'));
  assert.ok(issues.some(issue => issue.code === 'BUS_WIDTH' && issue.subject === 'A2'));
});

test('variant comparison retains wired stable pins and requires explicit detach for removed pins', () => {
  const draft = edit(seed, { type: 'connect', page: 'send', wire: {
    id: 'ref-link', a: { node: 'S1', pin: 'ref' }, b: { node: 'J2', pin: 'tap' },
  } });
  const page = draft.pages[0];
  assert.deepEqual(variantImpact(page, page.nodes[0], 'plain').detached.sort(),
    ['c1', 'c2', 'ref-link']);
  assert.deepEqual(variantImpact(page, page.nodes[0], 'plain', 's1').detached.sort(), ['c1', 'ref-link']);
  assert.deepEqual(variantImpact(page, page.nodes[0], 'plain', 's2').detached.sort(), ['c2', 'ref-link']);
  const action = { type: 'switch-variant', page: 'send', id: 'S1', variant: 'plain', scenarioId: 's1' };
  assert.throws(() => edit(draft, action), /ref-link|c1/);
  const switched = edit(draft, { ...action, detach: true });
  assert.deepEqual(membersOf(switched, 'send/S1/out', 's1'), membersOf(seed, 'send/S1/out', 's1'));
  assert.ok(draft.pages[0].wires.some(wire => wire.id === 'ref-link'));
  for (const id of ['ref-link', 'c1', 'c2']) {
    assert.ok(!switched.pages[0].wires.some(wire => wire.id === id), id + ' 应被拆除');
  }
  const s2Only = edit(draft, {
    type: 'switch-variant', page: 'send', id: 'S1', variant: 'plain', scenarioId: 's2', detach: true,
  });
  assert.deepEqual(s2Only.pages[0].wires.map(wire => wire.id).filter(id => id === 'c1' || id === 'c2'), []);
  assert.throws(() => edit(draft, {
    type: 'switch-variant', page: 'send', id: 'S1', variant: 'plain', scenarioId: 's2',
  }), /c2|ref-link/);
});

test('deleting a bus clears only its own wires and aliases', () => {
  const draft = edit(seed, { type: 'remove-node', page: 'send', id: 'B1' });
  assert.deepEqual(draft.aliases.map(alias => alias.id), ['A2']);
  assert.deepEqual(draft.pages[0].wires.map(wire => wire.id), ['w1', 'w2', 'w3', 'w5', 'c1', 'c2']);
  assert.ok(draft.pages[1].nodes.some(node => node.id === 'B1'));
});

test('wire scope can be reassigned without deleting and rejects unknown scenarios', () => {
  const moved = edit(seed, { type: 'set-wire-scenario', page: 'send', id: 'w5', scenario: 's2' });
  const wire = moved.pages[0].wires.find(item => item.id === 'w5');
  assert.equal(wire.scenario, 's2');
  const shared = edit(moved, { type: 'set-wire-scenario', page: 'send', id: 'w5', scenario: null });
  assert.equal(shared.pages[0].wires.find(item => item.id === 'w5').scenario, undefined);
  assert.throws(() => edit(seed, {
    type: 'set-wire-scenario', page: 'send', id: 'w5', scenario: 'nope',
  }), /情景不存在/);
  const renamed = edit(seed, { type: 'rename-scenario', id: 's1', title: '新版双路' });
  assert.deepEqual(renamed.scenarios.map(item => item.title), ['新版双路', '单路合并接法']);
  const broken = structuredClone(seed);
  broken.pages[0].wires[0].scenario = 'ghost';
  assert.throws(() => edit(broken, { type: 'rename-node', page: 'send', id: 'T1', label: 'X' }), /未知情景/);
});

test('scenario connection tables carry the scenario and reject cross-scenario readback', () => {
  const s1Table = makeTable(seed, 0, 's1');
  assert.deepEqual(s1Table.scenario, { id: 's1', title: '双路讲台接法' });
  assert.equal(compareTables(structuredClone(s1Table), makeTable(seed, 1, 's1')).matches, true);
  assert.throws(() => compareTables(s1Table, makeTable(seed, 1, 's2')), /另一情景/);
  const legacy = makeTable(seed, 0);
  assert.equal(legacy.scenario, null);
  assert.throws(() => compareTables(legacy, makeTable(seed, 1, 's1')), /另一情景/);
  assert.equal(compareTables(structuredClone(legacy), makeTable(seed, 1)).matches, true);
  const s1Signal = s1Table.signals.find(signal => signal.members.some(m => m.key === 'send/S1/ref'));
  const s1Members = s1Signal.members.map(member => member.key).sort();
  assert.deepEqual(s1Members, ['send/J2/tap', 'send/M1/b', 'send/S1/ref']);
  const s2Table = makeTable(seed, 0, 's2');
  const s2Signal = s2Table.signals.find(signal => signal.members.some(m => m.key === 'send/S1/ref'));
  assert.ok(s2Signal.members.some(member => member.key === 'receive/O1/in'));
});

test('saved table round trips, catches label-only changes and rejects duplicate members', () => {
  const table = makeTable(seed, 0);
  assert.equal(compareTables(JSON.parse(JSON.stringify(table)), table).matches, true);
  const changed = edit(seed, { type: 'rename-node', page: 'send', id: 'T1', label: 'SAMPLE' });
  const comparison = compareTables(table, makeTable(changed, 1));
  assert.equal(comparison.matches, false);
  assert.equal(comparison.changed.length, 1);
  assert.equal(comparison.added.length, 0);
  assert.equal(comparison.removed.length, 0);
  const forged = structuredClone(table);
  forged.signals[0].members.push(forged.signals[0].members[0]);
  assert.throws(() => compareTables(forged, table), /重复/);
});

test('HTTP saves only a valid current revision, reopens it and reads the exported version', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'circuitfolio-'));
  const statePath = join(directory, 'draft.json');
  const server = app(statePath);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + server.address().port;
  const get = path => fetch(root + path);
  const jsonRequest = (path, method, value) => fetch(root + path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  });
  const state = await (await get('/api/draft')).json();
  assert.equal(state.revision, 0);
  const invalid = structuredClone(state.draft);
  invalid.pages[0].wires[0].b.node = 'missing';
  assert.equal((await jsonRequest('/api/draft', 'PUT', { draft: invalid, revision: 0 })).status, 400);
  const draft = edit(state.draft, { type: 'rename-node', page: 'send', id: 'T1', label: 'PULSE' });
  assert.equal((await jsonRequest('/api/draft', 'PUT', { draft, revision: 0 })).status, 200);
  assert.equal((await jsonRequest('/api/draft', 'PUT', state)).status, 409);
  const loaded = await (await get('/api/draft')).json();
  assert.equal(loaded.revision, 1);
  assert.equal(loaded.draft.pages[0].nodes.find(node => node.id === 'T1').label, 'PULSE');
  const download = await get('/api/connections');
  assert.match(download.headers.get('content-disposition'), /circuitfolio-r1/);
  const table = await download.json();
  assert.equal(table.document.revision, 1);
  assert.ok(!table.issues.some(issue => issue.code === 'LABEL_CONFLICT'));
  const comparison = await (await jsonRequest('/api/readback', 'POST', table)).json();
  assert.equal(comparison.matches, true);
  const s1Review = await (await jsonRequest('/api/review?scenario=s1', 'POST', state.draft)).json();
  assert.equal(s1Review.scenario, '双路讲台接法');
  const s1Download = await get('/api/connections?scenario=s1');
  assert.match(s1Download.headers.get('content-disposition'), /circuitfolio-r1-s1/);
  const s1Table = await s1Download.json();
  assert.deepEqual(s1Table.scenario, { id: 's1', title: '双路讲台接法' });
  const s2Readback = await jsonRequest('/api/readback?scenario=s2', 'POST', s1Table);
  assert.equal(s2Readback.status, 400);
  assert.match((await s2Readback.json()).error, /另一情景/);
  assert.equal((await jsonRequest('/api/review?scenario=nope', 'POST', state.draft)).status, 400);
  assert.match(await (await get('/')).text(), /id="board"/);
});
