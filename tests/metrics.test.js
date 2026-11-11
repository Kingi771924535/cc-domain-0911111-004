import test from 'node:test';
import assert from 'node:assert/strict';
import {setup, grant, request, kind} from './support.js';
import {metricClosure} from '../src/metrics.js';

async function coverageMetrics(harbor, {threshold = 15} = {}) {
  await harbor.metricDefine({id: 'population', owner: 'owner', name: '应覆盖人数', unit: 'person', kind: 'measure',
    source: {dataset: 'people'}, measure: {operation: 'count'}, groupBy: ['district']}, 'alice');
  await harbor.metricDefine({id: 'covered', owner: 'owner', name: '已覆盖人数', unit: 'person', kind: 'measure',
    source: {dataset: 'people', filters: [{column: 'hours', operator: 'gte', value: threshold}]},
    measure: {operation: 'count'}, groupBy: ['district']}, 'alice');
  return harbor.metricDefine({id: 'coverage', owner: 'owner', name: '有效覆盖率', unit: 'ratio', kind: 'ratio',
    numerator: {id: 'covered', revision: 1}, denominator: {id: 'population', revision: 1}}, 'alice');
}

test('ratio metrics keep numerator and denominator and merge by summing components', async t => {
  const {harbor} = await setup(t);
  const defined = await coverageMetrics(harbor);
  assert.equal(defined.revision, 1);
  const result = await harbor.metricEvaluate({id: 'coverage'}, 'alice');
  assert.equal(result.metric.revision, 1);
  assert.equal(result.groups.length, 2);
  const delta = result.groups.find(group => group.key.district === 'delta');
  assert.deepEqual(delta.components, {numerator: 1, denominator: 2});
  assert.equal(delta.value, 0.5);
  assert.equal(delta.status, 'ok');
  // merging keeps components: 2/3, not the average of group ratios (0.5 + 1) / 2
  assert.equal(result.overall.value, 2 / 3);
  assert.notEqual(result.overall.value, 0.75);
  assert.deepEqual(result.overall.components, {numerator: 2, denominator: 3});
  assert.equal(result.overall.merge, 'components');
  assert.equal(result.overall.consistent, true);
  assert.equal(result.sources.people, 'people:1');
  assert.equal(result.sourceObjects['people:1'], result.sourceObjects['people:1']);
  assert.deepEqual(result.closure.map(item => item.id), ['coverage', 'covered', 'population']);
  assert.ok(result.closure.every(item => /^[a-f0-9]{64}$/.test(item.digest)));
  assert.ok(/^[a-f0-9]{64}$/.test(result.resultHash));
  await assert.rejects(harbor.metricEvaluate({id: 'coverage'}, 'carol'), kind('steward'));
});

test('definition revisions are immutable, content addressed and replay identically', async t => {
  const {harbor} = await setup(t);
  const input = {id: 'population', owner: 'owner', name: '应覆盖人数', unit: 'person', kind: 'measure',
    source: {dataset: 'people'}, measure: {operation: 'count'}, groupBy: ['district']};
  const first = await harbor.metricDefine(input, 'alice');
  const replay = await harbor.metricDefine(input, 'alice');
  assert.equal(replay.replay, true);
  assert.equal(replay.committed, false);
  const changed = await harbor.metricDefine({...input, source: {dataset: 'people',
    filters: [{column: 'hours', operator: 'gte', value: 0}]}}, 'alice');
  assert.equal(changed.revision, 2);
  assert.notEqual(changed.digest, first.digest);
  const detail = await harbor.metricGet('population');
  assert.equal(detail.revisions.length, 2);
  assert.equal(detail.latest, 2);
  const one = await harbor.metricEvaluate({id: 'population', revision: 1}, 'alice');
  const two = await harbor.metricEvaluate({id: 'population', revision: 2}, 'alice');
  assert.equal(two.metric.revision, 2);
  assert.notEqual(one.resultHash, two.resultHash);
  const catalog = await harbor.metricCatalog();
  assert.equal(catalog.metrics[0].revisions.length, 2);
  await assert.rejects(harbor.metricDefine({...input, owner: 'partner'}, 'carol'), kind('metric_owner'));
  await assert.rejects(harbor.metricEvaluate({id: 'population', revision: 9}, 'alice'), kind('metric_revision'));
});

