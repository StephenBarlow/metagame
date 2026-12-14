'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildEvaluationContext } = require('../achievements/context');
const { planMissingPicks, runMissingPicksJob } = require('../missing-picks');
const { parseArguments } = require('../jobs/backfill-missing-picks');

function fixture() {
  const league = { id: 6, name: 'Friends', season: '2026', sports_league: 'NFL', game_mode: 'PICK_TWO', current_week: 6 };
  const teams = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((short_name, i) => ({ id: i + 1, short_name }));
  const games = [10, -10, 7, -7].map((margin, i) => ({
    id: i + 1, week: 5, away_team_short_name: teams[2 * i].short_name,
    home_team_short_name: teams[2 * i + 1].short_name,
    away_team_score: 20 + margin, home_team_score: 20, start_time: '2026-10-01T17:00:00Z'
  }));
  const members = [200, 160, 100, 40, 0].map((score, i) => ({ user_id: i + 10, display_name: `Player ${i}`, score }));
  const picks = [];
  let id = 100;
  for (const member of members) {
    for (let index = 0; index < 2; index += 1) {
      const team = { id: ++id, short_name: `P${id}` };
      teams.push(team);
      games.push({ id, week: 1, away_team_short_name: team.short_name, home_team_short_name: `X${id}`,
        away_team_score: member.score / 2, home_team_score: 0, start_time: '2026-09-01T17:00:00Z' });
      picks.push({ id, user_id: member.user_id, team_id: team.id, week: 1, invalidated_at: null });
    }
    for (const week of [2, 3]) {
      picks.push(...[-1, -1].map(team_id => ({ id: ++id, user_id: member.user_id, team_id, week, invalidated_at: null })));
    }
  }
  return { league, week: 5, teams, games, members, picks, teamTags: [], gameTags: [] };
}

const plan = data => planMissingPicks(buildEvaluationContext(data), () => 0);

test('uses previous-week point distances to assign splits or positive scores; exact midpoint is skipped', () => {
  const rows = plan(fixture());
  assert.equal(rows[1].desired, 'split');
  assert.equal(rows[1].outcome, 'split');
  assert.equal(rows[1].points, 0);
  assert.equal(rows[3].desired, 'points');
  assert.ok(rows[3].points > 0);
  assert.equal(rows[2].action, 'skip');
  assert.match(rows[2].reason, /Equally close/);
});

test('a remaining bye takes precedence over standings, including an exact midpoint', () => {
  const data = fixture();
  data.picks = data.picks.filter(row => !(row.user_id === 12 && row.week === 3));
  const row = plan(data)[2];
  assert.equal(row.action, 'bye');
  assert.deepEqual(row.teamIds, [-1, -1]);
  assert.equal(row.byesRemaining, 1);
});

test('active picks in any week consume teams and byes; invalidated rows do not', () => {
  const data = fixture();
  data.picks.push(...[1, 2, 3, 4, 5, 6, 7, 8].map(team_id => ({ user_id: 11, team_id, week: 7, invalidated_at: null })));
  assert.equal(plan(data)[1].action, 'skip');
  assert.match(plan(data)[1].reason, /No available legal pair/);
  data.picks.filter(row => row.week === 7).forEach(row => { row.invalidated_at = '2026-10-02'; });
  assert.equal(plan(data)[1].action, 'teams');
});

test('existing pairs and partial picks are never replaced', () => {
  const data = fixture();
  data.picks.push({ user_id: 11, team_id: 1, week: 5, invalidated_at: null });
  const row = plan(data)[1];
  assert.equal(row.action, 'skip');
  assert.equal(row.existingRows, 1);
});

test('no qualifying split is reported when all remaining selectable teams win', () => {
  const data = fixture();
  const losingTeams = data.games.filter(row => row.week === 5).map(row =>
    data.teams.find(team => team.short_name === (row.away_team_score < row.home_team_score ? row.away_team_short_name : row.home_team_short_name)).id);
  data.picks.push(...losingTeams.map(team_id => ({ user_id: 11, team_id, week: 7, invalidated_at: null })));
  assert.equal(plan(data)[1].candidatePairs, 0);
});

