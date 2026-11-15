const emailValidator = require('email-validator');
const { assertDirective } = require('graphql');
const messageResolvers = require('./messages');
const { startAchievementEvaluationJob } = require('./render-one-off-jobs');
const { PickValidationError } = require('./pick-validation');

const PG_UNIQUE_VIOLATION = '23505';
const GQL_UNKNOWN_ERROR = 'ERR_UNKNOWN'
const GQL_UNIQUE_VIOLATION = 'ERR_DUPLICATE';
const GQL_INVALID_INPUT = 'ERR_INVALID_INPUT'

const resolvers = {
  Query: {
    async user(parent, { email }, { dataSources }, info) {
      try {
        const result = await dataSources.pg.getUserByEmail(email.toLowerCase());
        return result;
      } catch (err) {
        console.log(err.stack);
      }
    },
    async league(parent, { leagueID }, context, info) {
      let league = await context.dataSources.pg.getLeagueById(leagueID);
      if (typeof context.dataSources.pg.revealLeagueIfDue === 'function') {
        const reveal = await context.dataSources.pg.revealLeagueIfDue(league, process.env.CURRENT_SEASON);
        league = reveal.league;
        if (reveal.revealed) {
          queuePickLockedEvaluation(leagueID, reveal.week);
        }
      }

      const [users, teams, awards] = await Promise.all([
        context.dataSources.pg.getLeagueMembers(leagueID),
        context.dataSources.pg.getTeams(),
        context.dataSources.pg.getAchievementAwardsForLeague(leagueID)
      ]);
      let picks;
      const revealedWeek = effectiveLeagueWeek(league, 'revealed_week', 'REVEALED_WEEK', 0);
      if (league.season === process.env.CURRENT_SEASON) {
        picks = await context.dataSources.pg.getPicksForLeague(leagueID, false, revealedWeek);
      } else {
        picks = await context.dataSources.pg.getPicksForLeague(leagueID, true);
      }
      context.picks = picks;
      context.users = users;
      context.teams = teams;
      context.awards = awards;
      return leagueFromRow(league);
    },
    async leagues(parent, { userID }, { dataSources }, info) {
      try {
        let result;
        if (userID) {
          result = await dataSources.pg.getLeaguesForUser(userID);
        } else {
          result = await dataSources.pg.getAllLeagues();
        }
        return result.map(function(row) {
          return leagueFromRow(row);
        });
      } catch (err) {
        console.log(err.stack);
      }
    },
    messageTemplates: messageResolvers.messageTemplates,
    messageValues: messageResolvers.messageValues,
    async sportsTeams(parent, args, { dataSources }, info) {
      try {
        const result = await dataSources.pg.getTeams();
        return result.map(function(row) {
          return teamFromRow(row);
        });
      } catch (err) {
        console.log(err.stack);
      }
    },
    async sportsGames(parent, { season }, { dataSources }, info) {
      try {
        let [result, allTeams] = await Promise.all([
          dataSources.pg.getSportsGames(season ? season : process.env.CURRENT_SEASON),
          dataSources.pg.getTeams()
        ]);
        return gamesFromRows(result, allTeams);
      } catch (err) {
        console.log(err.stack);
      }
    },
    async currentPick(parent, {leagueID, userID}, { dataSources }, info) {
      try {
        const league = await dataSources.pg.getLeagueById(leagueID);
        const currentWeek = effectiveLeagueWeek(league, 'current_week', 'CURRENT_WEEK', 1);
        const result = await dataSources.pg.getCurrentPick(leagueID, userID, currentWeek);
        return result.map(function(row) {
          return pickFromRow(row);
        });
      } catch (err) {
        console.log(err.stack);
      }
    },
    async picksForUser(parent, {leagueID, userID}, { dataSources }, info) {
      try {
        const result = await dataSources.pg.getPicksForMember(userID, leagueID);
        return result.map(function(row) {
          return pickFromRow(row);
        });
      } catch (err) {
        console.log(err.stack);
      }
    },
    async currentSeason(parent, {league}) {
      return process.env.CURRENT_SEASON;
    }
  },
  Mutation: {
    submitMessage: messageResolvers.submitMessage,
    setMessageReaction: messageResolvers.setMessageReaction,
    async setFavoriteTeam(parent, { request }, { dataSources }) {
      const userID = Number(request.userID);
      const leagueID = Number(request.leagueID);
      const teamID = Number(request.teamID);
      if (![userID, leagueID, teamID].every(Number.isInteger) ||
          userID < 1 || leagueID < 1 || teamID < 1) {
        return favoriteTeamError('User, league, and team IDs must be positive integers.');
      }

      try {
        const [league, team, membership] = await Promise.all([
          dataSources.pg.getLeagueById(leagueID),
          dataSources.pg.getTeamById(teamID),
          dataSources.pg.getMembership(userID, leagueID)
        ]);
        if (!league) return favoriteTeamError('Fantasy league not found.');
        if (!membership) return favoriteTeamError('User is not an active member of this league.');
        if (membership.favorite_team_id !== null && membership.favorite_team_id !== undefined) {
          return favoriteTeamError('A favorite team has already been selected for this league.');
        }
        if (!team || team.sports_league !== league.sports_league) {
          return favoriteTeamError('Favorite team must belong to this league\'s sports league.');
        }

        const updated = await dataSources.pg.setMembershipFavoriteTeam(userID, leagueID, teamID, league.owner_id);
        if (!updated) return favoriteTeamError('A favorite team has already been selected for this league.');
        return { favoriteTeam: teamFromRow(team), errors: [] };
      } catch (err) {
        console.log(err.stack);
        return {
          favoriteTeam: null,
          errors: [{ code: GQL_UNKNOWN_ERROR, message: 'Failed to save favorite team. Please retry.' }]
        };
      }
    },
    async submitPick(parent, { request }, context, info) {
      try {
        const { userID, leagueID, teamIDs, week } = request;
        const rows = await context.dataSources.pg.submitPicks(userID, leagueID, teamIDs, week);
        return { pick: rows.map(pickFromRow) };
      } catch (err) {
        const invalidPick = err instanceof PickValidationError;
        if (!invalidPick) console.log(err.stack);
        return {
          pick: null,
          errors: [{
            code: invalidPick ? GQL_INVALID_INPUT : GQL_UNKNOWN_ERROR,
            message: invalidPick ? err.message : 'Storing the pick failed. Please retry.'
          }]
        };
      }
    },
    async invalidatePicks(parent, { request }, context, info) {
      const dataSources = context.dataSources;
      const { pickIDs } = request;

      // Validate input
      if (!pickIDs || !Array.isArray(pickIDs) || pickIDs.length === 0) {
        return {
          success: false,
          errors: [{
            code: GQL_INVALID_INPUT,
            message: 'Invalid pick IDs provided.'
          }]
        };
      }

      try {
        await dataSources.pg.invalidatePicks(pickIDs);
        return {
          success: true
        };
      } catch (err) {
        console.log(err.stack);
        return {
          success: false,
          errors: [{
            code: GQL_UNKNOWN_ERROR,
            message: 'Failed to clear picks. Please try again later.'
          }]
        };
      }
    }
  },
  SportsGame: {
    async result(game, args) {
      if (game.awayTeamScore === null || game.homeTeamScore === null) {
        return {
          complete: false
        };
      }
      return {
        complete: true,
        awayTeamScore: game.awayTeamScore,
        homeTeamScore: game.homeTeamScore
      };
    }
  },
  FantasyLeague: {
    async owner(league, args, { dataSources }, info) {
      try {
        const result = await dataSources.pg.getLeagueOwner(league.id, league.ownerID);
        return userFromRow(result);
      } catch (err) {
        console.log(err.stack);
      }
    },
    async users(league, args, context, info) {
      if (context.users) {
        return context.users.map(function(row) {
          return userFromRow(row);
        });
      } else {
        throw new Error('User list not found');
      }

    },
    async messageEligibleUsers(league, args, context) {
      const users = context.users || await context.dataSources.pg.getLeagueMembers(league.id);
      return users
        .filter(user => !user.limited)
        .map(userFromRow);
    },
    async picks(league, args, context, info) {
      if (context.picks) {
        return context.picks.map(function(row) {
          return pickFromRow(row);
        });
      } else {
        throw new Error('Pick list not found');
      }

    },
    async achievementAwards(league, args, { dataSources, awards }) {
      const rows = awards || await dataSources.pg.getAchievementAwardsForLeague(league.id);
      return rows.map(achievementAwardFromRow);
    },
    messages: messageResolvers.leagueMessages
  },
  MessageSelectionValue: {
    __resolveType: messageResolvers.resolveMessageSelectionValueType
  },
  Pick: {
    async user(pick, args, context, info) {
      if (context.users) {
        return userFromRow(context.users.find(user => user.user_id === pick.userID));
      } else {
        try {
          const result = await context.dataSources.pg.getLeagueMembers(pick.leagueID);
          return userFromRow(result.find(user => user.id === pick.userID));
        } catch (err) {
          console.log(err.stack);
        }
      }
    },
    async league(pick, args, { dataSources }, info) {
      try {
        const result = await dataSources.pg.getLeagueById(pick.leagueID);
        return leagueFromRow(result);
      } catch (err) {
        console.log(err.stack);
      }
    },
    async team(pick, args, context, info) {
      if (pick.teamID === -1) {
        return {
          id: 'bye',
          name: 'BYE',
          shortName: 'BYE',
          sportsLeague: 'NFL'
        };
      }
      if (context.teams) {
        return teamFromRow(context.teams.find(row => row.id === pick.teamID));
      } else {
        try {
          const result = await context.dataSources.pg.getTeams();
          return teamFromRow(result.find(row => row.id === pick.teamID));
        } catch (err) {
          console.log(err.stack);
        }
      }
    },
  },
  AchievementAward: {
    async user(award, args, context) {
      if (context.users) {
        return userFromRow(context.users.find(user => String(user.user_id) === String(award.userID)));
      }
      const users = await context.dataSources.pg.getLeagueMembers(award.leagueID);
      return userFromRow(users.find(user => String(user.user_id) === String(award.userID)));
    },
    achievement(award) {
      return award.achievement;
    }
  },
  User: {
    async fantasyLeagues(user, args, { dataSources }, info) {
      try {
        const result = await dataSources.pg.getLeaguesForUser(user.id);
        return result.map(function(row) {
          return leagueFromRow(row);
        });
      } catch (err) {
        console.log(err.stack);
      }
    },

    async displayName(user, { leagueID }, { dataSources }, info) {

      // Don't bother with db query if we already have the data
      if (user.displayName) {
        return user.displayName;
      }

      try {
        const result = await dataSources.pg.getUserDisplayNameForLeague(user.id, leagueID);
        return result.display_name;
      } catch (err) {
        console.log(err.stack);
      }
    },

    async favoriteTeam(user, { leagueID }, { dataSources }) {
      try {
        const favoriteTeamID = String(user.membershipLeagueID) === String(leagueID)
          ? user.favoriteTeamID
          : (await dataSources.pg.getMembership(user.id, leagueID))?.favorite_team_id;
        if (favoriteTeamID === null || favoriteTeamID === undefined) return null;
        const team = await dataSources.pg.getTeamById(favoriteTeamID);
        return team ? teamFromRow(team) : null;
      } catch (err) {
        console.log(err.stack);
      }
    },
  }
};

