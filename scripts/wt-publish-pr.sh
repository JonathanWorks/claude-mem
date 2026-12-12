#!/usr/bin/env bash
# wt pre-remove hook (brw-1e19bg): publish the worktree's branch through a PR
# into `pwm` and merge it bound to the local HEAD sha. Fails closed: any push,
# gh or ambiguity error exits non-zero with the underlying message.
#
# wt runs pre-remove with cwd = the worktree being removed, so the branch and
# sha come from git here (no args, no stdin: wt's runner mis-evaluates hook
# commands that carry arguments, and a stdin read blocks on a tty).
#
# Why content-only detection: wt sets WT_HOOK_CONTEXT=1 on every hook subprocess,
# so the hook cannot tell an agent session from a human one by env, and neither PR
# history nor ancestry proves work is still in origin/pwm (a merged PR can be
# reverted afterwards). The one "nothing to publish" decision is content: merging
# HEAD into origin/pwm changes nothing. Worktrunk core (push_to_origin, agent
# sessions) squash-merges its own PR and deletes the remote branch; the old hook
# then re-pushed the unsquashed head and opened a duplicate PR (#25/#26, #27/#28,
# #29/#30). A branch that was merged before but whose content is absent now is
# never republished automatically: the hook stops and names the PRs.
#
# Why origin/pwm, never local pwm: a human `wt merge` fast-forwards local pwm to
# the branch before pre-remove runs, so local pwm always "contains" the work.
#
# Why no --delete-branch on the gh merge: gh then checks out the base branch
# locally, which fails beside a sibling worktree and would turn a landed merge
# into a false abort. The remote branch is deleted with `git push --delete`.
#
# Known limits (Jonathan accepted both, 2026-12-12; both fail safe):
# - A branch commit that sits on origin/pwm's first-parent line (fast-forwarded
#   there) and was later reverted on pwm reads as "already in origin/pwm" and
#   exits 0. The commit stays in pwm history, so nothing is lost; treating it as
#   absent would also stop the normal local-merge, push, remove path.
# - A branch stacked on a parent that landed with --merge, where pwm later edited
#   the parent's lines, can stop with "reconcile origin/pwm into the branch
#   first" although a plain merge would be clean. Reconciling, then removing,
#   publishes it.
set -euo pipefail

REPO="JonathanWorks/claude-mem"
BASE="pwm"
REMOTE="origin"
RETRY_DELAY="${WT_PUBLISH_RETRY_DELAY:-2}"
RETRY_ATTEMPTS=3

die() {
    echo "wt-publish-pr: $*" >&2
    exit 1
}

command -v jq >/dev/null || die "jq is required; install it (brew install jq) and run wt remove again"

SHA=$(git rev-parse HEAD)

git fetch "$REMOTE" "$BASE" || die "cannot fetch $REMOTE/$BASE"

# 1. Content present in origin/pwm: the only "nothing to publish" decision. This runs
# before the detached-HEAD and on-pwm refusals: wt runs pre-remove before its own
# detached-HEAD handling, and a worktree with nothing to publish must stay removable.
#
# Presence is measured from pwm's own first-parent line, never from shared history. The
# plain merge base of HEAD and origin/pwm can be a commit whose content pwm later reverted
# (a --merge PR merged then reverted); against that base the revert is invisible and
# reverted content reads as present. FIRST_PARENT is the newest commit on pwm's first-parent
# line that HEAD contains: what pwm held when this work last agreed with it. Merging HEAD
# into origin/pwm over that base yields origin/pwm's own tree exactly when HEAD adds nothing
# pwm lacks. merge-tree exits 1 on conflict; presence then cannot be decided, which is an
# error.
PWM_LINE=$(git rev-list --first-parent "$REMOTE/$BASE") || die "cannot list the first-parent history of $REMOTE/$BASE"
FIRST_PARENT=""
while IFS= read -r candidate; do
    if git merge-base --is-ancestor "$candidate" HEAD; then
        FIRST_PARENT=$candidate
        break
    fi
done <<EOF_LINE
$PWM_LINE
EOF_LINE
[ -n "$FIRST_PARENT" ] \
    || die "HEAD shares no commit with the first-parent history of $REMOTE/$BASE, so its content cannot be shown present or absent"
if ! MERGED_TREE=$(git merge-tree --write-tree --merge-base="$FIRST_PARENT" "$REMOTE/$BASE" HEAD); then
    die "merging HEAD into $REMOTE/$BASE conflicts or fails, so its content cannot be shown present or absent; reconcile $REMOTE/$BASE into the branch first"
fi
if [ "$(printf '%s\n' "$MERGED_TREE" | head -n 1)" = "$(git rev-parse "$REMOTE/$BASE^{tree}")" ]; then
    echo "already in $REMOTE/$BASE; nothing to publish"
    exit 0
fi

BRANCH=$(git symbolic-ref --short -q HEAD) || die "detached HEAD; check out a branch before removing the worktree"
[ "$BRANCH" != "$BASE" ] || die "refusing to publish $BASE into itself"