test('random selection receives the number of legal pairs and can choose the final pair', () => {
  const calls = [];
  const data = fixture();
  const rows = planMissingPicks(buildEvaluationContext(data), count => { calls.push(count); return count - 1; });
  assert.ok(calls.every(count => count > 0));
  assert.notDeepEqual(rows[1].teamIds, plan(data)[1].teamIds);
  assert.equal(rows[1].outcome, 'split');
  for (const row of rows.filter(row => row.action === 'teams')) {
    const context = buildEvaluationContext(data);
    assert.notEqual(context.gameByWeekAndTeam.get(`5:${row.teams[0]}`).id,
      context.gameByWeekAndTeam.get(`5:${row.teams[1]}`).id);
  }
});

test('malformed historical picks stop the run rather than distort the standings', () => {
  const data = fixture();
  data.picks.push({ user_id: 10, team_id: 1, week: 1, invalidated_at: null });
  assert.throws(() => plan(data), /Cannot calculate standings/);
});

// Transaction stub verifies the orchestration, mutation boundary, and retry
// behavior without depending on an installed/running Postgres server.
function databaseFixture(data) {
  const events = [];
  let inserts = 0;
  const db = {
    transaction: async fn => {
      const trx = table => {
        let locking = false;
        const query = {
          select() { return query; },
          where() { return query; },
          orderBy() { return query; },
          forUpdate() { locking = true; return query; },
          innerJoin() { return query; },
          first: async () => data.league,
          insert: async rows => { inserts += 1; data.picks.push(...rows.map(row => ({ ...row, invalidated_at: null }))); },
          then(resolve, reject) {
            events.push(locking ? 'lock' : table);
            const rows = {
              memberships: data.members, picks: data.picks, teams: data.teams,
              sports_games: data.games, sports_team_tags: [], sports_game_tags: []
            }[table];
            return Promise.resolve(rows).then(resolve, reject);
          }
        };
        return query;
      };
      return fn(trx);
    }
  };
  return { db, events, insertCount: () => inserts };
}

test('dry-run creates no picks and live reruns skip already-filled players', async () => {
  const data = fixture();
  const { db, events, insertCount } = databaseFixture(data);
  const options = { leagueId: 6, week: 5, currentSeason: '2026' };
  const preview = await runMissingPicksJob(db, { ...options, dryRun: true });
  assert.equal(preview.wouldCreate, 4);
  assert.equal(preview.created, 0);
  assert.equal(insertCount(), 0);
  assert.ok(events.indexOf('lock') < events.indexOf('picks'));
  const result = await runMissingPicksJob(db, options);
  assert.equal(result.created, 4);
  assert.equal(insertCount(), 4);
  const repeat = await runMissingPicksJob(db, options);
  assert.equal(repeat.created, 0);
  assert.equal(insertCount(), 4);
});

test('requires an explicit finalized week with scheduled final-scored games', async () => {
  const options = { leagueId: 6, week: 5, currentSeason: '2026' };
  await assert.rejects(runMissingPicksJob(null, { leagueId: 6 }), /--week/);
  await assert.rejects(runMissingPicksJob(null, { leagueId: 0, week: 5 }), /--league-id/);
  const data = fixture();
  const { db } = databaseFixture(data);
  await assert.rejects(runMissingPicksJob(db, { ...options, week: 6 }), /earlier/);
  await assert.rejects(runMissingPicksJob(db, { ...options, currentSeason: '2027' }), /concluded/);
  data.games[0].away_team_score = null;
  await assert.rejects(runMissingPicksJob(db, options), /final scores/);
  data.games = data.games.filter(row => row.week !== 5);
  await assert.rejects(runMissingPicksJob(db, options), /No games/);
});

test('CLI accepts dry-run and both argument forms', () => {
  assert.deepEqual(parseArguments(['--league-id=6', '--week', '5', '--dry-run']), { leagueId: '6', week: '5', dryRun: true });
  assert.throws(() => parseArguments(['--week']), /Missing value/);
  assert.throws(() => parseArguments(['--wat']), /Unknown argument/);
});
