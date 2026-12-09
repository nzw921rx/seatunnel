/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const policy = require('./review-policy.cjs');

const head = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const repo = { owner: 'apache', repo: 'seatunnel' };
const context = { repo, serverUrl: 'https://github.com', runId: 123 };
const runUrl = 'https://github.com/apache/seatunnel/actions/runs/123';
const pull = {
  number: 42, state: 'open', user: { id: 1 },
  base: { ref: 'dev', sha: 'c'.repeat(40) }, head: { sha: head }, changed_files: 1,
};
const engineFile = { filename: 'seatunnel-engine/seatunnel-engine-server/src/main/java/Job.java' };
const ordinaryFile = { filename: 'seatunnel-connectors-v2/connector-databend/src/main/java/Writer.java' };
const committers = async () => new Set([2, 3]);

function review(id, state = 'APPROVED', commit = head, type = 'User') {
  return { user: { id, login: `user${id}`, type }, state, commit_id: commit };
}

function fixture(config = {}) {
  const writes = [];
  const cursors = [];
  const pulls = new Map([[42, pull]]);
  const github = {
    paginate: async (method, args) => (await method(args)).data,
    graphql: async (_query, args) => {
      assert.equal(args.branch, 'dev');
      if (_query.includes('mergeQueue(')) {
        const entries = { nodes: config.queue ?? [], pageInfo: { hasNextPage: false } };
        return { repository: { mergeQueue: { entries } } };
      }
      cursors.push(args.cursor);
      const nodes = [...pulls.values()]
        .filter(pull => pull.state === 'open' && pull.base.ref === 'dev')
        .map(pull => ({ number: pull.number, headRefOid: pull.head.sha }));
      const page = config.paginateHeads && !args.cursor ?
        { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'page-two' } } :
        { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
      return { repository: { pullRequests: page } };
    },
    rest: {
      actions: {
        listWorkflowRuns: async ({ event, workflow_id, head_sha }) => {
          assert.equal(event, 'merge_group');
          assert.equal(workflow_id, 'merge_queue.yml');
          assert.ok(config.queue.some(entry => entry.headCommit?.oid === head_sha));
          return { data: { workflow_runs: config.builds ?? [{ conclusion: 'success' }] } };
        },
      },
      pulls: {
        get: async ({ pull_number }) => ({ data: pulls.get(pull_number) }),
        listFiles: async ({ pull_number }) => ({ data: config.files?.[pull_number] ?? [engineFile] }),
        listReviews: async ({ pull_number }) => {
          config.onReadReviews?.(pull_number, pulls);
          return { data: config.reviews?.[pull_number] ?? [] };
        },
      },
      repos: {
        createCommitStatus: async status => {
          writes.push(status);
          config.onPublish?.(status);
        },
      },
    },
  };
  return { github, writes, cursors, pulls };
}

function resolve(github, action, workflowRun) {
  return policy.resolveHeads(github, {
    ...context, eventName: 'workflow_run',
    payload: { action, workflow_run: { head_sha: head, ...workflowRun } },
  });
}

test('protect real startup and recovery paths, core source, and policy implementation', () => {
  for (const filename of [
    engineFile.filename,
    'seatunnel-translation/seatunnel-translation-flink/seatunnel-translation-flink-20/src/main/java/FlinkReader.java',
    'seatunnel-core/seatunnel-spark-starter/seatunnel-spark-3.5-starter/src/main/bin/launch.sh',
    'seatunnel-api/src/main/java/Sink.java',
    'seatunnel-connectors-v2/connector-jdbc/src/main/java/org/apache/seatunnel/connectors/seatunnel/jdbc/internal/JdbcOutputFormat.java',
    'config/seatunnel-env.sh', 'config/seatunnel-env.cmd',
    'config/jvm_options', 'config/jvm_client_options', 'config/jvm_master_options', 'config/jvm_worker_options',
    'config/log4j2.properties', 'config/log4j2_client.properties',
    'seatunnel-connectors-v2/connector-kafka/src/main/java/org/apache/seatunnel/connectors/seatunnel/kafka/state/KafkaSourceState.java',
    'seatunnel-connectors-v2/connector-jdbc/src/main/java/org/apache/seatunnel/connectors/seatunnel/jdbc/state/JdbcSinkState.java',
    '.github/workflows/review-policy-signal.yml',
    '.github/actions/example/action.yml',
    '.github/scripts/review-policy.test.cjs',
    '.asf.yaml',
  ]) {
    assert.equal(policy.touchesProtectedPath([{ filename }]), true, filename);
  }
});