function favoriteTeamError(message) {
  return {
    favoriteTeam: null,
    errors: [{ code: GQL_INVALID_INPUT, message }]
  };
}

function pickFromRow(row) {
  return {
    id: row.id,
    week: row.week,
    isInvalidated: !(row.invalidated_at === null),

    // Not schema fields, but used by subresolvers
    userID: row.user_id,
    leagueID: row.league_id,
    teamID: row.team_id
  }
}

function achievementAwardFromRow(row) {
  return {
    id: row.award_id,
    week: row.week,
    awardedAt: new Date(row.awarded_at).toISOString(),
    userID: row.user_id,
    leagueID: row.league_id,
    achievement: {
      id: row.achievement_id,
      key: row.achievement_key,
      name: row.achievement_name,
      description: row.achievement_description,
      iconId: row.achievement_icon_id
    }
  };
}

function userFromRow(row) {
  return {
    id: row.user_id,
    email: row.email,
    limited: Boolean(row.limited),
    displayName: row.display_name,

    // Not schema fields, but used by the league-scoped favoriteTeam resolver.
    favoriteTeamID: row.favorite_team_id,
    membershipLeagueID: row.league_id
  }
}

function leagueFromRow(row) {
  return {
    // Sometimes the row is a MEMBERSHIP JOIN,
    // not a LEAGUE
    id: (row.league_id ? row.league_id : row.id),
    name: row.name,
    gameMode: row.game_mode,
    season: row.season,
    currentWeek: effectiveLeagueWeek(row, 'current_week', 'CURRENT_WEEK', 1),
    revealedWeek: effectiveLeagueWeek(row, 'revealed_week', 'REVEALED_WEEK', 0),

    // Not schema fields, but used by subresolvers
    ownerID: row.owner_id
  };
}