# 2. Content absent and the branch was merged before: it was reverted or changed in
# origin/pwm afterwards. Never republish automatically; a person decides.
MERGED_JSON=$(gh pr list -R "$REPO" --head "$BRANCH" --base "$BASE" --state merged \
    --json number,mergeCommit) || die "gh pr list (merged) failed"
# Parse outside any `if` test so a gh or jq failure cannot read as "no merged PRs".
printf '%s' "$MERGED_JSON" | jq -e 'type == "array"' >/dev/null \
    || die "gh pr list (merged) did not return a JSON array: $MERGED_JSON"
MERGED_COUNT=$(printf '%s' "$MERGED_JSON" | jq 'length') || die "cannot count merged PRs in: $MERGED_JSON"
case "$MERGED_COUNT" in
    '' | *[!0-9]*) die "merged PR count is not an integer: $MERGED_COUNT" ;;
esac
if [ "$MERGED_COUNT" -gt 0 ]; then
    {
        echo "wt-publish-pr: $BRANCH was merged into $BASE before, but its content is not in $REMOTE/$BASE now:"
        printf '%s' "$MERGED_JSON" | jq -r '.[] | "  PR #\(.number) (merge commit \(.mergeCommit.oid // "none"))"'
        echo "It was reverted or changed afterwards. Not republishing it automatically."
        echo "Next step: start a fresh branch for the work and open a deliberate PR."
    } >&2
    exit 1
fi

# 3. Never merged: push guard: never force, refuse a remote head that is not an ancestor of HEAD.
REMOTE_SHA=$(git ls-remote "$REMOTE" "refs/heads/$BRANCH" | cut -f1) \
    || die "cannot read $REMOTE/$BRANCH"
if [ "$REMOTE_SHA" != "$SHA" ]; then
    if [ -n "$REMOTE_SHA" ]; then
        git fetch "$REMOTE" "$REMOTE_SHA" || die "cannot fetch remote head $REMOTE_SHA of $BRANCH"
        if ! git merge-base --is-ancestor "$REMOTE_SHA" HEAD; then
            {
                echo "wt-publish-pr: $REMOTE/$BRANCH is at $REMOTE_SHA, not an ancestor of local HEAD $SHA."
                echo "Local commits the remote lacks:"
                git log --oneline "$REMOTE_SHA..HEAD"
                echo "Remote commits local lacks:"
                git log --oneline "HEAD..$REMOTE_SHA"
                echo "Refusing to publish a different head or force-push; reconcile the branch first."
            } >&2
            exit 1
        fi
    fi
    git push -u "$REMOTE" "$BRANCH:$BRANCH" || die "git push of $BRANCH failed"
fi

# 4. Find or create the PR, requiring its head to be exactly the local sha.
open_prs() {
    gh pr list -R "$REPO" --head "$BRANCH" --base "$BASE" --state open \
        --json number,headRefOid || die "gh pr list (open) failed"
}

OPEN_JSON=$(open_prs)
OPEN_COUNT=$(printf '%s' "$OPEN_JSON" | jq 'length')
[ "$OPEN_COUNT" -le 1 ] || die "$OPEN_COUNT open PRs for $BRANCH into $BASE; close the extras and retry"

if [ "$OPEN_COUNT" -eq 1 ]; then
    attempt=1
    while :; do
        PR_HEAD=$(printf '%s' "$OPEN_JSON" | jq -r '.[0].headRefOid')
        [ "$PR_HEAD" != "$SHA" ] || break
        [ "$attempt" -lt "$RETRY_ATTEMPTS" ] \
            || die "open PR head $PR_HEAD does not match local HEAD $SHA; not merging"
        sleep "$RETRY_DELAY"
        OPEN_JSON=$(open_prs)
        attempt=$((attempt + 1))
    done
    PR_NUM=$(printf '%s' "$OPEN_JSON" | jq -r '.[0].number')
else
    PR_URL=$(gh pr create -R "$REPO" --base "$BASE" --head "$BRANCH" \
        --title "$(git log -1 --format=%s)" \
        --body "Merged locally via worktrunk with pre-merge gates.") \
        || die "gh pr create failed"
    PR_NUM=${PR_URL##*/}
    case "$PR_NUM" in
        '' | *[!0-9]*) die "gh pr create did not return a PR URL ending in a number: $PR_URL" ;;
    esac
fi

# 5. Merge bound to the gated head.
gh pr merge "$PR_NUM" -R "$REPO" --merge --match-head-commit "$SHA" \
    || die "merge of PR #$PR_NUM failed"
echo "merged PR #$PR_NUM at $SHA"

# The merge has landed; a failed branch cleanup must not fail the removal.
if ! git push "$REMOTE" --delete "$BRANCH"; then
    echo "wt-publish-pr: warning: PR #$PR_NUM merged but deleting $REMOTE/$BRANCH failed" >&2
fi