test('keep ordinary connectors, runtime tests, sample configs and UI on the baseline', () => {
  for (const filename of [
    ordinaryFile.filename,
    'seatunnel-engine/seatunnel-engine-client/src/test/java/ClientTest.java',
    'seatunnel-engine/seatunnel-engine-ui/pom.xml',
    'config/v2.batch.config.template',
    'seatunnel-connectors-v2/connector-jdbc/src/main/java/org/apache/seatunnel/connectors/seatunnel/jdbc/config/JdbcSourceTableConfig.java',
  ]) {
    assert.equal(policy.touchesProtectedPath([{ filename }]), false, filename);
  }
  assert.equal(policy.touchesProtectedPath([{ ...ordinaryFile, previous_filename: engineFile.filename }]), true);
});

test('require two approvals for PostgreSQL-family JDBC and CDC production changes', async () => {
  const root = path.join(__dirname, '..', '..');
  const jdbc = 'seatunnel-connectors-v2/connector-jdbc/src/main/java/org/apache/seatunnel/connectors/seatunnel/jdbc';
  const cdc = 'seatunnel-connectors-v2/connector-cdc';
  const cdcJava = 'src/main/java/org/apache/seatunnel/connectors/seatunnel/cdc';
  for (const filename of [
    `${jdbc}/internal/dialect/psql/PostgresDialect.java`,
    `${jdbc}/internal/dialect/psqllow/PostgresLowDialect.java`,
    `${jdbc}/catalog/psql/PostgresCatalog.java`,
    `${jdbc}/internal/dialect/opengauss/OpenGaussDialect.java`,
    `${jdbc}/catalog/kingbase/KingbaseCatalog.java`,
    `${jdbc}/catalog/highgo/HighGoCatalog.java`,
    `${jdbc}/internal/dialect/greenplum/GreenplumDialectFactory.java`,
    `${jdbc}/internal/dialect/cockroachdb/CockroachDBDialect.java`,
    `${jdbc}/internal/dialect/dsql/DsqlDialect.java`,
    `${jdbc}/internal/dialect/redshift/RedshiftTypeConverter.java`,
    `${cdc}/connector-cdc-postgres/${cdcJava}/postgres/config/PostgresSourceConfigFactory.java`,
    `${cdc}/connector-cdc-opengauss/${cdcJava}/opengauss/OpengaussIncrementalSource.java`,
    `${cdc}/connector-cdc-pg-base/${cdcJava}/pgbase/config/PgBaseSourceConfigFactory.java`,
    ...['postgres', 'opengauss', 'pg-base'].map(moduleName => `${cdc}/connector-cdc-${moduleName}/pom.xml`),
  ]) {
    assert.ok(existsSync(path.join(root, filename)), filename);
    const reviews = { 42: [review(2)] };
    const { github } = fixture({ files: { 42: [{ filename }] }, reviews });
    assert.equal((await policy.approvalResult(github, repo, pull, committers)).state, 'failure', filename);
    reviews[42].push(review(3));
    assert.equal((await policy.approvalResult(github, repo, pull, committers)).state, 'success', filename);
  }

  for (const filename of [
    `${jdbc}/internal/dialect/mysql/MysqlDialect.java`,
    `${cdc}/connector-cdc-postgres/src/test/java/io/debezium/connector/postgresql/RelationAwarePostgresSchemaTest.java`,
    'docs/en/connectors/source/PostgreSQL-CDC.md',
  ]) {
    assert.ok(existsSync(path.join(root, filename)), filename);
    assert.equal(policy.touchesProtectedPath([{ filename }]), false, filename);
  }
});

