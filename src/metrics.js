import {fields, key, label, list, distinct, select, found, demand, checksum, encode, count, finite} from './primitives.js';
import {requireSteward, usableVersion} from './registry.js';
import {castCell, primaryValue, CLASSIFICATIONS} from './schema.js';
import {matches} from './disclosure.js';

export const MEASURE_OPERATIONS = ['count', 'count_distinct', 'sum', 'mean', 'min', 'max'];
const ADDITIVE_OPERATIONS = ['count', 'sum'];
const SCALABLE_OPERATIONS = ['count', 'count_distinct', 'sum', 'mean'];

export function columnRef(value, name = 'column') {
  demand(typeof value === 'string', 'column_ref', `${name} must be text`);
  const parts = value.split('.');
  demand(parts.length >= 1 && parts.length <= 2, 'column_ref', `${name} must be a column or alias.column reference`);
  for (const part of parts) {
    key(part, name);
  }
  return parts.join('.');
}
function metricFilters(input, flat) {
  return list(input ?? [], 'filters', 20).map(filter => {
    fields(filter, ['column', 'operator', 'value'], ['column', 'operator']);
    const column = columnRef(filter.column, 'filter column');
    const target = flat.get(column);
    demand(target, 'filter_column', 'Filter column does not exist', {column});
    const operator = select(filter.operator, ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in', 'is_null'], 'filter operator');
    if (operator === 'in') {
      list(filter.value, 'filter values', 100);
    } else if (operator !== 'is_null') {
      demand(Object.hasOwn(filter, 'value'), 'filter_value', 'Filter value is required');
    }
    if (operator === 'is_null') {
      return {column, operator};
    }
    const value = operator === 'in'
      ? filter.value.map(item => castCell(item, target.column))
      : castCell(filter.value, target.column);
    encode(value);
    return {column, operator, value};
  }).sort((left, right) => encode(left).localeCompare(encode(right)));
}
function joinSpec(input) {
  fields(input, ['alias', 'dataset', 'leftColumns', 'rightColumns', 'mode'], ['alias', 'dataset', 'leftColumns', 'rightColumns']);
  const leftColumns = distinct(list(input.leftColumns, 'leftColumns', 10).map(value => key(value)), 'leftColumns');
  const rightColumns = distinct(list(input.rightColumns, 'rightColumns', 10).map(value => key(value)), 'rightColumns');
  demand(leftColumns.length > 0 && leftColumns.length === rightColumns.length, 'join_arity', 'Join key arity differs');
  return {
    alias: key(input.alias, 'alias'),
    dataset: key(input.dataset),
    leftColumns,
    rightColumns,
    mode: select(input.mode ?? 'inner', ['inner', 'left'], 'join mode'),
  };
}
function measurePlan(index, body, schemas = {}) {
  const dataset = found(index.datasets, body.source.dataset, 'Metric dataset');
  const schema = schemas[dataset.id] ?? dataset.schema;
  const flat = new Map();
  for (const column of schema.columns) {
    flat.set(column.name, {dataset: dataset.id, column});
  }
  const joins = [];
  for (const join of body.source.joins) {
    const right = found(index.datasets, join.dataset, 'Join dataset');
    demand(right.owner === dataset.owner, 'metric_join_owner', 'Join dataset must belong to the metric owner');
    const rightSchema = schemas[right.id] ?? right.schema;
    demand(encode(join.rightColumns) === encode(rightSchema.primaryKey),
      'join_unique', 'Join must target the complete primary key');
    for (let position = 0; position < join.leftColumns.length; position += 1) {
      const local = schema.columns.find(column => column.name === join.leftColumns[position]);
      const remote = rightSchema.columns.find(column => column.name === join.rightColumns[position]);
      demand(local, 'join_column', 'Join names an unknown local column', {column: join.leftColumns[position]});
      demand(remote && local.type === remote.type, 'join_type', 'Join column types differ');
    }
    for (const column of rightSchema.columns) {
      flat.set(`${join.alias}.${column.name}`, {dataset: right.id, column});
    }
    joins.push({...join, rightSchema});
  }
  return {dataset, schema, flat, joins};
}
export function metricRefs(body) {
  if (body.kind === 'ratio') {
    return [body.numerator, body.denominator];
  }
  if (body.kind === 'derived') {
    return body.operands;
  }
  return [];
}
export function metricRevision(index, id, revision) {
  const entry = found(index.metrics, key(id), 'Metric');
  const record = entry.revisions[count(revision, 'revision', 1)];
  demand(record, 'metric_revision', 'Metric revision does not exist', {id, revision}, 404);
  return record;
}
export function metricClosure(index, id, revision) {
  const closure = new Map();
  const walk = (currentId, currentRevision, trail) => {
    const token = `${currentId}:${currentRevision}`;
    demand(!trail.includes(token), 'metric_cycle', 'Metric definitions contain a dependency cycle',
      {trail: [...trail, token]});
    if (closure.has(token)) {
      return;
    }
    const record = metricRevision(index, currentId, currentRevision);
    closure.set(token, {id: currentId, revision: record.revision, digest: record.digest});
    for (const ref of metricRefs(record.body)) {
      walk(ref.id, ref.revision, [...trail, token]);
    }
  };
  walk(id, revision, []);
  return [...closure.values()].sort((left, right) => left.id.localeCompare(right.id) || left.revision - right.revision);
}
function closureBodies(index, closure) {
  return closure.map(item => metricRevision(index, item.id, item.revision).body);
}
function measureLeaves(bodies) {
  return bodies.filter(body => body.kind === 'measure');
}
export function metricBodySpec(index, input) {
  fields(input, ['id', 'owner', 'name', 'unit', 'kind', 'source', 'measure', 'numerator', 'denominator',
    'operation', 'operands', 'groupBy'], ['id', 'owner', 'name', 'unit', 'kind']);
  const id = key(input.id);
  const organization = found(index.organizations, key(input.owner), 'Organization');
  demand(organization.enabled, 'organization_disabled', 'Organization is disabled');
  const kind = select(input.kind, ['measure', 'ratio', 'derived'], 'metric kind');
  const body = {
    id,
    owner: organization.id,
    name: label(input.name, 'name', 200),
    unit: label(input.unit, 'unit', 80),
    kind,
    groupBy: distinct(list(input.groupBy ?? [], 'groupBy', 20).map(value => columnRef(value, 'groupBy')), 'groupBy')
      .sort(),
  };
  const metricRef = (value, name) => {
    fields(value, ['id', 'revision'], ['id', 'revision']);
    const ref = {id: key(value.id), revision: count(value.revision, `${name} revision`, 1)};
    metricRevision(index, ref.id, ref.revision);
    return ref;
  };
  if (kind === 'measure') {
    demand(input.numerator === undefined && input.denominator === undefined &&
      input.operation === undefined && input.operands === undefined,
      'metric_shape', 'Measure metrics use source and measure only');
    fields(input.source, ['dataset', 'joins', 'filters'], ['dataset']);
    const joins = list(input.source.joins ?? [], 'joins', 5).map(joinSpec);
    distinct(joins.map(join => join.alias), 'join aliases');
    body.source = {
      dataset: key(input.source.dataset),
      joins: joins.sort((left, right) => left.alias.localeCompare(right.alias)),
      filters: [],
    };
    fields(input.measure, ['operation', 'column', 'scale'], ['operation']);
    const operation = select(input.measure.operation, MEASURE_OPERATIONS, 'measure operation');
    body.measure = {operation};
    if (operation === 'count') {
      demand(input.measure.column === undefined, 'measure_column', 'Count does not take a column');
    } else {
      demand(input.measure.column !== undefined, 'measure_column', 'Measure operation needs a column');
      body.measure.column = columnRef(input.measure.column, 'measure column');
    }
    if (input.measure.scale !== undefined) {
      demand(SCALABLE_OPERATIONS.includes(operation), 'scale', 'Only numeric measures accept a unit scale');
      body.measure.scale = finite(input.measure.scale, 'scale', 0);
      demand(body.measure.scale > 0, 'scale', 'Scale must be positive');
    }
    const plan = measurePlan(index, body, {});
    for (const ref of body.groupBy) {
      demand(plan.flat.has(ref), 'group_column', 'Group column is absent from source', {column: ref});
    }
    if (body.measure.column) {
      const target = plan.flat.get(body.measure.column);
      demand(target, 'measure_column', 'Measure column is absent from source');
      if (['sum', 'mean'].includes(operation)) {
        demand(['integer', 'number'].includes(target.column.type), 'aggregate_type', 'Measure needs a numeric source');
      }
      if (['min', 'max'].includes(operation)) {
        demand(['integer', 'number', 'date', 'timestamp'].includes(target.column.type),
          'aggregate_type', 'Ordering needs a comparable source');
      }
    }
    body.source.filters = metricFilters(input.source.filters, plan.flat);
    return body;
  }
  demand(input.source === undefined && input.measure === undefined && input.groupBy === undefined,
    'metric_shape', 'Ratio and derived metrics reference other metrics');
  if (kind === 'ratio') {
    body.numerator = metricRef(input.numerator, 'numerator');
    body.denominator = metricRef(input.denominator, 'denominator');
  } else {
    body.operation = select(input.operation, ['add', 'subtract', 'multiply'], 'derived operation');
    body.operands = list(input.operands, 'operands', 10).map((operand, position) => metricRef(operand, `operands.${position}`));
    demand(body.operands.length >= 1, 'operands', 'Derived metric needs operands');
  }
  const refs = metricRefs(body);
  const operandBodies = refs.map(ref => metricRevision(index, ref.id, ref.revision).body);
  const grouping = encode([...operandBodies[0].groupBy].sort());
  for (const operand of operandBodies) {
    demand(encode([...operand.groupBy].sort()) === grouping, 'metric_groupby', 'Operand groupings differ');
  }
  body.groupBy = [...operandBodies[0].groupBy].sort();
  const datasets = new Set();
  for (const ref of refs) {
    for (const item of metricClosure(index, ref.id, ref.revision)) {
      const leaf = metricRevision(index, item.id, item.revision).body;
      if (leaf.kind === 'measure') {
        datasets.add(leaf.source.dataset);
      }
    }
  }
  demand(datasets.size === 1, 'metric_datasets', 'Metric operands must share one primary dataset');
  return body;
}
export function defineMetric(index, input, actor, at) {
  const body = metricBodySpec(index, input);
  requireSteward(index, body.owner, actor);
  const digest = checksum(body);
  const existing = index.metrics[body.id];
  if (existing) {
    demand(existing.owner === body.owner, 'metric_owner', 'Metric id belongs to another owner');
    const latest = existing.revisions[existing.latest];
    if (latest.digest === digest) {
      return {noChange: true, result: {id: body.id, revision: existing.latest, digest, replay: true}};
    }
  }
  const revision = existing ? existing.latest + 1 : 1;
  const record = {revision, digest, body, createdBy: actor, createdAt: at};
  if (!existing) {
    index.metrics[body.id] = {id: body.id, owner: body.owner, latest: revision, revisions: {[revision]: record}};
  } else {
    existing.revisions[revision] = record;
    existing.latest = revision;
  }
  return {result: {id: body.id, revision, digest, replay: false}, audit: {metric: body.id, revision, digest}};
}
export function catalogMetrics(index) {
  return {
    generation: index.generation,
    metrics: Object.values(index.metrics).map(entry => ({
      id: entry.id,
      owner: entry.owner,
      latest: entry.latest,
      revisions: Object.values(entry.revisions).map(record => ({
        revision: record.revision,
        digest: record.digest,
        kind: record.body.kind,
        name: record.body.name,
        unit: record.body.unit,
        createdBy: record.createdBy,
        createdAt: record.createdAt,
      })),
    })),
  };
}
export function metricDetail(index, id) {
  const entry = found(index.metrics, key(id), 'Metric');
  return {
    id: entry.id,
    owner: entry.owner,
    latest: entry.latest,
    revisions: Object.values(entry.revisions).map(record => ({
      revision: record.revision,
      digest: record.digest,
      definition: record.body,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
    })),
  };
}
function sourceDatasets(bodies) {
  const datasets = new Set();
  for (const body of measureLeaves(bodies)) {
    datasets.add(body.source.dataset);
    for (const join of body.source.joins) {
      datasets.add(join.dataset);
    }
  }
  return [...datasets].sort();
}
export function resolveMetricSources(index, bodies, supplied = {}) {
  const needed = sourceDatasets(bodies);
  for (const name of Object.keys(supplied)) {
    demand(needed.includes(name), 'reference_extra', 'Unneeded source reference supplied', {dataset: name});
  }
  const references = {};
  const versions = {};
  for (const dataset of needed) {
    const reference = supplied[dataset] ?? found(index.datasets, dataset, 'Dataset').current;
    demand(reference, 'metric_source', 'Source dataset has no active version', {dataset});
    const version = usableVersion(index, reference);
    demand(version.dataset === dataset, 'metric_reference', 'Pinned reference belongs to another dataset');
    references[dataset] = version.reference;
    versions[dataset] = version;
  }
  return {references, versions};
}
function approximate(left, right) {
  return Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
}
function aggregateMeasure(operation, values) {
  if (operation === 'count') {
    return {value: values.length, status: 'ok'};
  }
  const present = values.filter(value => value !== null);
  if (present.length === 0) {
    return {value: null, status: 'missing'};
  }
  if (operation === 'count_distinct') {
    return {value: new Set(present.map(encode)).size, status: 'ok'};
  }
  if (operation === 'min' || operation === 'max') {
    let value = present[0];
    for (const item of present) {
      if (operation === 'min' ? item < value : item > value) {
        value = item;
      }
    }
    return {value, status: 'ok'};
  }
  let sum = 0;
  let compensation = 0;
  for (const number of present) {
    const adjusted = number - compensation;
    const next = sum + adjusted;
    compensation = (next - sum) - adjusted;
    sum = next;
  }
  return {value: operation === 'mean' ? sum / present.length : sum, status: 'ok'};
}
async function measureContributions(vault, index, body, versions, context) {
  const schemas = Object.fromEntries(Object.entries(versions).map(([dataset, version]) => [dataset, version.schema]));
  const plan = measurePlan(index, body, schemas);
  const primary = versions[body.source.dataset];
  const table = await vault.getRows(primary.object);
  const seen = new Set();
  for (const row of table) {
    const identity = primaryValue(row, primary.schema);
    demand(!seen.has(identity), 'primary_key_duplicates', 'Source data violates primary key uniqueness',
      {dataset: primary.dataset});
    seen.add(identity);
  }
  const cardinality = [];
  let combined = table.map(row => ({...row}));
  for (const join of plan.joins) {
    const right = versions[join.dataset];
    const rightRows = await vault.getRows(right.object);
    const lookup = new Map();
    for (const row of rightRows) {
      const identity = encode(join.rightColumns.map(column => row[column]));
      demand(!lookup.has(identity), 'join_key_duplicates', 'Join key is not unique in source data',
        {dataset: join.dataset});
      lookup.set(identity, row);
    }
    const leftRows = combined.length;
    const leftKeys = new Set();
    let matched = 0;
    combined = combined.flatMap(entry => {
      const values = join.leftColumns.map(column => entry[column]);
      leftKeys.add(encode(values));
      const match = values.some(value => value === null) ? null : lookup.get(encode(values)) ?? null;
      if (match) {
        matched += 1;
      }
      if (!match && join.mode === 'inner') {
        return [];
      }
      const addition = Object.fromEntries(join.rightSchema.columns.map(column =>
        [`${join.alias}.${column.name}`, match ? match[column.name] : null]));
      return [{...entry, ...addition}];
    });
    cardinality.push({
      alias: join.alias,
      dataset: join.dataset,
      reference: right.reference,
      mode: join.mode,
      leftRows,
      distinctLeftKeys: leftKeys.size,
      rightRows: rightRows.length,
      rightKeyUnique: true,
      matched,
      unmatched: leftRows - matched,
      type: leftKeys.size === leftRows ? 'one-to-one' : 'many-to-one',
    });
  }
  const filters = [...body.source.filters, ...context.filters];
  const filtered = filters.length ? combined.filter(row => matches(row, filters)) : combined;
  const rows = filtered.map(entry => {
    const group = Object.fromEntries(body.groupBy.map(ref => [ref, entry[ref]]));
    return {
      key: primaryValue(entry, plan.schema),
      group,
      groupKey: encode(body.groupBy.map(ref => entry[ref])),
      value: body.measure.operation === 'count' ? 1 : entry[body.measure.column],
    };
  });
  const selected = context.surviving ? rows.filter(row => context.surviving.has(row.groupKey)) : rows;
  return {rows: selected, cardinality, inputRows: table.length, filteredRows: filtered.length};
}
function absentPoint(body) {
  if (body.kind === 'measure' && body.measure.operation === 'count') {
    return {value: 0, status: 'ok', rows: 0, keys: new Set()};
  }
  return {value: null, status: 'missing', rows: 0, keys: new Set()};
}
function ratioPoint(numerator, denominator) {
  if (numerator.status === 'missing' || denominator.status === 'missing') {
    return {value: null, status: 'missing'};
  }
  if (denominator.value === 0) {
    return {value: null, status: 'zero_denominator'};
  }
  if (numerator.value === 0) {
    return {value: 0, status: 'zero_numerator'};
  }
  return {value: numerator.value / denominator.value, status: 'ok'};
}
function combineDerived(operation, points) {
  if (points.some(point => point.status === 'missing' || point.value === null)) {
    return {value: null, status: 'missing'};
  }
  let value = points[0].value;
  for (const point of points.slice(1)) {
    if (operation === 'add') {
      value += point.value;
    } else if (operation === 'subtract') {
      value -= point.value;
    } else {
      value *= point.value;
    }
  }
  return {value, status: 'ok'};
}
function sumGroupValues(groups) {
  let total = 0;
  for (const group of groups.values()) {
    if (group.value !== null) {
      total += group.value;
    }
  }
  return total;
}
async function evaluateBody(vault, index, body, versions, context, memo) {
  if (body.kind === 'measure') {
    const contributions = await measureContributions(vault, index, body, versions, context);
    const grouped = new Map();
    for (const row of contributions.rows) {
      if (!grouped.has(row.groupKey)) {
        grouped.set(row.groupKey, {key: row.group, values: [], keys: new Set()});
      }
      const group = grouped.get(row.groupKey);
      group.values.push(row.value);
      group.keys.add(row.key);
    }
    const scale = body.measure.scale ?? 1;
    const scaled = value => value === null ? null : value * scale;
    const groups = new Map();
    for (const [groupKey, group] of grouped) {
      const point = aggregateMeasure(body.measure.operation, group.values);
      groups.set(groupKey, {key: group.key, value: scaled(point.value), status: point.status,
        rows: group.keys.size, keys: group.keys});
    }
    const overallPoint = aggregateMeasure(body.measure.operation, contributions.rows.map(row => row.value));
    const additive = ADDITIVE_OPERATIONS.includes(body.measure.operation);
    const overall = {
      value: scaled(overallPoint.value),
      status: overallPoint.status,
      rows: new Set(contributions.rows.map(row => row.key)).size,
      keys: new Set(contributions.rows.map(row => row.key)),
      merge: additive ? 'summed' : 'recomputed',
      consistent: additive && overallPoint.value !== null ? approximate(sumGroupValues(groups), scaled(overallPoint.value)) : null,
    };
    return {additive, groups, overall,
      inputRows: contributions.inputRows, filteredRows: contributions.filteredRows, cardinality: contributions.cardinality};
  }
  const refs = metricRefs(body);
  const operands = [];
  for (const ref of refs) {
    const token = `${ref.id}:${ref.revision}`;
    if (!memo.has(token)) {
      memo.set(token, await evaluateBody(vault, index, metricRevision(index, ref.id, ref.revision).body,
        versions, context, memo));
    }
    operands.push({ref, body: metricRevision(index, ref.id, ref.revision).body, result: memo.get(token)});
  }
  const groupKeys = new Set();
  for (const {result} of operands) {
    for (const groupKey of result.groups.keys()) {
      groupKeys.add(groupKey);
    }
  }
  const groups = new Map();
  for (const groupKey of groupKeys) {
    const resolved = operands.map(({ref, body: operandBody, result}) => ({
      ref,
      point: result.groups.get(groupKey) ?? absentPoint(operandBody),
    }));
    const keys = new Set();
    for (const {point} of resolved) {
      for (const rowKey of point.keys ?? []) {
        keys.add(rowKey);
      }
    }
    const present = resolved.find(({point}) => point.key);
    if (body.kind === 'ratio') {
      const [numerator, denominator] = resolved.map(({point}) => point);
      const point = ratioPoint(numerator, denominator);
      groups.set(groupKey, {key: present.point.key, ...point, rows: keys.size, keys,
        components: {numerator: numerator.value, denominator: denominator.value}});
    } else {
      const point = combineDerived(body.operation, resolved.map(({point}) => point));
      groups.set(groupKey, {key: present.point.key, ...point, rows: keys.size, keys,
        components: {operands: resolved.map(({ref, point: operand}) =>
          ({id: ref.id, revision: ref.revision, value: operand.value, status: operand.status}))}});
    }
  }
  const overallKeys = new Set();
  for (const {result} of operands) {
    for (const rowKey of result.overall.keys ?? []) {
      overallKeys.add(rowKey);
    }
  }
  if (body.kind === 'ratio') {
    const [numerator, denominator] = operands;
    const point = ratioPoint(numerator.result.overall, denominator.result.overall);
    const components = {numerator: numerator.result.overall.value, denominator: denominator.result.overall.value};
    let consistent = null;
    if (numerator.result.additive && denominator.result.additive &&
      components.numerator !== null && components.denominator !== null) {
      let sumNumerator = 0;
      let sumDenominator = 0;
      for (const group of groups.values()) {
        if (group.components.numerator !== null) {
          sumNumerator += group.components.numerator;
        }
        if (group.components.denominator !== null) {
          sumDenominator += group.components.denominator;
        }
      }
      consistent = approximate(sumNumerator, components.numerator) && approximate(sumDenominator, components.denominator);
    }
    return {additive: false, groups,
      overall: {...point, rows: overallKeys.size, keys: overallKeys, components, merge: 'components', consistent}};
  }
  const point = combineDerived(body.operation, operands.map(({result}) => result.overall));
  const additive = body.operation !== 'multiply' && operands.every(({result}) => result.additive);
  return {additive, groups,
    overall: {...point, rows: overallKeys.size, keys: overallKeys,
      components: {operands: operands.map(({ref, result}) =>
        ({id: ref.id, revision: ref.revision, value: result.overall.value, status: result.overall.status}))},
      merge: additive ? 'summed' : 'recomputed',
      consistent: additive && point.value !== null ? approximate(sumGroupValues(groups), point.value) : null}};
}
export async function evaluateMetric(vault, index, input) {
  const entry = found(index.metrics, key(input.id), 'Metric');
  const revision = input.revision === undefined ? entry.latest : count(input.revision, 'revision', 1);
  const record = metricRevision(index, entry.id, revision);
  const closure = metricClosure(index, entry.id, record.revision);
  const bodies = closureBodies(index, closure);
  const {references, versions} = resolveMetricSources(index, bodies, input.references ?? {});
  const context = input.context ?? {};
  const filters = list(context.filters ?? [], 'filters', 40);
  const minimumGroup = context.minimumGroup === undefined ? 1 : count(context.minimumGroup, 'minimumGroup', 1, 100000);
  const execute = async current => {
    const memo = new Map();
    const top = await evaluateBody(vault, index, record.body, versions, current, memo);
    memo.set(`${record.body.id}:${record.revision}`, top);
    return {top, memo};
  };
  let suppressedGroups = 0;
  let {top, memo} = await execute({filters, surviving: null});
  if (minimumGroup > 1) {
    const surviving = new Set([...top.groups]
      .filter(([, group]) => group.rows >= minimumGroup)
      .map(([groupKey]) => groupKey));
    suppressedGroups = top.groups.size - surviving.size;
    demand(surviving.size > 0, 'metric_empty', 'Every group falls below the minimum group size');
    ({top, memo} = await execute({filters, surviving}));
  }
  const leaves = [];
  for (const item of closure) {
    const body = metricRevision(index, item.id, item.revision).body;
    if (body.kind !== 'measure') {
      continue;
    }
    const internal = memo.get(`${item.id}:${item.revision}`);
    leaves.push({id: item.id, revision: item.revision, dataset: body.source.dataset,
      inputRows: internal.inputRows, filteredRows: internal.filteredRows, cardinality: internal.cardinality});
  }
  const groups = [...top.groups.values()]
    .map(({keys, ...group}) => group)
    .sort((left, right) => encode(left.key).localeCompare(encode(right.key)));
  const {keys, ...overallPoint} = top.overall;
  const overall = overallPoint;
  const result = {
    metric: {id: entry.id, revision: record.revision, digest: record.digest},
    definition: record.body,
    closure,
    sources: references,
    sourceObjects: Object.fromEntries(Object.values(versions).map(version => [version.reference, version.object])),
    kind: record.body.kind,
    unit: record.body.unit,
    groupBy: record.body.groupBy,
    additive: top.additive,
    groups,
    overall,
    leaves,
    suppressedGroups,
    evaluatedAt: input.at ?? null,
  };
  result.resultHash = checksum({digest: record.digest, closure, sources: references, groups, overall, suppressedGroups});
  return result;
}
export function assertMetricGrant(index, grant, bodies) {
  const leaves = measureLeaves(bodies);
  demand(leaves.length > 0, 'metric_closure', 'Metric closure has no measure');
  for (const body of leaves) {
    demand(body.source.dataset === grant.dataset, 'metric_dataset',
      'Metric reads a dataset outside the grant', {metric: body.id, dataset: body.source.dataset}, 403);
    const plan = measurePlan(index, body, {});
    const roles = new Map();
    const mark = (ref, role) => {
      if (ref.includes('.')) {
        return;
      }
      if (!roles.has(ref)) {
        roles.set(ref, new Set());
      }
      roles.get(ref).add(role);
    };
    for (const ref of body.groupBy) {
      mark(ref, 'group');
    }
    for (const filter of body.source.filters) {
      mark(filter.column, 'filter');
    }
    for (const join of body.source.joins) {
      for (const column of join.leftColumns) {
        mark(column, 'join');
      }
    }
    if (body.measure.column) {
      mark(body.measure.column, 'measure');
    }
    for (const [column, columnRoles] of roles) {
      demand(grant.columns.includes(column), 'metric_column',
        'Metric uses a column outside the grant', {metric: body.id, column}, 403);
      const action = grant.transforms[column] ?? {kind: 'keep'};
      demand(action.kind !== 'redact', 'metric_transform', 'Metric cannot use a redacted column', {column});
      const definition = plan.flat.get(column).column;
      demand(CLASSIFICATIONS.indexOf(definition.classification) <= CLASSIFICATIONS.indexOf(grant.maximumClassification) ||
        action.kind === 'tokenize', 'classification', 'Metric column exceeds grant clearance', {column});
      demand(definition.classification !== 'restricted', 'restricted',
        'Restricted columns cannot enter delivered metrics', {column});
      if (columnRoles.has('group') || columnRoles.has('filter')) {
        demand(action.kind === 'keep', 'metric_transform',
          'Grouped or filtered columns must stay untransformed', {column});
      }
      if (columnRoles.has('measure') && body.measure.operation !== 'count_distinct') {
        demand(action.kind === 'keep', 'metric_transform', 'Aggregated columns must stay untransformed', {column});
      }
      if (columnRoles.has('measure') && body.measure.operation === 'count_distinct') {
        demand(['keep', 'tokenize'].includes(action.kind), 'metric_transform',
          'Distinct counts allow keep or tokenize transforms', {column});
      }
      if ([...columnRoles].every(role => role === 'join')) {
        demand(['keep', 'tokenize'].includes(action.kind), 'metric_transform',
          'Join columns allow keep or tokenize transforms', {column});
      }
    }
    const joinedRefs = [...body.groupBy, ...body.source.filters.map(filter => filter.column),
      ...(body.measure.column ? [body.measure.column] : [])].filter(ref => ref.includes('.'));
    for (const ref of joinedRefs) {
      const definition = plan.flat.get(ref).column;
      demand(CLASSIFICATIONS.indexOf(definition.classification) <= CLASSIFICATIONS.indexOf(grant.maximumClassification),
        'metric_classification', 'Joined column exceeds grant clearance', {column: ref});
    }
  }
}
export async function bindRequestMetric(vault, index, grant, request, input, filters, at) {
  fields(input, ['id', 'revision'], ['id']);
  const entry = found(index.metrics, key(input.id), 'Metric');
  const revision = input.revision === undefined ? entry.latest : count(input.revision, 'revision', 1);
  const record = metricRevision(index, entry.id, revision);
  const closure = metricClosure(index, entry.id, record.revision);
  const bodies = closureBodies(index, closure);
  assertMetricGrant(index, grant, bodies);
  const result = await evaluateMetric(vault, index, {
    id: entry.id,
    revision: record.revision,
    references: {[grant.dataset]: request.reference},
    context: {filters, minimumGroup: grant.minimumGroup},
    at,
  });
  const stored = await vault.putObject(result);
  return {
    id: entry.id,
    revision: record.revision,
    digest: record.digest,
    closure,
    sources: result.sources,
    resultHash: result.resultHash,
    groups: result.groups.length,
    suppressedGroups: result.suppressedGroups,
    object: stored.hash,
  };
}
export async function reevaluateRequestMetric(vault, index, grant, request, binding, at) {
  return evaluateMetric(vault, index, {
    id: binding.id,
    revision: binding.revision,
    references: binding.sources,
    context: {filters: request.filters ?? [], minimumGroup: grant.minimumGroup},
    at,
  });
}
function normalizeReferences(input) {
  const references = {};
  for (const [dataset, reference] of Object.entries(input ?? {})) {
    key(dataset, 'dataset');
    demand(typeof reference === 'string', 'metric_reference', 'Source reference must be text');
    references[dataset] = reference;
  }
  return references;
}
export async function runEvaluation(vault, index, input, actor, at) {
  fields(input, ['id', 'revision', 'references'], ['id']);
  const entry = found(index.metrics, key(input.id), 'Metric');
  requireSteward(index, entry.owner, actor);
  return evaluateMetric(vault, index, {
    id: entry.id,
    revision: input.revision,
    references: normalizeReferences(input.references),
    context: {},
    at,
  });
}
async function contributionMap(vault, index, body, versions) {
  const contributions = await measureContributions(vault, index, body, versions, {filters: [], surviving: null});
  return new Map(contributions.rows.map(row =>
    [row.key, {groupKey: row.groupKey, group: row.group, value: row.value}]));
}
export async function compareMetrics(vault, index, input, actor) {
  fields(input, ['id', 'before', 'after', 'references', 'maximumDetails'], ['id', 'before', 'after']);
  const entry = found(index.metrics, key(input.id), 'Metric');
  requireSteward(index, entry.owner, actor);
  const beforeRevision = count(input.before, 'before', 1);
  const afterRevision = count(input.after, 'after', 1);
  const beforeRecord = metricRevision(index, entry.id, beforeRevision);
  const afterRecord = metricRevision(index, entry.id, afterRevision);
  const maximum = count(input.maximumDetails ?? 100, 'maximumDetails', 0, 10000);
  const beforeClosure = metricClosure(index, entry.id, beforeRevision);
  const afterClosure = metricClosure(index, entry.id, afterRevision);
  const allBodies = [...closureBodies(index, beforeClosure), ...closureBodies(index, afterClosure)];
  const {references, versions} = resolveMetricSources(index, allBodies, normalizeReferences(input.references));
  const before = await evaluateMetric(vault, index, {id: entry.id, revision: beforeRevision, references, context: {}});
  const after = await evaluateMetric(vault, index, {id: entry.id, revision: afterRevision, references, context: {}});
  const beforeGroups = new Map(before.groups.map(group => [encode(group.key), group]));
  const afterGroups = new Map(after.groups.map(group => [encode(group.key), group]));
  const counts = {added: 0, removed: 0, changed: 0, equal: 0};
  const details = [];
  for (const groupKey of [...new Set([...beforeGroups.keys(), ...afterGroups.keys()])].sort()) {
    const oldGroup = beforeGroups.get(groupKey);
    const newGroup = afterGroups.get(groupKey);
    let kind = 'equal';
    if (!oldGroup) {
      kind = 'added';
    } else if (!newGroup) {
      kind = 'removed';
    } else if (encode([oldGroup.value, oldGroup.status, oldGroup.components ?? null]) !==
      encode([newGroup.value, newGroup.status, newGroup.components ?? null])) {
      kind = 'changed';
    }
    counts[kind] += 1;
    if (kind !== 'equal' && details.length < maximum) {
      const summarize = group => group ? {value: group.value, status: group.status, components: group.components ?? null} : null;
      details.push({kind, key: (newGroup ?? oldGroup).key, before: summarize(oldGroup), after: summarize(newGroup)});
    }
  }
  const leafMap = closure => new Map(closureBodies(index, closure)
    .filter(body => body.kind === 'measure')
    .map(body => [body.id, {digest: checksum(body), body}]));
  const beforeLeaves = leafMap(beforeClosure);
  const afterLeaves = leafMap(afterClosure);
  const records = {onlyBefore: 0, onlyAfter: 0, regrouped: 0, leaves: [], samples: [], truncated: false};
  const sample = (metric, kind, rowKey, oldRow, newRow) => {
    if (records.samples.length < maximum) {
      records.samples.push({metric, kind, key: rowKey,
        before: oldRow ? {group: oldRow.group, value: oldRow.value} : null,
        after: newRow ? {group: newRow.group, value: newRow.value} : null});
    } else {
      records.truncated = true;
    }
  };
  for (const leafId of [...new Set([...beforeLeaves.keys(), ...afterLeaves.keys()])].sort()) {
    const oldLeaf = beforeLeaves.get(leafId);
    const newLeaf = afterLeaves.get(leafId);
    if (oldLeaf && newLeaf && oldLeaf.digest === newLeaf.digest) {
      continue;
    }
    const oldRows = oldLeaf ? await contributionMap(vault, index, oldLeaf.body, versions) : new Map();
    const newRows = newLeaf ? await contributionMap(vault, index, newLeaf.body, versions) : new Map();
    const leaf = {metric: leafId, onlyBefore: 0, onlyAfter: 0, regrouped: 0};
    for (const [rowKey, oldRow] of oldRows) {
      const newRow = newRows.get(rowKey);
      if (!newRow) {
        leaf.onlyBefore += 1;
        sample(leafId, 'only_before', rowKey, oldRow, null);
      } else if (newRow.groupKey !== oldRow.groupKey) {
        leaf.regrouped += 1;
        sample(leafId, 'regrouped', rowKey, oldRow, newRow);
      }
    }
    for (const [rowKey, newRow] of newRows) {
      if (!oldRows.has(rowKey)) {
        leaf.onlyAfter += 1;
        sample(leafId, 'only_after', rowKey, null, newRow);
      }
    }
    records.onlyBefore += leaf.onlyBefore;
    records.onlyAfter += leaf.onlyAfter;
    records.regrouped += leaf.regrouped;
    records.leaves.push(leaf);
  }
  return {
    id: entry.id,
    before: {revision: beforeRevision, digest: beforeRecord.digest},
    after: {revision: afterRevision, digest: afterRecord.digest},
    sources: references,
    overall: {before: before.overall, after: after.overall},
    groups: {...counts, details,
      truncated: counts.added + counts.removed + counts.changed > details.length},
    records,
  };
}