test('dimension joins are constrained and cardinality is verified from data', async t => {
  const {harbor} = await setup(t);
  await harbor.dataset({id: 'districts', name: 'Synthetic districts', owner: 'owner', schema: {columns: [
    {name: 'district', type: 'string', classification: 'public'},
    {name: 'region', type: 'string', classification: 'public'},
  ], primaryKey: ['district']}}, 'alice');
  await harbor.import({dataset: 'districts', importId: 'one', rows: [
    {district: 'delta', region: 'south'}, {district: 'hill', region: 'north'}]}, 'alice');
  await harbor.activate({dataset: 'districts', version: 1}, 'alice');
  await harbor.metricDefine({id: 'by_region', owner: 'owner', name: '分区人数', unit: 'person', kind: 'measure',
    source: {dataset: 'people', joins: [{alias: 'dim', dataset: 'districts',
      leftColumns: ['district'], rightColumns: ['district']}]},
    measure: {operation: 'count'}, groupBy: ['dim.region']}, 'alice');
  const result = await harbor.metricEvaluate({id: 'by_region'}, 'alice');
  const cardinality = result.leaves[0].cardinality[0];
  assert.equal(cardinality.type, 'many-to-one');
  assert.equal(cardinality.rightKeyUnique, true);
  assert.equal(cardinality.matched, 3);
  assert.equal(cardinality.unmatched, 0);
  assert.equal(result.groups.find(group => group.key['dim.region'] === 'south').value, 2);
  assert.equal(result.sources.districts, 'districts:1');
  // the one-to-many tag join behind the coverage dispute is rejected: right side must be the full primary key
  await harbor.dataset({id: 'tags', name: 'Synthetic person tags', owner: 'owner', schema: {columns: [
    {name: 'person', type: 'string', classification: 'internal'},
    {name: 'tag', type: 'string', classification: 'public'},
  ], primaryKey: ['person', 'tag']}}, 'alice');
  await assert.rejects(harbor.metricDefine({id: 'tagged', owner: 'owner', name: '标签人数', unit: 'person',
    kind: 'measure', source: {dataset: 'people', joins: [{alias: 'dim', dataset: 'tags',
      leftColumns: ['id'], rightColumns: ['person']}]}, measure: {operation: 'count'}}, 'alice'), kind('join_unique'));
  // joins into another owner are rejected as well
  await harbor.dataset({id: 'foreign', name: 'Synthetic foreign dim', owner: 'partner', schema: {columns: [
    {name: 'district', type: 'string', classification: 'public'},
  ], primaryKey: ['district']}}, 'carol');
  await assert.rejects(harbor.metricDefine({id: 'cross', owner: 'owner', name: '越权连接', unit: 'person',
    kind: 'measure', source: {dataset: 'people', joins: [{alias: 'dim', dataset: 'foreign',
      leftColumns: ['district'], rightColumns: ['district']}]}, measure: {operation: 'count'}}, 'alice'),
    kind('metric_join_owner'));
});

test('dependency cycles are detected instead of recursing forever', async t => {
  await setup(t, {dataset: false});
  const index = {metrics: {
    alpha: {id: 'alpha', owner: 'owner', latest: 1, revisions: {1: {revision: 1, digest: 'a'.repeat(64),
      body: {id: 'alpha', kind: 'derived', operation: 'add', operands: [{id: 'beta', revision: 1}], groupBy: []}}}},
    beta: {id: 'beta', owner: 'owner', latest: 1, revisions: {1: {revision: 1, digest: 'b'.repeat(64),
      body: {id: 'beta', kind: 'derived', operation: 'add', operands: [{id: 'alpha', revision: 1}], groupBy: []}}}},
  }};
  assert.throws(() => metricClosure(index, 'alpha', 1), error => error.kind === 'metric_cycle');
  const closure = metricClosure({metrics: {gamma: {id: 'gamma', owner: 'owner', latest: 1, revisions: {1: {
    revision: 1, digest: 'c'.repeat(64), body: {id: 'gamma', kind: 'measure', source: {dataset: 'people'},
      measure: {operation: 'count'}, groupBy: []}}}}}}, 'gamma', 1);
  assert.deepEqual(closure.map(item => item.id), ['gamma']);
});

