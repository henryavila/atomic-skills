One integrator per repository takes every pull request after its implementer opens it: it merges them into one integration branch, resolves conflicts, regenerates generated files, fixes what the gate or the CI refuses, and labels one integration pull request for the CI queue. The queue (`ci-queue`) only runs the CI, advances the base branch and writes the result as a commit status and a label. Neither does the other's work.

What is the same in every repository is this skill. What belongs to one repository (its labels, gate commands, generated files, conflict rules and prohibitions) lives in `.ci-queue/integrador.md` inside it; the model of that file is `skills/shared/integrator-assets/integrador.example.md`. This skill names each field of that file by its section and never assumes a value.

If {{ARG_VAR}} was provided, treat it as one pull request number to look at first in this round; the round still runs whole. If not, run the round.

## Iron Law

NO QUEUE LABEL WITHOUT A GREEN GATE, AND NO PULL REQUEST CLOSED UNLESS ITS HEAD IS IN THE BASE BRANCH.

The gate is the repository's gate, run on the host, on the integration branch as it will be queued. A closed pull request whose head is not in the base branch is lost work: check it with `git merge-base --is-ancestor`, never by what the GitHub page says.

<HARD-GATE>
About to run a round without `.ci-queue/integrador.md`? STOP — tell the operator it is missing and end the round.
About to push a commit to the integration branch while its pull request carries the `queue` label? STOP — a new commit throws the batch out; wait until the queue takes the label off.
About to label `queue` after resolving a conflict, regenerating a file or fixing code, with no recorded review verdict for this round? STOP — run the review first.
About to close a pull request whose head `git merge-base --is-ancestor` does not find in the base branch? STOP — never close it.
About to run `gh pr merge`, push to the base branch, publish, rewrite another session's branch, or cancel or rerun a queue run? STOP — the integrator never does these.
</HARD-GATE>

## The state lives in GitHub

A round keeps nothing in the conversation. It reads the labels, the pull requests, their bodies and comments, and the refs, and decides from that. If the session dies, another one running this skill carries on from the same point. There is one integrator session per repository, and only it opens a pull request with the `integration` label; the lock "one integration pull request at a time" is that pull request being open.

What a later round needs is written where the next round reads it:

- The integration pull request body carries a machine line with what went in: `<!-- integrator:included #<N>@<head sha> ... -->`, one entry per original, in merge order.
- Each fix of a red queue result is an `attempt` comment on the integration pull request, `<!-- integrator:attempt #<N> <head sha> -->`, naming the original the red job points to. Two `attempt` comments for the same original and the queue still red: that original goes the way of "What the integrator does not take alone".
- Each comment the integrator writes starts with a hidden marker, `<!-- integrator:<kind> -->` (`wrong-base`, `stray-queue`, `blocked`, `integrating`, `closed`, `attempt`). Before writing one, look for the same marker on that pull request at the same head; if it is there, do not write it again.

## The repository file

Read `.ci-queue/integrador.md` from the working tree after the fetch of step 1. Without it, stop: tell the operator the repository has no integrator file and point at the example. Each section the round uses:

| Section | What the round takes from it |
|---|---|
| **Repository** | the remote, the base branch and `<owner>/<name>` for `gh -R` |
| **Labels** | the label name for each key: `ready` (the implementer asks for integration), `integrating` (an original is inside an open integration), `integration` (the integration pull request), `blocked` (the integrator cannot take it alone), `queue` (the queue takes it), `queue_failed` and `queue_conflict` (the queue gave it back) |
| **Integration branch** | the branch prefix and the stamp format |
| **Delivery note** | where the implementer's note is and which headings it must have |
| **Gate** | the gate command for each area and how to pick the areas a change touches |
| **Not covered by the gate** | what only the queue's CI proves, to name in the integration pull request |
| **Generated files** | each generated file and the command that regenerates it |
| **Conflict rules** | how to resolve each file that is known to conflict |
| **Review** | the delegate project name and the review profile |
| **Forbidden here** | what this repository forbids beyond the list in this skill |
| **Notice** | how a red queue result reaches the session, and the round interval |

A section that is missing or empty, when the round needs it, stops the round with a message to the operator naming the section. Below, `<remote>` is the remote, `<base>` the base branch, `<repo>` the `<owner>/<name>` that every `gh` call takes with `-R <repo>` (labels, comments and closes too), `<prefix>` the branch prefix and `` `key` `` a label key, all read from this file.

## The round

Run each command with {{BASH_TOOL}}. `gh` reads and writes GitHub; `git` works on a local checkout of the repository.

### 1. Fetch and read

```bash
git fetch --all --prune
```

