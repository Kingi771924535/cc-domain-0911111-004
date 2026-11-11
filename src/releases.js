import {fields, key, label, demand, found, checksum, encode, decode} from './primitives.js';
import {assertGrant, requireBudget} from './policy.js';
import {requireSteward, usableVersion} from './registry.js';
import {buildDisclosure} from './disclosure.js';
import {reevaluateRequestMetric} from './metrics.js';
import {writeTable} from './tabular.js';

export async function materializeRelease(vault, index, input, actor, at) {
  fields(input, ['id', 'request'], ['id', 'request']);
  const id = key(input.id);
  const request = found(index.requests, key(input.request), 'Request');
  const grant = found(index.grants, request.grant, 'Grant');
  requireSteward(index, grant.owner, actor);
  if (index.releases[id]) {
    const previous = index.releases[id];
    demand(previous.request === request.id && previous.status === 'available', 'release_conflict', 'Release id is already occupied');
    await readableRelease(vault, index, id, at);
    return {noChange: true, result: {release: previous, replay: true}};
  }
  demand(request.status === 'approved', 'request_state', 'Release requires an approved request');
  demand(at < request.expiresAt, 'request_expired', 'Approved request expired before release');
  demand(request.policyHash === grant.policyHash, 'policy_changed', 'Approved policy changed');
  const version = assertGrant(index, grant, request, at);
  demand(version.object === request.versionObject && version.schemaHash === request.schemaHash,
    'version_changed', 'Approved data object changed');
  demand(request.approvals.length >= grant.approvalCount, 'approval_quorum', 'Approval quorum is incomplete');
  demand(new Set(request.approvals.map(item => item.actor)).size === request.approvals.length,
    'approval_duplicate', 'Approval identities are not distinct');
  for (const approval of request.approvals) {
    requireSteward(index, grant.owner, approval.actor);
    demand(approval.actor !== request.requestedBy && approval.policyHash === grant.policyHash && approval.outputHash === request.outputHash,
      'approval_binding', 'Approval does not match the current request');
  }
  const rows = await vault.getRows(version.object);
  const disclosure = buildDisclosure(rows, version, grant, request, await vault.secret());
  demand(disclosure.fingerprint === request.disclosureHash && disclosure.rows.length === request.outputRows,
    'disclosure_changed', 'Disclosure output differs from approved preview');
  const metricResults = [];
  for (const binding of request.metrics ?? []) {
    const result = await reevaluateRequestMetric(vault, index, grant, request, binding, at);
    demand(result.resultHash === binding.resultHash, 'metric_changed',
      'Metric result differs from approved evaluation', {metric: binding.id});
    metricResults.push(result);
  }
  const metricObject = metricResults.length
    ? await vault.putObject({formatVersion: 1, request: request.id, generatedAt: at, metrics: metricResults})
    : null;
  requireBudget(index, grant.id, request.outputRows, request.id);
  const content = writeTable(disclosure.rows, request.columns, request.format);
  const artifact = await vault.putObject(content);
  const manifest = {
    formatVersion: 1,
    id,
    request: request.id,
    dataset: version.dataset,
    reference: version.reference,
    sourceObject: version.object,
    schemaHash: version.schemaHash,
    policyHash: grant.policyHash,
    recipient: request.recipient,
    purpose: request.purpose,
    columns: request.columns,
    format: request.format,
    rows: disclosure.rows.length,
    bytes: artifact.bytes,
    checksum: artifact.hash,
    outputHash: request.outputHash,
    dependencies: version.dependencies,
    expiresAt: request.expiresAt,
    createdAt: at,
    approvals: request.approvals.map(approval => ({actor: approval.actor, at: approval.at})),
  };
  if (metricObject) {
    manifest.metrics = request.metrics.map(binding => ({
      id: binding.id,
      revision: binding.revision,
      digest: binding.digest,
      closure: binding.closure,
      sources: binding.sources,
      resultHash: binding.resultHash,
    }));
    manifest.metricObject = metricObject.hash;
  }
  const manifestObject = await vault.putObject(manifest);
  const release = {
    id,
    request: request.id,
    grant: grant.id,
    reference: version.reference,
    status: 'available',
    artifact: artifact.hash,
    manifest: manifestObject.hash,
    rows: disclosure.rows.length,
    recipient: request.recipient,
    expiresAt: request.expiresAt,
    createdAt: at,
  };
  if (metricObject) {
    release.metricObject = metricObject.hash;
  }
  index.releases[id] = release;
  request.status = 'released';
  request.release = id;
  grant.spentRows += release.rows;
  grant.spentReleases += 1;
  return {result: {release, manifest, replay: false}, audit: {release: id, rows: release.rows, artifact: artifact.hash}};
}
export async function readableRelease(vault, index, id, at) {
  const release = found(index.releases, key(id), 'Release');
  demand(release.status === 'available', 'release_revoked', 'Release has been withdrawn', {id}, 410);
  demand(at < release.expiresAt, 'release_expired', 'Release has expired', {id}, 410);
  const request = found(index.requests, release.request, 'Request');
  const grant = found(index.grants, release.grant, 'Grant');
  assertGrant(index, grant, request, at);
  usableVersion(index, release.reference);
  const manifest = JSON.parse(await vault.getObject(release.manifest));
  const content = await vault.getObject(release.artifact);
  demand(checksum(content) === manifest.checksum && manifest.checksum === release.artifact,
    'release_checksum', 'Artifact differs from manifest');
  demand(manifest.request === request.id && manifest.policyHash === request.policyHash && manifest.rows === release.rows,
    'release_binding', 'Release manifest binding is invalid');
  const result = {release, manifest, content};
  if (release.metricObject) {
    demand(manifest.metricObject === release.metricObject, 'release_binding', 'Release metric binding is invalid');
    const metrics = decode(await vault.getObject(release.metricObject));
    const declared = manifest.metrics ?? [];
    demand(metrics.metrics.length === declared.length && declared.every((item, position) =>
      metrics.metrics[position].resultHash === item.resultHash && metrics.metrics[position].metric.digest === item.digest),
      'release_binding', 'Release metric content differs from manifest');
    result.metrics = metrics.metrics;
  }
  return result;
}
export function withdrawRelease(index, input, actor, at) {
  fields(input, ['id', 'reason'], ['id', 'reason']);
  const release = found(index.releases, key(input.id), 'Release');
  const grant = found(index.grants, release.grant, 'Grant');
  requireSteward(index, grant.owner, actor);
  if (release.status === 'withdrawn') {
    return {noChange: true, result: {release}};
  }
  release.status = 'withdrawn';
  release.withdrawal = {actor, at, reason: label(input.reason, 'reason', 1000)};
  return {result: {release}, audit: {release: release.id, reason: release.withdrawal.reason, budgetRefunded: false}};
}
export async function releaseProof(vault, index, id, at) {
  const {release, manifest, content} = await readableRelease(vault, index, id, at);
  return {
    id: release.id,
    artifactVerified: checksum(content) === release.artifact,
    manifestVerified: checksum(manifest) === release.manifest,
    bytes: Buffer.byteLength(content),
    rows: manifest.rows,
    sourceObject: manifest.sourceObject,
    policyHash: manifest.policyHash,
    approvals: manifest.approvals,
    validUntil: manifest.expiresAt,
  };
}