function effectiveLeagueWeek(league, column, environmentVariable, fallback) {
  if (league?.[column] === null || league?.[column] === undefined || league?.[column] === '') {
    const environmentWeek = Number(process.env[environmentVariable]);
    return Number.isInteger(environmentWeek) ? environmentWeek : fallback;
  }
  const leagueWeek = Number(league?.[column]);
  if (Number.isInteger(leagueWeek)) return leagueWeek;
  const environmentWeek = Number(process.env[environmentVariable]);
  return Number.isInteger(environmentWeek) ? environmentWeek : fallback;
}

function queuePickLockedEvaluation(leagueID, week) {
  Promise.resolve()
    .then(() => startAchievementEvaluationJob('pick-locked', Number(leagueID), Number(week)))
    .catch(error => console.error(`Failed to start pick-locked achievement evaluation for league ${leagueID}, week ${week}:`, error));
}

function teamFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    shortName: row.short_name,
    sportsLeague: row.sports_league
  };
}

function gamesFromRows(rows, allTeams) {
  let games = [];

  for (const row of rows) {
    const awayTeam = allTeams.find(team => row.away_team_short_name === team.short_name);
    const homeTeam = allTeams.find(team => row.home_team_short_name === team.short_name);

    games.push({
      id: row.id,
      sportsLeague: row.sports_league,
      startsAt: new Date(row.start_time).toISOString(),
      week: row.week,
      awayTeam: teamFromRow(awayTeam),
      homeTeam: teamFromRow(homeTeam),

      // Not schema fields, but used by subresolvers
      awayTeamScore: row.away_team_score,
      homeTeamScore: row.home_team_score
    });
  }

  return games;
}

exports.resolvers = resolvers;
exports.effectiveLeagueWeek = effectiveLeagueWeek;
exports.queuePickLockedEvaluation = queuePickLockedEvaluation;