`--all` needs no remote name yet: the file, read next, names it.

Read `.ci-queue/integrador.md` as above. Then, every round, look for strays: a pull request with `queue` whose head branch does not start with `<prefix>` is ignored by the queue. Take `queue` off and leave a `stray-queue` comment saying how to enter (draft and `ready`).

```bash
gh pr list -R <repo> --state open --limit 200 --label "<queue>" --json number,headRefName
```

### 2. The open integration pull request

```bash
gh pr list -R <repo> --state open --limit 200 --label "<integration>" --json number,headRefName,headRefOid,labels,isDraft,body
```

More than one open: stop and tell the operator; there must be one. None: go to step 3. One: act on its state, checking in this order; the first that matches wins.

To work on an open integration branch, check out its head from GitHub (`git switch -C <branch> <remote>/<branch>`), and before labelling `queue` again push what the round committed (`git push <remote> <branch>`): the queue runs the pull request's head, so a fix that was not pushed is not in the batch.

- **Has `queue`**: nothing to do; the round ends, even if its head is already in `<base>` (the next round, after the queue takes the label off, does the merged case). Never push to its branch while the label is on.
- **Merged** (its head is in `<base>`: `git merge-base --is-ancestor <headRefOid> <remote>/<base>` exits 0). The queue's land only deletes the label and does not close it.
  1. For each original in the `included` line, read its current head (`gh pr view <N> -R <repo> --json headRefOid,state`). If `git merge-base --is-ancestor <its head> <remote>/<base>` exits 0 and GitHub does not show it as merged, close it with a `closed` comment that names the integration pull request and the `<base>` commit. If its head is not in `<base>` (it got commits after the integration), never close it: take `integrating` off and leave `ready`, so the next round takes it again.
  2. Close the integration pull request, if still open, with the same comment.
  3. Take `ready` and `integrating` off every original whose head is in `<base>` (closed now or shown as merged), and delete the integration branch (`git push <remote> --delete <branch>`).
  4. Go to step 3: the round can open the next integration.
- **Has `queue_failed`**: read the red jobs in the queue's comment and the status `ci-queue` on its head. Count the `attempt` comments for the original the red job points to; at two, take it out as "What the integrator does not take alone" says. Otherwise write the next `attempt` comment, fix on the integration branch (step 7), run the gate (step 8), review (step 9), push the branch, update the pull request body, take `queue_failed` off and label `queue` again.
- **Has `queue_conflict`**: merge `<remote>/<base>` into the integration branch, resolve (step 6), regenerate (step 7), run the gate, review, push the branch, add what was resolved to the pull request body, take `queue_conflict` off and label `queue` again.
- **None of these labels** (a commit took `queue` off, or the land deleted it and the head is not yet in `<base>`): finish what the branch was waiting for, run the gate, review if the round edited anything, push the branch, and label `queue` again.

A pull request with `ready` that arrives while the integration pull request is open waits for the next integration.

A hotfix the operator approved can go straight to `<base>`, outside the queue. That needs nothing from the integrator: when `<base>` moves, the queue rebuilds the batch that was in the CI on the new `<base>` and runs the CI again. Only a `queue_conflict` asks for action, as above; without a conflict, do not run the gate again just because `<base>` moved.

### 3. What is ready

```bash
gh pr list -R <repo> --state open --limit 200 --label "<ready>" --json number,baseRefName,headRefName,headRefOid,headRepositoryOwner,isDraft,labels,body,createdAt
```

Draft or not, all count, except a pull request that also has `blocked`: it stays out until someone takes `blocked` off. A pull request with `ready` and another base gets a `wrong-base` comment and stays out. A pull request without the delivery note the **Delivery note** section asks for gets `blocked` and a `blocked` comment asking for the note, and stays out. Nothing left: the round ends.

### 4. The integration branch

```bash
git switch -c <prefix><stamp> <remote>/<base>
```

`<stamp>` follows the **Integration branch** format (for example `20261230-1415`). Merge the pull requests from the oldest to the newest, each with the subject GitHub and the queue use, which the progress collector and the area locks read:

```bash
git fetch <remote> pull/<N>/head
git merge --no-ff -m "Merge pull request #<N> from <owner>/<branch>" FETCH_HEAD
```

`<owner>` is the owner of the head repository and `<branch>` its head branch. Write down, for the body, each `#<N>@<head sha>`.

### 5. Read before you resolve

Before any resolution, read the delivery note of each side and the plan or issue it points to. The note says what changes, what must not break, which files are generated and what is checked only by hand.

### 6. Conflicts

