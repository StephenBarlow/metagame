# Backfill missing picks

Preview a completed week's missing picks:

```sh
bun run picks:backfill -- --league-id 6 --week 14 --dry-run
```

Remove `--dry-run` to insert the proposed picks. Random team pairs are selected
again on each run, so a live run may choose different pairs from the preview.
Output is JSON with summary counts and each active player's action, selected
teams, outcome, points, and any reason for skipping. Counts refer to players,
not individual team rows. Each inserted pick consists of two rows.

The target week is required, must be before the effective current week, and must
have scheduled games that have started and have final scores entered. Concluded
leagues are rejected. Only current active members are considered.

Any active target-week pick rows cause that player to be skipped, including
partial picks. Invalidated rows do not count as a current submission. Players
with at least one of their two season byes remaining receive a bye first.
Otherwise, point distances from the top and bottom scores determine the result:

- Closer to first: randomly select a legal pair producing a split.
- Closer to last: randomly select a legal pair producing **positive points**
  (double-win or double-loss under the existing scoring rules).
- Equidistant: skip and report that no tie-breaker was specified.

Standings use scores through the week **before** the target week, across active
members, and remain fixed for the whole run. Missing prior picks contribute zero;
existing prior picks with incomplete scores or malformed row counts stop the
run so standings are not calculated incorrectly. Team and bye availability
includes every active pick in other weeks, including future reservations. Teams
must play in the target week; both sides of one game are disallowed before week
18. The random choice is uniform across all eligible unordered pairs. If no pair
qualifies, that player is skipped with an explanation.

The job locks active membership rows in ID order before reading picks, using the
same locks as API submissions. Inserts happen in one transaction, and retries
skip picks already filled. It never invalidates or replaces picks. This is an
administrative exception to the normal kickoff deadline; timestamps reflect when
the backfill actually ran. It does not run or revoke badge awards. Run the normal
week-finalized badge reconciliation afterward if desired (and manual drought
badges afterward). Schedule/score corrections and admin pick editing should be
finished before running it. The API's in-memory pick cache expires within about
a minute after an external job writes picks.