test('count humans once and ignore the author, stale, withdrawn and superseded approvals', () => {
  assert.deepEqual(policy.currentApprovers([
    review(1), review(2), review(2), review(2, 'COMMENTED'), review(3, 'APPROVED', previous),
    review(4), review(4, 'DISMISSED'), review(5, 'APPROVED', head, 'Bot'),
    review(6), review(6, 'CHANGES_REQUESTED'),
  ], pull), [2]);
  assert.deepEqual(policy.currentApprovers([review(2)], { ...pull, user: null }), [2]);
});

test('use project team membership for protected approval counts regardless of repository role', async () => {
  const reviews = { 42: [review(2)] };
  const { github } = fixture({ reviews });
  assert.equal((await policy.approvalResult(github, repo, pull, committers)).state, 'failure');
  reviews[42].push(review(4)); // An approval from a non-member does not count.
  assert.equal((await policy.approvalResult(github, repo, pull, committers)).state, 'failure');
  reviews[42].push(review(3));
  assert.equal((await policy.approvalResult(github, repo, pull, committers)).state, 'success');
  reviews[42].push(review(3, 'DISMISSED'));
  assert.equal((await policy.approvalResult(github, repo, pull, committers)).state, 'failure');
});

test('require a roster only for protected paths and treat incomplete file lists as protected', async () => {
  const { github } = fixture({ files: { 42: [ordinaryFile] } });
  const rosterUnavailable = async () => null;
  assert.equal((await policy.approvalResult(github, repo, pull, rosterUnavailable)).state, 'success');
  assert.equal((await policy.approvalResult(github, repo, { ...pull, changed_files: 3001 }, committers)).state,
    'failure');
  assert.equal((await policy.approvalResult(github, repo, { ...pull, changed_files: 3001 }, rosterUnavailable)).state,
    'error');
});

test('load the team roster by GitHub user ID and handle pagination and denied access', async t => {
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(url.pathname, '/orgs/apache/teams/seatunnel-committers/members');
    assert.equal(url.searchParams.get('per_page'), '100');
    assert.equal(request.redirect, 'error');
    if (request.headers.Authorization === 'Bearer denied') {
      return { ok: false, status: 403 };
    }
    const page = url.searchParams.get('page');
    return {
      ok: true,
      json: async () => page === '1' ? Array.from({ length: 100 }, (_, id) => ({ id: id + 1 })) : [{ id: 101 }],
    };
  });
  assert.equal(await policy.readCommitters('https://api.github.com', ''), null);
  const ids = await policy.readCommitters('https://api.github.com', 'test-credential');
  assert.equal(ids.size, 101);
  assert.ok(ids.has(101));
  await assert.rejects(policy.readCommitters('https://api.github.com', 'denied'), /HTTP 403/);
});

test('resolve review events by SHA when GitHub reports the base repo for a fork PR', async () => {
  const reviews = { 42: [] };
  const { github, writes } = fixture({ reviews });
  const heads = await resolve(github, 'requested', {
    event: 'pull_request_review', path: '.github/workflows/approve-label-trigger.yml',
    head_repository: { full_name: 'apache/seatunnel', owner: { login: 'apache' } },
    head_branch: 'contributor-branch', pull_requests: [],
  });
  assert.deepEqual(heads, [head]);
  for (const approvals of [
    [], [review(2)], [review(2), review(3)], [review(2), review(3), review(3, 'DISMISSED')],
  ]) {
    reviews[42] = approvals;
    await policy.evaluate(github, context, heads[0], committers);
  }
  assert.deepEqual(writes.map(({ sha, state, description, target_url }) =>
    [sha, state, description, target_url]), [
    [head, 'failure', 'PR #42: 0/2 current committer approvals', runUrl],
    [head, 'failure', 'PR #42: 1/2 current committer approvals', runUrl],
    [head, 'success', 'PR #42: 2/2 current committer approvals', runUrl],
    [head, 'failure', 'PR #42: 1/2 current committer approvals', runUrl],
  ]);
});