test('missing, zero numerator, zero denominator and non-additive merges stay distinct', async t => {
  const {harbor} = await setup(t);
  await coverageMetrics(harbor, {threshold: 100});
  const zeroNumerator = await harbor.metricEvaluate({id: 'coverage'}, 'alice');
  assert.equal(zeroNumerator.overall.status, 'zero_numerator');
  assert.equal(zeroNumerator.overall.value, 0);
  assert.equal(zeroNumerator.groups.every(group => group.status === 'zero_numerator'), true);
  await harbor.metricDefine({id: 'nobody', owner: 'owner', name: '空基数', unit: 'person', kind: 'measure',
    source: {dataset: 'people', filters: [{column: 'hours', operator: 'gte', value: 1000}]},
    measure: {operation: 'count'}, groupBy: ['district']}, 'alice');
  await harbor.metricDefine({id: 'impossible', owner: 'owner', name: '零分母比例', unit: 'ratio', kind: 'ratio',
    numerator: {id: 'covered', revision: 1}, denominator: {id: 'nobody', revision: 1}}, 'alice');
  const zeroDenominator = await harbor.metricEvaluate({id: 'impossible'}, 'alice');
  assert.equal(zeroDenominator.overall.status, 'zero_denominator');
  assert.equal(zeroDenominator.overall.value, null);
  await harbor.dataset({id: 'reviews', name: 'Synthetic reviews', owner: 'owner', schema: {columns: [
    {name: 'id', type: 'string', classification: 'internal'},
    {name: 'district', type: 'string', classification: 'public'},
    {name: 'score', type: 'integer', classification: 'internal', nullable: true},
  ], primaryKey: ['id']}}, 'alice');
  await harbor.import({dataset: 'reviews', importId: 'one', rows: [
    {id: 'r1', district: 'delta', score: null},
    {id: 'r2', district: 'delta', score: null},
    {id: 'r3', district: 'hill', score: 5},
  ]}, 'alice');
  await harbor.activate({dataset: 'reviews', version: 1}, 'alice');
  await harbor.metricDefine({id: 'score_sum', owner: 'owner', name: '评分合计', unit: 'point', kind: 'measure',
    source: {dataset: 'reviews'}, measure: {operation: 'sum', column: 'score'}, groupBy: ['district']}, 'alice');
  const missing = await harbor.metricEvaluate({id: 'score_sum'}, 'alice');
  const delta = missing.groups.find(group => group.key.district === 'delta');
  assert.equal(delta.status, 'missing');
  assert.equal(delta.value, null);
  assert.equal(missing.overall.value, 5);
  assert.equal(missing.overall.status, 'ok');
  // non-additive measures never merge by summing groups
  await harbor.metricDefine({id: 'mean_hours', owner: 'owner', name: '平均时长', unit: 'hour', kind: 'measure',
    source: {dataset: 'people'}, measure: {operation: 'mean', column: 'hours'}, groupBy: ['district']}, 'alice');
  const mean = await harbor.metricEvaluate({id: 'mean_hours'}, 'alice');
  assert.equal(mean.additive, false);
  assert.equal(mean.overall.value, 20);
  assert.equal(mean.overall.merge, 'recomputed');
  assert.equal(mean.overall.consistent, null);
  assert.notEqual(mean.overall.value, 15 + 30);
});

test('derived metrics combine operands per group and bind the full closure', async t => {
  const {harbor} = await setup(t);
  await coverageMetrics(harbor);
  await harbor.metricDefine({id: 'gap', owner: 'owner', name: '未覆盖人数', unit: 'person', kind: 'derived',
    operation: 'subtract', operands: [{id: 'population', revision: 1}, {id: 'covered', revision: 1}]}, 'alice');
  const result = await harbor.metricEvaluate({id: 'gap'}, 'alice');
  const delta = result.groups.find(group => group.key.district === 'delta');
  assert.equal(delta.value, 1);
  assert.deepEqual(delta.components.operands.map(item => item.id), ['population', 'covered']);
  assert.equal(result.overall.value, 1);
  assert.equal(result.overall.merge, 'summed');
  assert.equal(result.overall.consistent, true);
  assert.deepEqual(result.closure.map(item => item.id), ['covered', 'gap', 'population']);
  await assert.rejects(harbor.metricDefine({id: 'broken', owner: 'owner', name: '错位分组', unit: 'person',
    kind: 'derived', operation: 'add', operands: [{id: 'population', revision: 1}, {id: 'meanx', revision: 1}]}, 'alice'),
    kind('missing'));
});

