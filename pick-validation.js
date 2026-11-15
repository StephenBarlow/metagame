'use strict';

const BYE = '-1';
const BYE_ROW_LIMIT = 4;
const FINAL_WEEK = 18;

class PickValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PickValidationError';
  }
}

// Called after acquiring the membership lock, using fresh transactional reads.
function validatePickTwoPick({ teamIDs, week }, { teams, games, picks, now = new Date() }) {
  if (!Array.isArray(teamIDs) || teamIDs.length !== 2) {
    throw new PickValidationError('Must select exactly two teams');
  }
  const submitted = teamIDs.map(String);
  if (submitted[0] === submitted[1] && submitted[0] !== BYE) {
    throw new PickValidationError('Must select two different teams (unless BYE)');
  }
  if (submitted[0] !== submitted[1] && submitted.includes(BYE)) {
    throw new PickValidationError("Can't select one team and BYE");
  }

  const pickedGames = submitted.filter(id => id !== BYE).map(id => {
    const team = teams.find(row => String(row.id) === id);
    if (!team) throw new PickValidationError('Selected team not found.');
    const game = games.find(row => [row.away_team_short_name, row.home_team_short_name].includes(team.short_name));
    if (!game) {
      throw new PickValidationError(`Team ${team.short_name} does not appear to have a game during the selected week! If this is incorrect, please email commissioner to make your pick.`);
    }
    return game;
  });
  if (pickedGames.length && pickedGames[0].id === pickedGames[1].id && week < FINAL_WEEK) {
    throw new PickValidationError(`Can't select two teams playing each other (except in week ${FINAL_WEEK}).`);
  }
  if (pickedGames.some(game => new Date(game.start_time) < now)) {
    throw new PickValidationError('At least one selected game appears to have already started! If this is incorrect, please email commissioner to make your pick.');
  }

  const thisWeek = picks.filter(pick => Number(pick.week) === Number(week));
  const existing = thisWeek.map(pick => String(pick.team_id)).sort();
  const sortedSubmission = [...submitted].sort();
  if (existing.length === sortedSubmission.length && existing.every((id, index) => id === sortedSubmission[index])) {
    throw new PickValidationError('The submitted pick matches your existing pick.');
  }

  const otherWeeks = picks.filter(pick => Number(pick.week) !== Number(week));
  if (submitted.includes(BYE)) {
    if (otherWeeks.filter(pick => String(pick.team_id) === BYE).length >= BYE_ROW_LIMIT) {
      throw new PickValidationError('You have already used all byes this season!');
    }
  } else if (otherWeeks.some(pick => submitted.includes(String(pick.team_id)))) {
    throw new PickValidationError('You have already picked at least one of these teams! If this is incorrect, please email commissioner to make your pick.');
  }

  for (const pick of thisWeek) {
    if (String(pick.team_id) === BYE) continue;
    const team = teams.find(row => String(row.id) === String(pick.team_id));
    const game = games.find(row => [row.away_team_short_name, row.home_team_short_name].includes(team?.short_name));
    if (game && new Date(game.start_time) < now) {
      throw new PickValidationError('At least one team from your PREVIOUS submission has already started their game. If this is incorrect, please email commissioner to make your pick.');
    }
  }
}

module.exports = { PickValidationError, validatePickTwoPick };