test('refresh close and retarget events and both SHAs on a push, ignoring skipped and unrelated runs',
  async () => {
    const { github } = fixture();
    const lifecycle = {
      event: 'pull_request', path: '.github/workflows/review-policy-signal.yml', conclusion: 'success',
    };
    for (const action of ['opened', 'reopened', 'closed', 'edited']) {
      assert.deepEqual(await resolve(github, 'completed', {
        ...lifecycle, display_title: `Review policy: ${action} ${head} none`,
      }), [head]);
    }
    assert.deepEqual(await resolve(github, 'completed', {
      ...lifecycle, head_sha: previous, display_title: `Review policy: closed ${head} none`,
    }), [head]);
    assert.deepEqual(await resolve(github, 'completed', {
      ...lifecycle, display_title: `Review policy: synchronize ${head} ${previous}`,
    }), [head, previous]);
    assert.deepEqual(await resolve(github, 'completed', {
      ...lifecycle, display_title: `Review policy: edited ${head} none`, conclusion: 'skipped',
    }), []);
    assert.deepEqual(await resolve(github, 'completed', {
      ...lifecycle, display_title: `Review policy: ignored ${head} none`,
    }), []);
    assert.deepEqual(await resolve(github, 'completed', {
      ...lifecycle, display_title: `Review policy: edited ${head} none`, path: '.github/workflows/pr-signal.yml',
    }), []);
    assert.deepEqual(await resolve(github, 'completed', {
      ...lifecycle, display_title: `Review policy: opened ${head} none`, event: 'merge_group',
      path: '.github/workflows/merge_queue.yml',
    }), []);
    assert.deepEqual(await policy.resolveHeads(github, {
      ...context, eventName: 'workflow_dispatch', payload: { inputs: { pull_request: '42' } },
    }), [head]);
  });

test('reevaluate a surviving shared-head PR after a sibling closes or retargets during assessment',
  async () => {
    for (const change of [{ state: 'closed' }, { base: { ref: 'release' } }, { head: { sha: previous } }]) {
      let transition = false;
      const { github, writes, cursors, pulls } = fixture({
        paginateHeads: true,
        reviews: { 42: [review(2), review(3)], 43: [review(2)] },
        onReadReviews(number, knownPulls) {
          if (number === 43 && !transition) {
            transition = true;
            knownPulls.set(43, { ...pull, number: 43, ...change });
          }
        },
      });
      pulls.set(43, { ...pull, number: 43 });
      let membershipReads = 0;
      await policy.evaluate(github, context, head, async () => {
        membershipReads += 1;
        return committers();
      });
      assert.deepEqual(cursors.slice(0, 2), [null, 'page-two']);
      assert.equal(membershipReads, 1);
      assert.deepEqual(writes.map(({ state, description }) => [state, description]),
        [['success', 'PR #42: 2/2 current committer approvals']]);
    }
  });

test('publish the strictest result for open PRs sharing a SHA and do nothing when none remain', async () => {
  const { github, writes, pulls } = fixture({ reviews: { 42: [review(2), review(3)], 43: [review(2)] } });
  pulls.set(43, { ...pull, number: 43 });
  await policy.evaluate(github, context, head, committers);
  assert.deepEqual(writes.map(({ state, description }) => [state, description]),
    [['failure', 'PR #43: 1/2 current committer approvals']]);
  pulls.clear();
  assert.deepEqual(await policy.evaluate(github, context, head, committers), []);
  assert.equal(writes.length, 1);
});

test('report a roster or status API failure without leaving a pending commit status', async () => {
  const { github, writes } = fixture({
    reviews: { 42: [review(2), review(3)] },
    onPublish(status) {
      if (status.state === 'success') {
        throw new Error('Status API unavailable');
      }
    },
  });
  await assert.rejects(policy.evaluate(github, context, head, async () => {
    throw new Error('Roster unavailable');
  }), /Roster unavailable/);
  await assert.rejects(policy.evaluate(github, context, head, committers), /Status API unavailable/);
  assert.deepEqual(writes.map(({ state, target_url }) => [state, target_url]),
    [['error', runUrl], ['success', runUrl], ['error', runUrl]]);
});

function queueEntry(position, number, headRefOid, sha) {
  return { position, pullRequest: { number, headRefOid }, headCommit: sha ? { oid: sha } : null };
}