test('derived metrics cannot reach columns outside the grant', async t => {
  const {harbor} = await setup(t);
  await harbor.metricDefine({id: 'notes', owner: 'owner', name: '备注计数', unit: 'row', kind: 'measure',
    source: {dataset: 'people'}, measure: {operation: 'count_distinct', column: 'note'}, groupBy: ['district']}, 'alice');
  await harbor.metricDefine({id: 'wrapped', owner: 'owner', name: '包装指标', unit: 'row', kind: 'derived',
    operation: 'add', operands: [{id: 'notes', revision: 1}]}, 'alice');
  await harbor.metricDefine({id: 'by_person', owner: 'owner', name: '按人计数', unit: 'row', kind: 'measure',
    source: {dataset: 'people'}, measure: {operation: 'count'}, groupBy: ['id']}, 'alice');
  await harbor.grant(grant(), 'alice');
  // note is outside the grant columns, directly or through a derived wrapper
  await assert.rejects(harbor.request(request({metrics: [{id: 'notes'}]}), 'carol'), kind('metric_column'));
  await assert.rejects(harbor.request(request({metrics: [{id: 'wrapped'}]}), 'carol'), kind('metric_column'));
  // id is tokenized in the grant, so grouping on it would leak raw identifiers
  await assert.rejects(harbor.request(request({metrics: [{id: 'by_person'}]}), 'carol'), kind('metric_transform'));
  assert.equal((await harbor.status()).requests.pending, undefined);
});

test('pending and approved requests stay pinned to the selected metric revision', async t => {
  const {harbor} = await setup(t);
  await coverageMetrics(harbor);
  await harbor.grant(grant(), 'alice');
  const proposed = await harbor.request(request({metrics: [{id: 'coverage', revision: 1}]}), 'carol');
  assert.equal(proposed.request.metrics[0].revision, 1);
  assert.equal(proposed.request.metrics[0].suppressedGroups, 1);
  // the catalog moves on while the request is pending
  await harbor.metricDefine({id: 'covered', owner: 'owner', name: '已覆盖人数', unit: 'person', kind: 'measure',
    source: {dataset: 'people', filters: [{column: 'hours', operator: 'gte', value: 10}]},
    measure: {operation: 'count'}, groupBy: ['district']}, 'alice');
  await harbor.metricDefine({id: 'coverage', owner: 'owner', name: '有效覆盖率', unit: 'ratio', kind: 'ratio',
    numerator: {id: 'covered', revision: 2}, denominator: {id: 'population', revision: 1}}, 'alice');
  const status = await harbor.requestStatus('q');
  assert.equal(status.metrics[0].revision, 1);
  assert.equal(status.metrics[0].latestRevision, 2);
  assert.equal(status.metrics[0].stale, true);
  await harbor.decide({id: 'q', decision: 'approve', reason: 'definition checked'}, 'alice');
  await harbor.decide({id: 'q', decision: 'approve', reason: 'binding checked'}, 'bob');
  await harbor.release({id: 'r', request: 'q'}, 'alice');
  const fetched = await harbor.fetchRelease('r', 'carol');
  const coverage = fetched.metrics.find(item => item.metric.id === 'coverage');
  assert.equal(coverage.metric.revision, 1);
  // revision 1 semantics survive: covered means hours >= 15, so delta is 1/2 and hill is suppressed
  assert.equal(coverage.overall.value, 0.5);
  assert.deepEqual(coverage.overall.components, {numerator: 1, denominator: 2});
  assert.equal(coverage.groups.length, 1);
  assert.equal(coverage.groups[0].key.district, 'delta');
  assert.equal(coverage.suppressedGroups, 1);
  // an approved product does not drift when the catalog keeps changing
  await harbor.metricDefine({id: 'covered', owner: 'owner', name: '已覆盖人数', unit: 'person', kind: 'measure',
    source: {dataset: 'people', filters: [{column: 'hours', operator: 'gte', value: 5}]},
    measure: {operation: 'count'}, groupBy: ['district']}, 'alice');
  const again = await harbor.fetchRelease('r', 'carol');
  assert.equal(again.metrics.find(item => item.metric.id === 'coverage').resultHash, coverage.resultHash);
  assert.equal((await harbor.verify()).valid, true);
  assert.equal((await harbor.orphans()).orphaned.length, 0);
});

test('request filters and minimum group suppression apply to delivered metrics', async t => {
  const {harbor} = await setup(t);
  await coverageMetrics(harbor);
  await harbor.grant(grant(), 'alice');
  const proposed = await harbor.request(request({
    filters: [{column: 'district', operator: 'eq', value: 'delta'}],
    metrics: [{id: 'coverage'}],
  }), 'carol');
  const binding = proposed.request.metrics[0];
  assert.equal(binding.groups, 1);
  assert.equal(binding.suppressedGroups, 0);
  await harbor.decide({id: 'q', decision: 'approve', reason: 'checked'}, 'alice');
  await harbor.decide({id: 'q', decision: 'approve', reason: 'checked'}, 'bob');
  await harbor.release({id: 'r', request: 'q'}, 'alice');
  const fetched = await harbor.fetchRelease('r', 'carol');
  const coverage = fetched.metrics.find(item => item.metric.id === 'coverage');
  assert.deepEqual(coverage.groups.map(group => group.key.district), ['delta']);
  assert.equal(coverage.overall.value, 0.5);
});

