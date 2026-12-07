#!/bin/bash
# Prune old campaign run dirs (disk hygiene).
#
# campaigns/runs/ accumulates every run's events.jsonl, per-actor logs and
# the shots/ screenshot quota. This helper keeps it bounded:
#   - keeps the newest KEEP_RECENT run dirs always,
#   - keeps any dir modified in the last KEEP_DAYS days,
#   - in the kept dirs, removes screenshots older than SHOT_DAYS,
#   - never touches a dir modified in the last ACTIVE_HOURS (a running
#     campaign), regardless of anything else.
#
# Run dirs older than the keep rules are REMOVED ENTIRELY (they contain
# random passwords; the committed artifacts are summary.txt/meta.txt when
# you choose to keep them - commit those before pruning).
#
# Usage: bash setup/prune-campaign-runs.sh [--dry-run]
# Env:   CAMPAIGNS_DIR (default <repo>/campaigns/runs)
#        KEEP_RECENT (default 15) KEEP_DAYS (default 14)
#        SHOT_DAYS (default 3) ACTIVE_HOURS (default 12)

set -u
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
RUNS="${CAMPAIGNS_DIR:-$REPO/campaigns/runs}"
KEEP_RECENT=${KEEP_RECENT:-15}
KEEP_DAYS=${KEEP_DAYS:-14}
SHOT_DAYS=${SHOT_DAYS:-3}
ACTIVE_HOURS=${ACTIVE_HOURS:-12}
DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

[ -d "$RUNS" ] || { echo "no runs dir at $RUNS"; exit 0; }

NOW=$(date +%s)
removed=0
kept=0

# Newest first; the first KEEP_RECENT dirs are always kept.
i=0
for d in $(ls -1dt "$RUNS"/*/ 2>/dev/null); do
    i=$((i + 1))
    [ "$i" -le "$KEEP_RECENT" ] && kept=$((kept + 1)) && continue

    MTIME=$(stat -c %Y "$d")
    AGE_DAYS=$(( (NOW - MTIME) / 86400 ))
    ACTIVE_AGE=$(( NOW - ACTIVE_HOURS * 3600 ))
    if [ "$MTIME" -gt "$ACTIVE_AGE" ]; then
        echo "skip (recently active): $d"
        kept=$((kept + 1))
        continue
    fi
    if [ "$AGE_DAYS" -lt "$KEEP_DAYS" ]; then
        kept=$((kept + 1))
        continue
    fi
    if [ "$DRY_RUN" = "1" ]; then
        echo "would remove: $d (${AGE_DAYS}d old)"
    else
        echo "removing: $d (${AGE_DAYS}d old)"
        rm -rf "$d"
    fi
    removed=$((removed + 1))
done

# Screenshot pruning inside kept dirs (shots are the disk hogs).
shots_removed=0
for d in $(ls -1dt "$RUNS"/*/ 2>/dev/null); do
    [ -d "$d/shots" ] || continue
    MTIME=$(stat -c %Y "$d")
    ACTIVE_AGE=$(( NOW - ACTIVE_HOURS * 3600 ))
    [ "$MTIME" -gt "$ACTIVE_AGE" ] && continue
    if [ "$DRY_RUN" = "1" ]; then
        n=$(find "$d/shots" -type f -mmin +$((SHOT_DAYS * 1440)) | wc -l)
        echo "would prune $n old screenshots in: $d"
    else
        find "$d/shots" -type f -mmin +$((SHOT_DAYS * 1440)) -delete
    fi
done

echo "done: kept=$kept pruned=$removed${DRY_RUN:+ (dry run)}"