test('route a completed dev queue build to its synthetic SHA', async () => {
  const { github } = fixture();
  const run = { event: 'merge_group', path: '.github/workflows/merge_queue.yml', conclusion: 'success',
    head_branch: 'gh-readonly-queue/dev/pr-43-example', head_sha: previous };
  const targets = (overrides = {}) => policy.resolveTargets(github, {
    ...context, payload: { action: 'completed', workflow_run: { ...run, ...overrides } },
  });
  assert.deepEqual(await targets(), [{ sha: previous, group: true }]);
  assert.deepEqual(await targets({ head_branch: 'gh-readonly-queue/release/pr-43-example' }), []);
  assert.deepEqual(await targets({ path: '.github/workflows/other.yml' }), []);
  assert.deepEqual(await targets({ conclusion: 'cancelled' }), []);
});

test('a review refresh cannot turn a still-building queue entry green', async () => {
  const group = 'd'.repeat(40);
  const { github, writes } = fixture({
    queue: [queueEntry(1, 42, head, group)], builds: [{ conclusion: null }], reviews: { 42: [review(2), review(3)] },
  });
  await policy.evaluate(github, context, group, committers, true);
  await policy.evaluate(github, { ...context, payload: { workflow_run: { event: 'merge_group', conclusion: 'success' } } },
    group, committers, true);
  assert.deepEqual(writes.map(status => status.state), ['pending', 'success']);
});

test('refresh cumulative queue entries after a review and count approvals on each PR head', async () => {
  const firstGroup = 'd'.repeat(40);
  const secondGroup = 'e'.repeat(40);
  const reviews = { 42: [review(2), review(3)], 43: [review(2, 'APPROVED', previous)] };
  const queue = [queueEntry(2, 43, previous, secondGroup), queueEntry(1, 42, head, firstGroup),
    queueEntry(3, 44, 'f'.repeat(40), null)];
  const { github, writes, pulls } = fixture({ queue, reviews });
  pulls.set(43, { ...pull, number: 43, head: { sha: previous } });
  const refresh = number => policy.resolveTargets(github, {
    ...context, eventName: 'workflow_dispatch', payload: { inputs: { pull_request: String(number) } },
  });
  assert.deepEqual(await refresh(42), [
    { sha: head, group: false }, { sha: firstGroup, group: true }, { sha: secondGroup, group: true },
  ]);
  assert.deepEqual(await refresh(43), [{ sha: previous, group: false }, { sha: secondGroup, group: true }]);

  await policy.evaluate(github, context, firstGroup, committers, true);
  await policy.evaluate(github, context, secondGroup, committers, true);
  reviews[43].push(review(3, 'APPROVED', previous));
  await policy.evaluate(github, context, secondGroup, committers, true);
  reviews[42].push(review(2, 'DISMISSED'));
  await policy.evaluate(github, context, secondGroup, committers, true);
  assert.deepEqual(writes.map(({ sha, state }) => [sha, state]), [
    [firstGroup, 'success'], [secondGroup, 'failure'], [secondGroup, 'success'], [secondGroup, 'failure'],
  ]);
  assert.match(writes.at(-1).description, /PR #42: 1\/2/);
});

test('fail closed if a merge group is replaced during review evaluation', async () => {
  const group = 'd'.repeat(40);
  const queue = [queueEntry(1, 42, head, group)];
  const { github, writes } = fixture({ queue, reviews: { 42: [review(2), review(3)] },
    onReadReviews() { queue[0] = queueEntry(1, 42, head, 'f'.repeat(40)); },
  });
  await assert.rejects(policy.evaluate(github, context, group, committers, true), /No active dev merge group/);
  assert.deepEqual(writes.map(({ sha, state }) => [sha, state]), [[group, 'error']]);
});

test('require the Actions review status and keep edits off the shared Build signal', () => {
  const root = path.join(__dirname, '..', '..');
  assert.match(readFileSync(path.join(root, '.asf.yaml'), 'utf8'), /context: Review Policy\s+integration_id: 15368/);
  assert.match(readFileSync(path.join(root, '.github/workflows/pr-signal.yml'), 'utf8'),
    /types: \[opened, reopened, synchronize\]/);
});