test('definition changes can be compared on identical data with affected records', async t => {
  const {harbor} = await setup(t);
  await coverageMetrics(harbor);
  await harbor.metricDefine({id: 'covered', owner: 'owner', name: '已覆盖人数', unit: 'person', kind: 'measure',
    source: {dataset: 'people', filters: [{column: 'hours', operator: 'gte', value: 25}]},
    measure: {operation: 'count'}, groupBy: ['district']}, 'alice');
  await harbor.metricDefine({id: 'coverage', owner: 'owner', name: '有效覆盖率', unit: 'ratio', kind: 'ratio',
    numerator: {id: 'covered', revision: 2}, denominator: {id: 'population', revision: 1}}, 'alice');
  const diff = await harbor.metricCompare({id: 'coverage', before: 1, after: 2}, 'alice');
  assert.equal(diff.sources.people, 'people:1');
  assert.equal(diff.overall.before.value, 2 / 3);
  assert.equal(diff.overall.after.value, 1 / 3);
  const delta = diff.groups.details.find(detail => detail.key.district === 'delta');
  assert.deepEqual(delta.before.components, {numerator: 1, denominator: 2});
  assert.deepEqual(delta.after.components, {numerator: 0, denominator: 2});
  assert.equal(delta.after.status, 'zero_numerator');
  assert.equal(diff.records.onlyBefore, 1);
  assert.equal(diff.records.onlyAfter, 0);
  const leaf = diff.records.leaves.find(item => item.metric === 'covered');
  assert.equal(leaf.onlyBefore, 1);
  assert.equal(diff.records.samples[0].kind, 'only_before');
  // unit adjustments are compared the same way
  await harbor.metricDefine({id: 'hours_sum', owner: 'owner', name: '时长合计', unit: 'hour', kind: 'measure',
    source: {dataset: 'people'}, measure: {operation: 'sum', column: 'hours'}, groupBy: ['district']}, 'alice');
  await harbor.metricDefine({id: 'hours_sum', owner: 'owner', name: '时长合计', unit: 'day', kind: 'measure',
    source: {dataset: 'people'}, measure: {operation: 'sum', column: 'hours', scale: 1 / 8}, groupBy: ['district']}, 'alice');
  const scaled = await harbor.metricCompare({id: 'hours_sum', before: 1, after: 2}, 'alice');
  assert.equal(scaled.groups.changed, 2);
  assert.equal(scaled.overall.before.value, 60);
  assert.equal(scaled.overall.after.value, 7.5);
  assert.equal(scaled.records.onlyBefore, 0);
  assert.equal(scaled.records.onlyAfter, 0);
  await assert.rejects(harbor.metricCompare({id: 'coverage', before: 1, after: 2}, 'carol'), kind('steward'));
});

test('metric results bind source versions, digests and closure inside the release manifest', async t => {
  const {harbor} = await setup(t);
  await coverageMetrics(harbor);
  await harbor.grant(grant(), 'alice');
  await harbor.request(request({metrics: [{id: 'coverage', revision: 1}]}), 'carol');
  await harbor.decide({id: 'q', decision: 'approve', reason: 'checked'}, 'alice');
  await harbor.decide({id: 'q', decision: 'approve', reason: 'checked'}, 'bob');
  const released = await harbor.release({id: 'r', request: 'q'}, 'alice');
  const binding = released.manifest.metrics[0];
  assert.equal(binding.id, 'coverage');
  assert.equal(binding.revision, 1);
  assert.equal(binding.sources.people, 'people:1');
  assert.deepEqual(binding.closure.map(item => item.id), ['coverage', 'covered', 'population']);
  const proof = await harbor.proof('r', 'carol');
  assert.equal(proof.artifactVerified, true);
  const fetched = await harbor.fetchRelease('r', 'carol');
  assert.equal(fetched.metrics[0].metric.digest, binding.digest);
  assert.equal(fetched.metrics[0].resultHash, binding.resultHash);
  // retiring the source version blocks re-approval of the same pinned evaluation
  await harbor.retire({reference: 'people:1', reason: 'superseded', cascade: true}, 'alice');
  await assert.rejects(harbor.fetchRelease('r', 'carol'), kind('release_revoked'));
});
