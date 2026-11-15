'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { randomBytes } = require('node:crypto');
const knex = require('knex');
const { PGDB } = require('../connection-pool');
const { PickValidationError } = require('../pick-validation');

// Use an explicitly supplied disposable local database, never DATABASE_URL.
// PICK_TEST_DATABASE_URL=postgresql://... bun test test/pick-submission.integration.test.js
const databaseURL = process.env.PICK_TEST_DATABASE_URL;

async function fixture(t) {
  const schema = `pick_submission_${randomBytes(8).toString('hex')}`;
  const admin = knex({ client: 'pg', connection: databaseURL, pool: { min: 0, max: 2 } });
  await admin.schema.createSchema(schema);
  const pg = new PGDB({
    client: 'pg', searchPath: [schema],
    connection: { connectionString: databaseURL, application_name: schema },
    pool: { min: 0, max: 8 }
  }, {});
  t.after(async () => {
    await pg.knex.destroy();
    await admin.schema.dropSchema(schema, true);
    await admin.destroy();
  });
  const db = pg.knex;
  await db.schema.createTable('fantasy_leagues', table => {
    table.integer('id').primary(); table.text('game_mode'); table.text('season');
  });
  await db.schema.createTable('memberships', table => {
    table.increments('id'); table.integer('user_id'); table.integer('league_id');
    table.timestamp('revoked_at', { useTz: true });
  });
  await db.schema.createTable('teams', table => {
    table.integer('id').primary(); table.text('short_name');
  });
  await db.schema.createTable('sports_games', table => {
    table.increments('id'); table.integer('week'); table.text('season');
    table.text('away_team_short_name'); table.text('home_team_short_name');
    table.timestamp('start_time', { useTz: true });
  });
  await db.schema.createTable('picks', table => {
    table.increments('id'); table.integer('user_id'); table.integer('league_id');
    table.integer('team_id'); table.integer('week');
    table.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
    table.timestamp('invalidated_at', { useTz: true });
  });
  const season = process.env.CURRENT_SEASON ?? '2026';
  await db('fantasy_leagues').insert({ id: 9, game_mode: 'PICK_TWO', season });
  await db('memberships').insert([{ user_id: 7, league_id: 9 }, { user_id: 8, league_id: 9 }]);
  const names = ['BUF', 'MIA', 'KC', 'LAC', 'SEA', 'GB'];
  await db('teams').insert(names.map((short_name, index) => ({ id: index + 1, short_name })));
  await db('sports_games').insert([10, 11, 12].flatMap(week => names.map((name, index) => ({
    week, season, away_team_short_name: name, home_team_short_name: `OTHER_${index}`,
    start_time: '2099-09-10T20:20:00Z'
  }))));
  let invalidations = 0;
  pg.invalidatePickCache = async () => { invalidations += 1; };

  async function waitForWaiters(count) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { rows } = await admin.raw("SELECT COUNT(*)::int AS count FROM pg_stat_activity WHERE application_name = ? AND wait_event_type = 'Lock'", [schema]);
      if (rows[0].count >= count) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Expected ${count} submissions to wait on the membership lock.`);
  }

  return { pg, db, waitForWaiters, invalidations: () => invalidations };
}

test('four overlapping identical first submissions store exactly one active pair', { skip: !databaseURL }, async t => {
  const { pg, db, waitForWaiters, invalidations } = await fixture(t);
  const blocker = await db.transaction();
  let submissions;
  try {
    await blocker('memberships').where({ user_id: 7, league_id: 9 }).forUpdate();
    submissions = Promise.allSettled(Array.from({ length: 4 }, (_, index) =>
      pg.submitPicks(7, 9, index % 2 ? ['2', '1'] : ['1', '2'], 10)));
    await waitForWaiters(4);
  } finally {
    await blocker.rollback();
  }
  const results = await submissions;
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  for (const result of results.filter(result => result.status === 'rejected')) {
    assert.ok(result.reason instanceof PickValidationError);
    assert.equal(result.reason.message, 'The submitted pick matches your existing pick.');
  }
  const rows = await db('picks');
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.invalidated_at === null));
  assert.equal(invalidations(), 1);
});

test('overlapping replacements invalidate the previous pair exactly once', { skip: !databaseURL }, async t => {
  const { pg, db } = await fixture(t);
  await pg.submitPicks(7, 9, [1, 2], 10);
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => pg.submitPicks(7, 9, [3, 4], 10)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rows = await db('picks').orderBy('id');
  assert.equal(rows.length, 4);
  assert.ok(rows.slice(0, 2).every(row => row.invalidated_at !== null));
  assert.deepEqual(rows.filter(row => row.invalidated_at === null).map(row => row.team_id), [3, 4]);
});

test('submissions for different weeks cannot concurrently reuse a team', { skip: !databaseURL }, async t => {
  const { pg, db } = await fixture(t);
  const results = await Promise.allSettled([pg.submitPicks(7, 9, [1, 2], 10), pg.submitPicks(7, 9, [1, 3], 11)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /already picked/);
  assert.equal((await db('picks').whereNull('invalidated_at')).length, 2);
});

test('concurrent bye requests cannot exceed the two-bye allowance', { skip: !databaseURL }, async t => {
  const { pg, db } = await fixture(t);
  await pg.submitPicks(7, 9, [-1, -1], 10);
  const results = await Promise.allSettled([pg.submitPicks(7, 9, [-1, -1], 11), pg.submitPicks(7, 9, [-1, -1], 12)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /used all byes/);
  assert.equal((await db('picks').whereNull('invalidated_at')).length, 4);
});

test('a waiting submission rechecks kickoff after acquiring the membership lock', { skip: !databaseURL }, async t => {
  const { pg, db, waitForWaiters } = await fixture(t);
  const blocker = await db.transaction();
  let submission;
  try {
    await blocker('memberships').where({ user_id: 7, league_id: 9 }).forUpdate();
    submission = Promise.allSettled([pg.submitPicks(7, 9, [1, 2], 10)]);
    await waitForWaiters(1);
    await db('sports_games').where({ week: 10, away_team_short_name: 'BUF' })
      .update({ start_time: '2000-01-01T00:00:00Z' });
  } finally {
    await blocker.rollback();
  }
  const [result] = await submission;
  assert.equal(result.status, 'rejected');
  assert.match(result.reason.message, /already started/);
  assert.equal((await db('picks')).length, 0);
});

test('a failed replacement rolls back invalidation of the original pair', { skip: !databaseURL }, async t => {
  const { pg, db, invalidations } = await fixture(t);
  await pg.submitPicks(7, 9, [1, 2], 10);
  await db.raw('ALTER TABLE picks ADD CONSTRAINT reject_test_team CHECK (team_id <> 4)');
  await assert.rejects(pg.submitPicks(7, 9, [3, 4], 10), /reject_test_team/);
  const rows = await db('picks');
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.invalidated_at === null));
  assert.equal(invalidations(), 1);
});

test('another player can submit while the first player is locked', { skip: !databaseURL }, async t => {
  const { pg, db } = await fixture(t);
  const blocker = await db.transaction();
  try {
    await blocker('memberships').where({ user_id: 7, league_id: 9 }).forUpdate();
    const rows = await pg.submitPicks(8, 9, [1, 2], 10);
    assert.equal(rows.length, 2);
  } finally {
    await blocker.rollback();
  }
});