Resolve each file by the **Conflict rules** section; a generated file is never resolved by hand, it is regenerated (step 7). For a file the section does not list, keep the intent of both notes. Commit the resolution in the merge commit; write in the body what you kept from each side.

### 7. Generated files and fixes

Run the command of each file in **Generated files** that the merged changes touch or depend on, and commit the result on the integration branch. A fix to code that the gate or the CI refused is also a commit on the integration branch, never on an original's branch.

### 8. The gate

Run the gate of **Gate** for the areas the merged changes touch, on the host, and fix what it refuses. A gate that does not pass does not go to the queue. **Not covered by the gate** lists what only the queue's CI proves; name it in the body.

### 9. The review

When the round resolved a conflict, regenerated a file or fixed code, a reviewer of another model family (the profile the **Review** section names) reviews the integration branch before `queue`, with the gate already run on the host, and the verdict is recorded. A round that only merged, with no edit, needs no review: each original was reviewed on its own branch.

Write the card at `~/.atomic-skills/delegate/cards/INT-<stamp>.md`: the pull requests that went in, each resolution and fix with its commit, and the order to look at those, not at the originals' code. Then:

```bash
python3 {{ASSETS_PATH}}/delegate.py run --id INT-<stamp>-R<round> \
  --task "Review the integration <stamp>" --role review --profile <profile> \
  --author-family <family> --cwd "$PWD" --card ~/.atomic-skills/delegate/cards/INT-<stamp>.md \
  --project <project> --diff-range <remote>/<base>...HEAD --confirmed --timeout 40m
python3 {{ASSETS_PATH}}/delegate.py record --id INT-<stamp>-R<round> --gate-host pass --delivered yes \
  --review-by <profile> --findings-major <majors> --findings-medium <mediums> --findings-minor <minors>
```

`<profile>` and `<project>` come from **Review**; `<family>` is your own model's family (`anthropic` for Claude), and the runner refuses a reviewer of that family. `<round>` counts the review rounds of this integration from 1; `<majors>`, `<mediums>` and `<minors>` are the counts the review reported (its `severity_counts`). Record every round, a failed one too. A major you confirm is fixed on the integration branch, the gate runs again and the next round of review follows.

### 10. The integration pull request

```bash
git push -u <remote> <prefix><stamp>
gh pr create -R <repo> --draft --base <base> --head <prefix><stamp> --label "<integration>" \
  --title "Integration <stamp>" --body-file "$TMPDIR/integration-<stamp>.md"
```

Write the body to that file first, and delete it after the pull request exists.

A draft runs no pull request CI; the queue takes this draft because its target only takes `<prefix>` branches. The body lists:

- the pull requests that went in, with links, and the `included` machine line;
- what was resolved in each conflict;
- what was fixed, and why;
- the gate output and the review verdict (or "no edit, no review");
- what the gate does not cover.

### 11. Mark

Label each original `integrating` and leave an `integrating` comment with the link of the integration pull request. Then label the integration pull request `queue`.

### 12. Notice

{{#if ide.claude-code}}
If the app offers its pull request monitor, bind the integration pull request to this session and turn the monitor on, so a red `ci-queue` status or a new comment wakes the session. The **Notice** section says whether that was proven in this repository. The round by `/loop` stays the notice that always arrives: start it as `/loop <interval> /atomic-skills:integrator`, where `<interval>` is the round interval of the **Notice** section.
{{/if}}
Each round is safe to run again: it decides only from GitHub, and does nothing when the integration pull request waits in the queue. Run it again on the interval the **Notice** section gives.

## What the integrator does not take alone

- A defect that two attempts do not fix, or one that asks for a product decision:
  1. rebuild the integration branch without that pull request (from `<remote>/<base>`, merging the others again in the same order, and push with `--force-with-lease`; only while the integration pull request has no `queue`);
  2. go on with the others;
  3. label that original `blocked`, with a `blocked` comment giving the reason;
  4. tell the operator in the next message.
- A pull request with no delivery note goes to `blocked`, with a comment asking for the note (step 3).
- The integrator never:
  - publishes (npm, a release, a deploy);
  - runs `gh pr merge`;
  - pushes to `<base>`;
  - rewrites the branch of another session (an original's branch is the implementer's);
  - cancels or reruns a run of the queue's `queue/**` branches;
  - does anything the **Forbidden here** section lists.

The integration branch is the integrator's own: it may rebuild it, never while the pull request carries `queue`.

## Report

End each round with one short block: the integration pull request and its state, the pull requests that went in, what was resolved or fixed, the gate result, the review round and its verdict, what went to `blocked` and why, and what the next round will do. A round that did nothing says so in one line.
