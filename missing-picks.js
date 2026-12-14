'use strict';

const { randomInt } = require('node:crypto');
const { buildEvaluationContext } = require('./achievements/context');
const { integerOrFallback, loadEvaluationData } = require('./achievements/engine');
const { calculatePickTwoResult } = require('./achievements/scoring');
const { validatePickTwoPick } = require('./pick-validation');

function planMissingPicks(context, chooseIndex = randomInt) {
  const standings = context.members.map(member => {
    let score = 0;
    for (let week = 1; week < context.week; week += 1) {
      const pick = context.getWeekPick(member.user_id, week);
      if (!pick.picks.length) continue;
      const result = context.getWeekResult(member.user_id, week);
      if (!result.complete || !Number.isFinite(result.score)) {
        throw new Error(`Cannot calculate standings: user ${member.user_id} has an incomplete or malformed pick in week ${week}.`);
      }
      score += result.score;
    }
    return { ...member, score };
  });
  const first = Math.max(0, ...standings.map(row => row.score));
  const last = standings.length ? Math.min(...standings.map(row => row.score)) : 0;
  const games = context.gamesByWeek.get(context.week) || [];
  return standings.map(member => {
    const base = { userId: member.user_id, displayName: member.display_name, score: member.score };
    const existing = context.getWeekPick(member.user_id, context.week);
    // Never overwrite even a partial pick: report it for manual attention.
    if (existing.picks.length) return { ...base, action: 'skip', reason: 'Existing active pick rows.', existingRows: existing.picks.length };
    const picks = context.picks.filter(row => String(row.user_id) === String(member.user_id) && row.invalidated_at === null);
    const byeRows = picks.filter(row => Number(row.team_id) === -1).length;
    const byesRemaining = Math.max(0, Math.floor((4 - byeRows) / 2));
    if (byesRemaining) return { ...base, action: 'bye', teamIds: [-1, -1], teams: ['BYE', 'BYE'], byesRemaining, outcome: 'bye', points: 0 };
    const distanceFromFirst = first - member.score;
    const distanceFromLast = member.score - last;
    const details = { ...base, byesRemaining, distanceFromFirst, distanceFromLast };
    if (distanceFromFirst === distanceFromLast) {
      return { ...details, action: 'skip', reason: 'Equally close to first and last place; no tie-breaker specified.' };
    }
    const desired = distanceFromFirst < distanceFromLast ? 'split' : 'points';
    const used = new Set(picks.map(row => String(row.team_id)));
    const choices = [...context.teamsById.values()].filter(team => Number(team.id) !== -1 && !used.has(String(team.id)))
      .flatMap(team => {
        const game = context.gameByWeekAndTeam.get(`${context.week}:${team.short_name}`);
        return game ? [{ team, game }] : [];
      });
    const candidates = [];
    for (let a = 0; a < choices.length; a += 1) {
      for (let b = a + 1; b < choices.length; b += 1) {
        const pair = [choices[a], choices[b]];
        if (context.week < 18 && String(pair[0].game.id) === String(pair[1].game.id)) continue;
        const result = calculatePickTwoResult({
          picks: pair.map(row => ({ team_id: row.team.id })), teams: pair.map(row => row.team),
          games: pair.map(row => row.game), isBye: false
        });
        if (result.complete && (desired === 'split' ? result.outcome === 'split' : result.score > 0)) {
          candidates.push({ teamIds: pair.map(row => row.team.id), teams: pair.map(row => row.team.short_name), outcome: result.outcome, points: result.score });
        }
      }
    }
    if (!candidates.length) return { ...details, desired, action: 'skip', reason: 'No available legal pair produces the required result.', candidatePairs: 0 };
    return { ...details, desired, action: 'teams', candidatePairs: candidates.length, ...candidates[chooseIndex(candidates.length)] };
  });
}

async function runMissingPicksJob(db, options) {
  const leagueId = Number(options.leagueId);
  const week = Number(options.week);
  if (!Number.isInteger(leagueId) || leagueId < 1) throw new Error('--league-id must be a positive integer.');
  if (!Number.isInteger(week) || week < 1) throw new Error('--week must be a positive integer.');
  return db.transaction(async trx => {
    const league = await trx('fantasy_leagues').where({ id: leagueId }).first();
    if (!league || league.game_mode !== 'PICK_TWO') throw new Error('A Pick Two league is required.');
    const currentSeason = String(options.currentSeason ?? process.env.CURRENT_SEASON ?? '');
    if (currentSeason && String(league.season) !== currentSeason) throw new Error('Cannot backfill a concluded league.');
    const currentWeek = integerOrFallback(league.current_week, integerOrFallback(options.currentWeek ?? process.env.CURRENT_WEEK, 1));
    if (week >= currentWeek) throw new Error('The target week must be earlier than the effective current week.');

    // Same stable locks as API submissions. Lock in a fixed order, then read
    // picks so retries/concurrent jobs cannot fill the same missing pick twice.
    await trx('memberships').select('id').where({ league_id: leagueId, revoked_at: null }).orderBy('id').forUpdate();
    const context = buildEvaluationContext(await loadEvaluationData(trx, league, week));
    const games = context.gamesByWeek.get(week) || [];
    if (!games.length) throw new Error(`No games are scheduled for week ${week}.`);
    if (games.some(game => !Number.isFinite(new Date(game.start_time).getTime()) ||
      new Date(game.start_time) > new Date() || game.away_team_score == null || game.home_team_score == null)) {
      throw new Error('All target-week games must have started and have final scores entered.');
    }
    const players = planMissingPicks(context);
    const proposed = players.filter(row => row.action !== 'skip');
    for (const player of proposed) {
      const picks = context.picks.filter(row => String(row.user_id) === String(player.userId) && row.invalidated_at === null);
      // This administrative backfill intentionally bypasses only kickoff-time
      // restrictions; team reuse, bye allowance, and pair rules still apply.
      validatePickTwoPick({ teamIDs: player.teamIds, week }, { teams: context.teams, games, picks, now: new Date(0) });
      if (!options.dryRun) {
        await trx('picks').insert(player.teamIds.map(teamId => ({ league_id: leagueId, user_id: player.userId, team_id: teamId, week })));
      }
    }
    return {
      leagueId, leagueName: league.name, week, standingsThroughWeek: week - 1,
      dryRun: Boolean(options.dryRun), activePlayers: players.length,
      missingPlayers: players.filter(row => !row.existingRows).length,
      wouldCreate: options.dryRun ? proposed.length : 0,
      created: options.dryRun ? 0 : proposed.length,
      byes: proposed.filter(row => row.action === 'bye').length,
      teamPairs: proposed.filter(row => row.action === 'teams').length,
      skipped: players.filter(row => row.action === 'skip').length,
      players
    };
  });
}

module.exports = { planMissingPicks, runMissingPicksJob };
