# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **One integrator per repository (`/atomic-skills:integrator`).** It merges the pull requests marked ready into one integration branch, resolves conflicts, regenerates generated files, runs the gate, has another model family review what it edited, and labels one draft integration pull request for the CI queue. It closes an original only when its head is in the base branch. What belongs to one repository lives in its `.ci-queue/integrador.md`; the example ships with the skill.

- **Your own model can write the code of a card.** The executor route `orchestrator` lets the session's model implement and commit, while the runner still checks the scope, runs the gate and asks a reviewer of another family. A major leaves one fix to you: commit it and run `pipeline --fix-done --id <ID>`.

- **Operator workstream control (`/atomic-skills:workstream`).** A new `/atomic-skills:workstream` operator skill reads workstream state and runs operator verbs (`list`, `inbox`, `say`, `decide`, `triage`, `add`, `done`, `drop`, `close`). `delegate.py workstream` adds `workstream list`, `inbox`, `say` (hook-free local capture to `inbox.jsonl`), and `add --next` (backlog items kept outside an open batch until adopted), records fixed `home` + `branch` binding on `init` with read-only resolution, and enforces single-use `--message` ids across `decide`, `approve`, and `triage`.

- **Workstream owner commands.** `workstream policy set` changes the policy with the operator's captured yes, `workstream edit` rewords a decision nobody answered yet (an earlier message can no longer answer it), `workstream overview` shows what waits for you in every open workstream, and `workstream init --create-home` cuts the home worktree. `/atomic-skills:workstream` gains the `edit`, `policy` and `wait-ci` flows.

- **Reviews inside a workstream.** `delegate.py review --workstream <id>` uses the reviewers the workstream already approved, asks nothing more, and refuses any other. What a review finds, and a review that did not finish, appear among the loose ends of the workstream until someone closes them.

- **`/atomic-skills:workstream init` and `pr`.** `init` creates a workstream after you confirm its goal, done-when and home. `pr` shows what each pull request waits for and does the push, merge or cleanup you said yes to, with `workstream advance <item> --message <id>`; no permanent policy is needed.

- **The plan of a leva is reviewed before any card runs.** `workstream plan` writes the plan, a reviewer of another family reads it, and the runner refuses a card that review does not cover. The table shows the result, and one yes still approves everything. Workstreams already open keep working as before.

- **The project's quality gate counts inside a workstream.** `init` records its command, `workstream batch gate` runs it on the package's final commit, and a leva does not close without it green (or a green CI on that same commit) or with more debt than when it opened.

- **A gate that was already red is not blamed on the card.** The runner tries a failed gate on the base and ends `gate_failed_on_base` when the same tests fail there.

- **`workstream card` changes the files, dependencies and gate of a card** that was not delivered yet.

- **`workstream show <item>` and `route --role review`.** One item with its state and last run; and who reviews the work of each model family.
- **The log answers more.** A card, its corrections and its reviews share a task id and a session; the log also keeps why a gate failed, what became of each finding (`record --finding F01=confirmed`) and the tokens Codex reports.
- **Local log of skill use.** Each skill records its start, end and result in `~/.atomic-skills/skill-usage.jsonl`. It never leaves your machine; `ATOMIC_SKILLS_NO_USAGE_LOG=1` turns it off.
- **The installer warns about the old `status-gate` block** in `CLAUDE.md` and similar files, and removes it only with your yes (`--remove-status-gate`).

### Changed

- **`debate` is now `brainstorm debate <topic>`.** Same debate, same flags; the design flow runs the same step.
- **A bug report opens `fix` first.** It finds the root cause and a failing test, and the code follows your executor route.
- **"Done" means you can see it.** `verify-claim`, `fix` and `delegate` look at the screen, the command or the file you use, not only at a green test.
- **Every skill says when to use it at the start of its description,** and `audit-delivery` answers "what is missing?".
- **The `delegate` skill is ten times smaller to load.** It keeps the rules and the loop; the detail moved, unchanged, to reference files the agent reads when it needs them.
- **Work outside the card is not thrown away.** A file outside `--files` no longer stops the pipeline: the gate and the review run, and the card still ends `scope_violation` for you to decide. A `--forbidden-path` file stops it at once, as before.
- **Large diffs reach OpenCode reviewers.** A prompt above 128 KB goes as an attached file, up to the 600 KB cap.
- **`--files a,b` means two patterns,** and a file name with an accent no longer counts as outside the card.
- **The workstream inbox keeps only your words.** The hook skips task, agent and CI notices.
- **`workstream batch close --force` needs `--message <id>` and `--reason`.**
- **`workstream advance` opens the pull request on the right base** when the integration branch has a slash (`origin/release/x`).
- **Every standalone review names who wrote the code.** `run --role review` needs `--author-family`, locally and with `--host`, and refuses a reviewer of that family.
- **No more surprise Google logins.** The runner asks Antigravity for its quota only when its CLI is signed in; signed out, the question used to open a login in the browser.
- **The quality gate checks the machine first.** `scripts/qa.sh` stops before measuring anything when Node, npm, Python, `node_modules`, `qa/.venv` or disk space is not ready, and prints the command that fixes it.
- **You can keep committing during a review.** `run --role review --diff-range` reads a temporary checkout of the reviewed commit.
- **You are asked in one place.** `/atomic-skills:workstream start` shows the batch table, and one yes opens the leva and approves its route; `/atomic-skills:batch` and `/atomic-skills:delegate` then run without asking again, and send you to `start` when nothing was approved. Outside a workstream, `delegate` still shows its own table.
- **A message goes to the workstream of the folder you typed it in.** With several workstreams open, the hook uses the folder before the session, and says so when it captured nothing.
- **`review-code` and `review-plan` only delegate now.** A reviewer of another model family reads the diff or the plan through the delegate's review route, and you verify what it found. The modes `local` and `both`, the reviewers `codex|grok|claude|agy` and `--max-iterations` are gone and are refused with a line that says what to use. `review-plan` keeps `--mode=ground-truth`. `--reviewers N` asks for N different families; `--show-route` shows the reviewers before you say yes.
- **A review ends in at most one fix.** Confirmed majors go into one fix card, with one follow-up review of the fix; mediums and minors are recorded. A reviewed plan is edited once, with the findings you accept.
- **A plan review reads the source documents.** `review-plan --cross-ref=<files>` now sends the PRD or spec to the reviewer (`delegate.py review --source`), together with the full task detail of each initiative.
- **A review reads the commit it is about.** When your checkout is on another branch or has edits, the reviewer works in a temporary checkout of the reviewed commit and your files are not touched.
- **`release` follows the version to the end.** It brings the release commit to `main`, checks the publish Action, updates `package-lock.json`, and refuses empty or old notes and a build still waiting in npm's stage.
- **Memory indexes are written by a script.** `save-and-push` and `init-memory` change only their own lines, so two sessions no longer erase each other's entries, and the size limit is enforced.
- **A second correction of a card needs your reason** (`--operator-reason`).
- **Delegate: one review loop.** `pipeline` and `review-pending` share `delegate_lib/review_walk.py` with `review`; the loop that existed twice is gone.

### Removed

- `parallel-dispatch` and `parallel-dispatch-audit`: use `workstream` and `batch`. An update deletes their files unless you edited them.
- `audit-delivery --cross` and the cross-model tier of the `brainstorm` critic: no command ever ran them. Use `review-plan` or `review-code` for a reviewer of another family.
- `skills/shared/codex-bridge-assets/`, `src/cross-model-host-default.js`, `src/external-both-merge.js`, `scripts/merge-external-both.js`, `src/resolve-review-model.js`, `src/review-model-catalog.js`, `scripts/list-review-models.js`, `src/provider-limit-failure.js`, `scripts/classify-provider-limit.js`, `src/review-provider-field.js` and their tests.

### Fixed

- **A closed workstream takes no more writes.** `workstream add`, `edit`, `card`, `triage`, `decide`, `policy set`, `approve`, `done`, `drop`, `say` and `batch open|usage|close` exit 2 on a closed workstream instead of recording a demand nobody would read. They and `close` also exit 2 when the `home` worktree was removed or is on another branch.
- **A model the provider took offline no longer stops a card.** It cools down and the next model runs.
- **A long run stopped after committing is not lost.** Its commits go to the gate and the review.
- **"F04 fixed" in a review is no longer counted as a new finding.**
- **A cleaned card stays closed.** After `workstream advance` removed the worktree and the branch of a merged card, `workstream close` could still list it as open when no commit subject named the card.
- **The ground-truth detector runs from a path with a space.** `find-plans-missing-ground-truth.js` decided whether it was the entrypoint by comparing its URL with `file://` plus the raw path, so from a package root such as `/Users/me/My Projects/atomic-skills` (or on Windows) it printed nothing and exited 0. `review-plan` then read a missing ground-truth receipt as present. The scripts now share one entrypoint check that encodes the path.
- **`generate-readme.js` exits 2 on a YAML parse error, as documented.** It looked for the word "parse" in the message, which the YAML parser's error does not contain, and exited 1.
- **Delegate: a Claude reviewer without Claude Code's sandbox no longer costs a pipeline.** On Linux and WSL2 the sandbox needs `bwrap` and `socat`; without them Claude Code refused to start and the pipeline ended `no_reviewer` after the executor and the gate had run. `profiles` now shows `sandbox=ok` or `sandbox=missing <programs>` on both Claude lines and `route` warns with the install command. `run` refuses such a reviewer before launching; `pipeline` and `review-pending` skip it without an attempt (`skipped_no_sandbox`), and a pipeline whose review route has no other reviewer stops before the executor. When Claude Code refuses anyway, the run records `sandbox_unavailable` and the next reviewer takes the review. A signed-out Claude Code does not stop a `review` that skips it for its sandbox, and the pipeline record keeps `route` and `review_route` as given.
- **The installer checks Claude Code's sandbox programs on Linux** and, with a terminal, installs the missing ones with the system package manager (`sudo apt-get install -y bubblewrap socat` on Debian and Ubuntu); without a terminal it prints the command, and the install goes on either way. macOS needs nothing installed.

## [2.9.0] - 2026-12-17

### Added

- **Delegate: routing can be configured for the user or for a project.** A new `delegate.py config` subcommand (`show`, `get`, `set`, `unset`, `check`) reads a layered document: the built-in routes, `$ATOMIC_SKILLS_HOME/delegate/config.json`, `<repo>/.atomic-skills/delegate.json`, `<repo>/.atomic-skills/delegate.local.json` and the `--route`/`--review-route` flags of one invocation, in that order of precedence. An agent can persist a route with one command; a new session then starts with it. `route` and `pipeline` resolve the effective routes and name the layer that supplied each value. A project file is discovered from `--cwd` through the git common directory, so a linked worktree reads the files of its main checkout. Writes hold a lock, are atomic and append a `config_change` record to the audit log. An invalid file is refused with exit 2 naming the file and the key, never silently replaced by the built-in route. The documented route config never bypasses `--confirmed`, the reviewer family rule, the Savant and Muse warnings, the cheap reviewer's yes or the slot limits.

## [2.8.2] - 2026-12-16

### Fixed

- **OpenCode gets skills where it discovers them.** OpenCode treats a directory containing `SKILL.md` as one skill and never searches inside it, so the namespace-root `atomic-skills/SKILL.md` hid every nested skill; it is no longer written for OpenCode. User scope installs into `~/.config/opencode/skills` instead of `~/.opencode/skills`, which only resolved when the session ran from the home directory. The installer resolves the outermost symlinked ancestor of an IDE tree and journals the inner path, so uninstall stays exact.

## [2.8.1] - 2026-12-14

### Fixed

- **Installing the package no longer needs git.** `@henryavila/minimalist-installer` now comes from npm at the exact version `0.2.0` instead of a GitHub commit, so `npm install -g @henryavila/atomic-skills` fetches every dependency from the registry. The `src/` of 0.2.0 is the code that was pinned before.

## [2.8.0] - 2026-12-14

### Added

- **Batches inside a workstream.** `workstream batch open`, `usage` and `close` run a closed list of cards as one batch of a workstream that lasts. The new `/atomic-skills:batch` skill opens a batch on the owner's yes and closes it only when the runner confirms that every card has a verdict, the package PR is open or merged and nothing runs in the background. The `SessionStart` hook names the living state of the open or last batch, and the `Stop` hook shows a non-blocking notice when the batch can close.
- **Delegate: every record names the runner that wrote it.** Every `run`, `pipeline`, verdict and exception record carries the hash of the runner code, its commit, branch and release. A copy that is behind its source is marked `stale`, and `status` shows the runner line. `delegate.py exception --id --reason [--kind no_runner|unreleased_runner|other]` records work done outside the runner, and `report` lists it.
- **Delegate: the host gate waits for a quiet machine**, records the hash of its script and runs once more on the same `HEAD` (`--gate-retries`).
- **Delegate: queues and weekly limits in `status` and `route`**, and a cap of pipelines per orchestrator (`DELEGATE_MAX_PIPELINES`, default 2; give each orchestrator its own `DELEGATE_ORCHESTRATOR`). The card no longer attributes a decision to the owner.
- **Delegate: the Claude reviewer records its usage** (JSON output), and each batch gets a usage record.
- **Delegate: a reviewer that exits with an error passes the review to the next one** on the route.
- **Delegate: the Codex reviewer writes only in a per-run scratch** under `$TMPDIR`, through the permission profile of codex-cli 0.170.0 or later.
- **Delegate: `review-pending --drop <id> --reason`** gives up a pending review with a recorded reason.
- **Delegate: `record --majors-confirmed`** records the majors the orchestrator judged real, and `report` shows each reviewer's hit rate.
- **Delegate: a warning when a Claude reviewer follows a single other family.**

### Changed

- **Delegate: the unreleased-runner warning appears only on commands that launch work** (`run`, `pipeline`, `review-pending --id`).
- **Delegate: a fidelity review also takes the Sonnet reviewer**, which has a shell.
- **Delegate: the Claude reviewer scratch is a short name in `$TMPDIR`**, so its shell stays off the internal disk.
- Pinned `@henryavila/minimalist-installer` to the fix that never steals a live lock (henryavila/minimalist-installer#5).

### Fixed

- **Workstream: `batch open` and `workstream close` decide under the workstream lock.** A close that lands while `batch open` waits makes it exit, and an item added while `close` waits keeps the workstream open. A batch closes only on facts read under the lock, and `next` acts only inside the open batch, without hiding blocking triage.
- **Delegate: Antigravity models resolve from the `agy` catalogue**, and a model's family derives from its id.
- **Delegate: a skipped route names its real cause**, including the cooling executor and an explicit reviewer. The short route warning reads the reordered route.
- **Delegate: the live Antigravity quota no longer clears a cooldown the run log holds.**
- **Delegate: `outside_cwd` no longer counts the worktrees and branches of the runner's other pipelines.**
- **Delegate: a review that is not offered stays pending and is reported**, a gone reviewer is named, a raw Codex review keeps its family, and a lost runner record keeps the launched model.
- **Delegate: the installed runner hashes like its source.** The installation also no longer breaks inside an app repository, and the cap lock, dead markers, gate pause, pending gate fields and Claude `errors[]` are handled.
- **Delegate: the scratch path is escaped as a TOML basic string**, including characters outside the BMP and control characters.
- Tests: the npm children of the install tests ignore the user's npm settings, and the `progress` SIGINT test no longer depends on a 2-second budget.

## [2.7.0] - 2026-12-12

### Changed

- **Delegate: Hy4 flash is the default executor, Flash the second and SubQ Savant the automatic reserve.** Every executor route is `hy4-flash, flash, savant, codex, agy`, at any hour; peak hours no longer put Muse first, and open-design cards start the same way. New profiles: `hy4-flash`, `hy4-flash-review` (`tencent`), `savant`, `savant-review` (`subquadratic`). Savant is not zero-data-retention: every Savant launch and its `profiles` line say so.
- **Delegate: the OpenCode models review each other first.** Hy4 flash work goes to `flash-review`, Flash work to `hy4-flash-review`, Savant work to `hy4-flash-review` and then `flash-review`, each before Savant or Codex; Codex and Antigravity (Gemini, then Sonnet) follow. When all of them are out of quota, one cheap reviewer of the orchestrator's family takes the review: Sonnet for a high-risk card, Haiku otherwise (`route --risk`), never both.
- **Delegate: a proof needs a command that was run.** A review finding marked `proof=shown` with no `RAN` command is read as `proof=none`, so an unproven major cannot open the fix round; the fix executor reproduces each major first and reports `NOT REPRODUCED` when it cannot. `card=against-source` (the card contradicts its own source) is medium.
- **Delegate: every review policy denies git writes and the network as far as its CLI can express it**, and each review records `git_write: false` and `network: false`. OpenCode has no sandbox: its reviewer's shell rules deny git write commands and the usual network commands, but a shell can still write or reach the network another way, and the `review_wrote` check still guards the tree. Implementers keep their rules.
- **Delegate: Muse is never used unless asked for.** A Muse run needs `--allow-muse` and always prints a warning about its low measured quality and Meta's training on the data.
- **Delegate: the yes to the cheap reviewer can cover a whole session or batch** with `cheap-review allow`, recorded in the audit log and limited to 24 hours.
- Argon is out of every route: Antigravity no longer serves it.

### Added

- **Delegate: the host gate has its own cap, `--gate-timeout`, default 90 minutes.** At the cap the gate and every process it started are stopped.
- **Delegate: `status` shows a running gate** with its age and how long its log has not changed.
- **Delegate: the Claude reviewer runs the diff's tests in Claude Code's sandbox.** Bash writes only in its sandbox TMPDIR and the scratch, cannot write the worktree or git, and reaches no network host; a real-CLI test proves it (`DELEGATE_REAL_CLAUDE=1`).
- **Delegate: `reviewed_without_execution`.** A review that found nothing but ran no command no longer ends `clean`; the verdict says `delivered: partial` and the exit code is unchanged.
- **Delegate: `--review-class fidelity|logic|mechanical`** on `route` and `pipeline`; `review-pending` keeps the class stored with the pending review. `fidelity` takes only a reviewer with a shell (`codex-review`), in the first review and in the fix round's follow-up. With `mechanical`, `route` recommends the cheap reviewer first; `pipeline` behaves as it does for `logic`. `pipeline --risk` is recorded.
- **Delegate: `pipeline --files` and `--forbidden-path`.** The runner checks the files the commits changed after the commit step and after the fix round; a violation ends `scope_violation` before the gate. A workstream card's `files` are checked, and a pending review keeps the rules.
- **Delegate: `watch` waits without a model** for the first event worth waking for: a pipeline ending, dying or stalling, a stuck gate, or a pull request's CI finishing.

### Fixed

- **Delegate: a review answer whose quoted `card=` begins with `|`** is read whole again; it used to stop the parsing, so the finding could not open a fix round.

## [2.6.1] - 2026-12-01

### Fixed

- A `--host` run killed by a signal now records which signal, as a local run does.
- **The route warning no longer offers the Claude reviewer when its login is refused.** It prints the login help instead.

## [2.6.0] - 2026-12-01

### Added

- **Delegate stops a stalled remote run.** `--idle-timeout` now applies to
  `--host` runs: output streamed back from the host counts as progress, time
  spent in the host queue does not, and a stalled run is stopped through
  `remote-runner kill` and recorded `stalled` with `idle_s`.

- **A body of work keeps its open items in a workstream.** The `workstream`
  commands record every demand, decision and wait in files under the repository;
  a card shows its pull request and CI state, `workstream next` prints the next
  action, and `workstream advance` runs the next mechanical step. A card id with
  a hyphen is now matched in commit subjects without regard to case.
- **A workstream card can point to a milestone map card.** `--milestone-card`
  takes its dependencies and integration from `.atomic-skills/marcos.json`.
- **The runner enforces the batch limits.** `pipeline` refuses a card that would
  pass `max_parallel` or whose `files` collide with an unintegrated card.
- **`workstream wait-ci` waits for the pull requests to settle**, with an
  asynchronous `Stop` hook able to wake the session.
- **A workstream route is approved once, and open review findings are loose
  ends.** `workstream approve` holds the executor and reviewer profiles; a
  finding a review leaves open appears in `status` and `next` until triaged.
- **The installer registers the three workstream hooks, opt-in.**
  `install --workstream-hooks` adds `SessionStart`, `UserPromptSubmit` and
  `Stop` to the Claude Code settings; `--no-workstream-hooks` removes them.

### Changed

- **A pipeline no longer spends an attempt on a cooling profile.** It reads
  availability again before every executor and reviewer launch, so a profile
  that started cooling during the pipeline is skipped, creates no `run` record
  and is listed under `skipped_cooling`. A route whose remaining profiles are
  all cooling ends as `no_executor` (executors) or `review_pending` (reviewers),
  naming the earliest profile to come back.

- **When no reviewer of another family can run, `route` and the pipeline now
  say why:** same family only, not installed, cooling until a time, or refused
  login.
- **Codex is the first reviewer of Flash work, and Muse Spark is the last.** On a
  measured diff with a race, Muse reported it in none of six reviews and Codex
  in its one run. Muse still reviews when the others are out of quota.
- **Muse Spark always runs with a fixed reasoning level.** `xhigh` to review,
  `high` for every other role; the run record shows it as `variant`.
- **Every review prompt asks the reviewer to run the author's tests.** The
  reviewer lists each command as a `RAN` line, and the record and the pipeline
  summary show how many it ran, or that it ran none.
- **Pipeline output files are named by step.** The first review is
  `<ID>.step2.out.md`, no longer `<ID>.attempt2.out.md`, and its record carries
  `pipeline_step`.
- **A Muse Spark review follows a written method, and a pipeline runs it twice.**
  The prompt makes Muse list what changed, trace hostile cases and only then
  report; in a pipeline a second pass uses another method and the findings are
  merged. Over 27 known defects this took Muse from 2 found to 10.
- **A run records what changed in the repository outside its `--cwd`.** New or
  moved branches and new worktrees go in `outside_cwd`; a run that left its own
  worktree untouched and wrote elsewhere fails with `wrote_outside_cwd`.
- **The card template names the worktree path.** It also forbids creating a
  branch or a worktree and signalling a process the executor did not start.
- **`status` warns when more local runs are active than the machine has cores.**

### Fixed

- **Every `--host` run record explains its time and any stop.** Refusals before
  the executor ran (`dirty_worktree`, `remote_not_ready`, `slot_timeout`, sync
  errors) now carry `started` and a `duration_s` that covers the whole attempt,
  every stop records its `remote_kill` result, and a `runner_lost` record keeps
  the detection delay in `detected_after_s` with `executor_ended: "unknown"`
  instead of presenting it as executor time.
- **2.5.0 reaches npm.** The stage workflow now prepares the Python tools its
  test step needs, and a maintainer can start it by hand for that version.
- **The npm stage workflow tells "not published" from "could not ask".** The
  version guard now accepts only npm's `E404` as "not on npm"; it tries a
  failed query three times and then fails the job, so a version is never
  staged twice because the registry was unreachable.

- **The progress panel labels weighted bars as points with the card count,
  never shows an unfinished milestone at 100%, and drops unknown-milestone
  alerts from old history.**
- **A busy executor that prints nothing is no longer killed as stalled, and
  `route`/`status` warn when more executors run than the machine has cores.**
- Reinstalling the progress panel no longer fails with a launchd input/output
  error, and `panel status` reports a running job as running.
- **A local executor starts in the `--cwd` directory.** It used to open in the
  folder the runner was launched from when that was another worktree.
- **A run that ends by a signal or with no output now says so in its record and
  summary instead of a bare `error`.**
- **The progress panel reports a dead watch instead of a healthy one.** `panel
  install` picks an interpreter launchd can start and confirms both jobs are
  running; `panel status` names a failed job, stale data or an unresponsive panel.

### Security

- **The dev toolchain no longer resolves a cross-spawn version with a critical
  advisory.**

## [2.5.0] - 2026-11-28

### Added

- **Delegate collects remote checkouts daily.** `remote-gc --host <host>` also
  frees ignored build files and old clean checkouts on demand.
- **Delegate checks free disk before a remote run.** It collects below the
  default 20 GB floor and refuses the run if the host still lacks space.

### Changed

- **Atomic Skills now runs under its own quality gate.** The installer, the
  delegate runner and the skills were cleaned up to pass it; behaviour is the
  same.

### Fixed

- **Delegate staging no longer causes `dirty_worktree`.** Remote runs ignore
  their own staging directories and remove leftovers whose owner has exited.
- **Delegate refuses an OpenCode V1 CLI before launching.** It needs the V2
  `@opencode/cli`; `profiles`, `route` and the run record say so and how to fix it.
- The delegate runner no longer leaves `__pycache__` inside the installed skill.

## [2.4.0] - 2026-11-27

### Added

- **Delegate uses Muse Spark.** It implements during DeepSeek peak hours and is
  the first reviewer of Flash work. `profiles` warns that its provider trains
  on request data.
- **Delegate computes the severity of each finding.** The reviewer answers six
  closed questions and the runner decides `major`, `medium` or `minor`, so
  every model classifies the same way.
- **`--diff-exclude` for reviews.** Leaves lockfiles and generated files out of
  the diff a reviewer receives.

### Changed

- **Delegate no longer loops on reviews.** One review per task, and at most one
  fix round, opened only by a `major`. What stays open is recorded and shown.
- The pipeline writes its own verdict record.

### Fixed

- An Antigravity run stopped by a denied permission is recorded as such.

## [2.3.1] - 2026-11-24

This release ships what was meant for 2.3.0 but missed its npm build.

### Added

- **New `progress` skill.** Shows how far each project is, by milestone and in
  percent, from what was merged and what the delegate runner is working on. On
  macOS it can also keep a local web panel up to date (via aiDeck).
- **New `quality-gate` skill.** Audits what a repository really enforces,
  installs one gate for hooks and CI, and adds a debt ratchet that blocks new
  debt without asking you to clean up the old first.
- **Delegate shows where each run happens.** `status` lists the machine,
  repository and milestone of every active run, including runs on another host.
  `status --json` gives the same to scripts.
- **Delegate uses all three Antigravity quotas.** New profiles run on the Argon
  and Claude/GPT quotas, and `route` shows what is left in each.

### Fixed

- Delegate works with git older than 2.31.
- An Antigravity limit now covers every model in the same quota group.
- Long Antigravity reviews are no longer stopped as idle.
- Codex reset times that include a date are read correctly.
- A stop signal right after an executor starts no longer loses the run record.

## [2.3.0] - 2026-11-23

### Added

- **`route` shows who can work now.** Before a batch, it lists the available
  executors and reviewers, the ones under a provider limit, and when they come
  back.
- **Reviews can wait for quota.** When every reviewer is out of quota, the
  pipeline ends as `review_pending`, and `review-pending` runs the review later.
- **Claude as a last-resort reviewer.** Only with your yes for that task, and
  only on your local Claude Code login.

### Changed

- **Pipelines try executors under a provider limit last.**

### Fixed

- OpenCode runs no longer stop on a web search prompt, and a run that fails
  after committing its work still goes to review.
- Antigravity runs no longer fail when your git config includes another file.
- `status` now shows runs whose runner was killed.
- OpenCode Go peak hours end on the exact minute and are shown in GMT-3 too.

## [2.2.0] - 2026-11-20

### Added

- **Delegate runs on another machine.** `run --host <name>` and `pipeline --host
  <name>` send the task branch to a host registered in `remote-runner`, run the
  executor there, and bring the commits back as a fast-forward of the task
  branch only. A diverged result is kept under a local ref instead of merged.
  `profiles --host` shows what is ready on that host, `remote-clean` removes
  leftover checkouts, and every remote failure still appends a record with the
  kill result. The runner never reads or copies credentials: each CLI is signed
  in on the host by its owner.
- **A run that stops making progress is stopped.** `--idle-timeout` (default 20
  minutes, `0` turns it off) ends a local run whose output, commits and working
  tree have not changed, with `failure: "stalled"`; runs on another host do
  not have it yet. `status` shows how long each run
  has been idle.
- **A stopped run keeps its work.** A local non-review run stopped for lack of
  progress, by the time limit, or by a signal gets a checkpoint commit and a
  note of where it was; `run --resume` continues from them as the next attempt.
- Time limits accept `s`, `m` and `h` suffixes.

### Changed

- **Delegate executor access follows the role.** Implement, fix, mechanical and test
  runs can write the worktree and the repository's git directory, so they commit
  themselves in a linked worktree; reviews stay non-writing. Both roles can read
  the repository, git directory, cards and outputs, run read-only `git`, and use
  the network where the CLI allows it. `run` records now carry
  `access: {network, git_write, extra_read, limits}`, and `profiles` shows the
  effective access and limits. `--access strict` removes grants instead of
  restoring a factory bypass: no network, nothing outside the worktree. Codex
  reviewers keep the read-only sandbox and therefore record the missing network
  as a limit; OpenCode and Antigravity permissions are set explicitly instead of
  relying on an approval-bypass mode.
- **OpenCode concurrency default is 10 slots** (was 2); Codex stays at 1 and
  Antigravity at 2. `DELEGATE_MAX_<EXECUTOR>` still overrides them.
- **Delegate time limit default is 4 hours** (was 90 minutes), because the idle
  limit now catches a stuck run. `--timeout` and `--review-timeout` under 60
  seconds are refused unless `--allow-short-timeout` is passed.
- Delegate cards cover one subject with at most five requirements, run the
  tests of the touched area during the work, and end on the same gate CI runs.
- Delegate card and review templates now require documentation statements to be
  checked against the code, and treat a card's final check as evidence rather
  than a target.

### Fixed

- Antigravity receives its prompt on stdin without `-p`; `agy` 1.5.13 took the
  next argument as the prompt.
- Delegate ends executor descendants that leave the process group, and a stop
  signal at any point of a run still writes its record.
- `node_modules` is ignored when it is a link as well as a directory.

- Delegate composed prompts larger than the Linux per-argument limit are refused
  for CLIs that take the prompt as one argument (Codex uses stdin); non-review
  runs use the role-neutral `input_too_large` failure and a pipeline route
  continues past it. Attachments whose names contain control characters are a
  usage error, and a diff that needed replacement characters is marked in the
  record and in the prompt.

- Delegate runs on Python 3.9 and later on macOS and Linux, using a non-reaping
  libc fallback when Python lacks `os.waitid`. Host gates preserve the caller's
  PATH and environment without sourcing shell startup files; runner tests accept
  `DELEGATE_TEST_PYTHON` for the runner and fake CLIs.

- Delegate reviews receive the diff and author's card inline, with saved prompts,
  safe fences, input size limits, and required diff ranges for Antigravity.
  Executor and reviewer routes now fall back when waiting for a slot times out.

- Global instructions now resolve directory and file symlinks and install directly
  at the destination, preserving the links and user bytes on update, opt-out,
  and uninstall. Status recognizes the destination block. Invalid links refuse
  only that file; repointed links without the owned block leave both destinations
  untouched on removal. Ownership survives moving the same instruction file behind
  a link or back into a real directory. Unreadable owned destinations no longer
  block other agents' installs, and uninstall I/O failures retain the journal with
  retry guidance. Uninstall refusals use the installation's recorded language.

## [2.1.0] - 2026-11-18

### Added

- **Optional global delegation instructions.** `install --global-instructions`
  manages owned blocks in `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`,
  `~/.config/opencode/AGENTS.md`, and `~/.gemini/GEMINI.md`.
  `--no-global-instructions` removes them; deleting a block manually opts out
  until the explicit opt-in flag is used again. Card templates and the delegate
  skill text tell executors holding a card to execute it without re-delegating.

- **`release` skill.** Deterministic semver chooser (`plan` / `apply` / `ship`)
  and opt-in adopt of a stage or GitHub-only workflow. Ship uses the chooser
  version, ignores prerelease tags as a baseline, and refuses a default-branch
  push. Runbook: `docs/kb/release-npm-stage.md`. Skill: `skills/core/release.md`.

### Changed

- **npm publish process → Trusted Publisher stage-only.**
  `.github/workflows/publish.yml` now runs `npm stage publish` under OIDC
  (`id-token: write`) after a GitHub Release. A maintainer must **stage
  approve** with 2FA on the npm UI before the version is installable. There is
  no `NODE_AUTH_TOKEN` / bare `npm publish` happy path. Runbook:
  `docs/kb/release-npm-stage.md`.

### Fixed

- **Install GREENFIELD_CONFLICT when expanding IDEs / partial journal.** Pre-existing skill files on disk that were missing from the journal `reconcileFileSet` beforeState (e.g. Claude leftovers while the journal only tracked Grok) no longer abort install. Desired paths already on disk are adopted into the journal before the Driver runs so the 3-hash update can rewrite them. Regression: `tests/install.test.js` + `tests/adopt-preexisting-desired.test.js`.

### Breaking

- **Installer modules concept removed.** There is no optional module selection (`memory`, `auto-update`, `cross-model-bridge` / `codex-bridge` as modules). Features remain always-on:
  - `init-memory` is a **core skill** (always installed); memory path is fixed at `.ai/memory/` (custom `memory_path` is no longer configurable; reinstall warns if an older manifest had a different path).
  - Cross-model sealed-envelope assets remain under `skills/shared/codex-bridge-assets/` (always installed).
  - Auto-update remains a **runtime layer** (SessionStart hook on capable hosts).
- Catalog is **core-only**: top-level `modules` / `module_meta` keys fail `validate-skills`.
- README no longer has a Modules section (markers dropped; generation uses four regions).

### Changed

- Manifest no longer writes a `modules` field.
- Installer UI no longer offers “Change modules”.

### Product docs site cutover

Canonical human product docs: **https://atomic-skills.henryavila.com** (static site under `site/dist/`, CI via `.github/workflows/deploy-docs.yml`). Offline: `npm run generate-site` then open `site/dist/index.html`.

- **Catalog v0.3 product fields.** Top-level `product:` (what_is / what_is_not / docs_url / install.primary) and per-skill `iron_law` are validated SSOT for the README envelope and site generators.
- **Slim README.** npm/GitHub envelope only: positioning, install, host tiers, compact skills table. Long skill blurbs and module essays live on the product docs site, not in README body regions.
- **Engineering archive stays off the product site.** `docs/kb/`, `docs/design/`, plans, audits, and handoffs remain repo MD for agents and maintainers; they are not published as product pages. Generated per-skill Markdown under `docs/skills/` remains a secondary offline/GitHub view (site is the canonical human product surface).

## [2.0.0] - 2026-05-23

### Removed

- **Plan (`project`), implement, and aiDeck.** Cut before this version shipped: they cost more than they helped. Fifteen support skills remain (review-code, review-plan, audit-delivery, verify-claim, fix, hunt, brainstorm, debate, design-brief, prompt, parallel-dispatch, parallel-dispatch-audit, init-memory, save-and-push, release).

First major bump since 1.8.x. Ships the review skills refactor (4 → 2 with a
mode picker), the catalog v0.2 schema + rename to `meta/catalog.yaml`, and a
husky auto-regen pre-commit hook. Notes below that describe `project`,
`implement`, or the aiDeck dashboard record work that was removed before
publish.

### `project` skill unification (supersedes the project-status / project-plan split below)

- **`project-status` + `project-plan` → one `project` skill.** The earlier
  v2.0.0 work split tracking across two sibling skills (VIEW vs CREATE);
  the boundary leaked (each cited the other 17–24×, the reconciliation gate
  and emergence ladder crossed both). Both are now fused into a single
  `atomic-skills:project` skill. Since v2.0.0 has not shipped, this is not a
  field-breaking rename — it rides inside the unreleased 2.0.0 (no extra bump).
- **Thin router + progressive disclosure.** `skills/core/project.md` is a
  ~175-line router holding only the dispatch table, the no-args compact
  summary, and the always-resident invariants (Iron Law, pre-mutation
  gates, gate-status invariant, ratify gate, the emergence-ladder
  magnitude→action table + ambient-trigger recognition, the `new` menu,
  schema quick-ref). Every subcommand's full procedure lives in a lazy
  detail file under `skills/shared/project-assets/project-<x>.md`, read on
  demand via `{{ASSETS_PATH}}`. This is the proven `review-plan` pattern —
  invoking `project` no longer loads ~25k tokens of body up front.
- **Git-style grammar.** `/atomic-skills:project status [--browser|…]`,
  `new plan|initiative`, `done|push|pop|park|emerge|promote|…`,
  `adopt|discover|migrate|split-phase`. Bare `/atomic-skills:project`
  prints a cheap 5-line summary (no browser). `new` exposes only the two
  file entities (plan, initiative); phase/task are intent-driven via the
  ladder (`new-task`/`new-phase` still valid if typed).
- **`verify` (NEW).** Reconciles `.atomic-skills/` against the repo
  in one command — schema validity, legacy detection, branch match, scope
  coverage, orphan detection, aiDeck coherence. Read-only by default;
  `--fix` applies only the safe schema normalization.
- **aiDeck contract quarantined.** All aiDeck coupling (ensure-aideck
  script, STATE_ERROR auto-repair, the `state/project-status` domain
  string) lives in `project-view.md` behind a single named constant
  (`AIDECK_STATE_DOMAIN`). The aiDeck state-domain key stays `project-status`
  — it is a cross-repo contract with the aiDeck parser, NOT the skill name.
- **Asset dirs consolidated.** `project-status-assets/` + `project-plan-assets/`
  → `project-assets/` (flat, files-only — `install.js` copies non-recursively).
- `project-status` and `project-plan` added to
  `HISTORICAL_ATOMIC_SKILLS_NAMES` so update cleanups recognize the old
  names. Orphan docs `docs/skills/project-{status,plan}.md` removed; the
  merged test suite lives in `tests/project.test.js`.

### Project-status / project-plan split (earlier in 2.0.0; now superseded above)

### Project-status / project-plan refactor

- **`project-status` shrinks from 23 → 15 subcommands.** Only view + daily
  mutation commands remain (push, pop, park, emerge, promote, done,
  phase-done, phase-reopen, archive, switch, re-ratify, scope-creep, why,
  detect-scope, review-due). Skill body drops from 1347 → 908 lines.
- **`project-plan` absorbs all CREATE + STRUCTURAL + MIGRATION commands:**
  default bootstrap, `adopt`, `discover` (NEW), `new`, `new-task`,
  `new-phase`, `split-phase`, `migrate`, `re-bootstrap`. Skill body grows
  from 415 → 865 lines.
- **`discover` subcommand (NEW, renamed from the legacy `bootstrap`).**
  Multi-source scan (git, github, docs, roadmap, `.ai/memory/`, custom
  paths via `--scan=<path>`) → cluster → synthesize → propose Plans +
  Initiatives in one preview. Extended with plan-detection heuristic
  (`detectPlanShape` in `src/bootstrap.js`): markdown sources with ≥ 2
  phase headings (`## F0`, `## Phase 0`, `## Fase 0`) route through
  `decomposePlan` + `materializeDecomposition` to become Plans, not just
  standalone Initiatives. Closes the gap where the legacy `bootstrap`
  only produced flat initiatives even when the source had phase structure.
- **Verb-based mental model:** "track existing state" → `project-status`;
  "create or restructure state" → `project-plan`. Single entry-point for
  "I don't know where to start" is `project-plan discover`.
- PROJECT-STATUS.md template + skill cross-references updated to point at
  the new homes for moved commands. No backwards-compat aliases — this
  ships before the v2.0.0 publish.

### Cross-model review fixes (origin/main..HEAD @ 2026-05-24)

Following the local + codex review on the v2.0.0 prep branch
(`.atomic-skills/reviews/20260524-055236-origin-main-to-head-v2-refactor.md`),
the following fixes were applied:

- **Husky pre-commit guard** (F-001 from codex, major): hook now refuses to
  regenerate when `README.md` or `src/dashboard/data/skills.generated.ts`
  have unstaged changes. Without this guard the auto-`git add` would sweep
  unrelated hand-edits into the commit. Shell test in
  `tests/hooks/pre-commit.test.sh` covers the abort path.
- **Safe legacy cleanup** (F-002 from codex blind, dropped via constraints
  but applied anyway): `findLegacyOrphans` now returns `{path, safe}`
  per file; only files whose frontmatter `name:` matches a known
  atomic-skills artifact (current catalog + `HISTORICAL_ATOMIC_SKILLS_NAMES`
  safelist) are deleted in `--yes`. Unrecognized files at the legacy path
  are preserved with a clear warning.
- **Root catalog version validation** (F-003): `validateCatalogVersion`
  enforces `data.version === '0.2'`. Opt-in via `requireCatalogVersion`
  (CLI on, tests off).
- **`release_highlight` validation** (S2): `validateReleaseHighlight`
  rejects garbage `{body: 42}` before the renderer throws.
- **`detectPlanShape` code-block awareness** (T11): state-machine pass
  over lines so phase headings inside fenced code blocks (```python\n##
  Phase 1) don't false-positive as Plan candidates.
- **`removeLegacyOrphans` path-aware boundary** (L1): switched from
  `parent.startsWith(legacyRoot)` to `parent === legacyRoot ||
  parent.startsWith(legacyRoot + path.sep)`. Defensive against
  prefix-collision siblings.
- **Silent failure surfaced** (E1): `removeLegacyOrphans` now logs
  `[atomic-skills] could not remove <path>: <err>` when `unlinkSync`
  fails, instead of swallowing.
- **`bootstrap-index.template.md` command rename** (C1 from local):
  template instruction `atomic-skills:project-status bootstrap --commit`
  → `atomic-skills:project-plan discover --commit` to match the
  project-status/project-plan refactor.
- **Codex invocation portable on macOS** (skill body fix):
  `skills/shared/codex-bridge-assets/invocation-canonical.txt` now
  documents a detector that picks `timeout` / `gtimeout` / `perl -e
  'alarm shift @ARGV; exec @ARGV' --` based on what's available. Native
  macOS users no longer hit `command not found: timeout`.

Test coverage delta: 425 → 474 (+49 new unit tests across
`validateModuleMeta`, `validateReadmeMentions`, `validateCatalogVersion`,
`validateReleaseHighlight`, `findLegacyOrphans`, `removeLegacyOrphans`,
`isAtomicSkillsArtifact`, `detectPlanShape` code-block, `status` forceProject)
plus 3 shell tests for `.husky/pre-commit`.

### Breaking changes

- **Removed `review-plan-internal` and `review-plan-vs-artifacts`** — merged
  into a single `review-plan` with a Step 0 cross-ref picker.
- **Removed `review-plan-with-codex` and `review-code-with-codex`** — merged
  into `review-plan` and `review-code`. The codex cross-model envelope is
  now opt-in via a Step 0 mode picker.

  Migration for all four removals: replace the old slash command with
  `/atomic-skills:review-{plan,code}` and answer the picker (`local`,
  `codex`, `both`, default `both`). Non-interactive callers must pass
  `--mode=<x>`.

- **Catalog schema bumped to `0.2`** — every entry gained the required
  fields `one_liner`, `emoji`, `version_added` (plus optional `subcommands`,
  `args`, `output_artifacts`, `dependencies`). `schema_version: '0.1'` is
  no longer accepted; legacy entries must be migrated before validating.
- **Catalog file renamed `meta/skills.yaml` → `meta/catalog.yaml`** with a
  new top-level `version: '0.2'` field. Consumers within the package
  (installer, detector, validators, generators, dashboard helpview) all
  updated; no external API change since `meta/` ships in the tarball but
  is not a documented public surface.

### Added

- **`review-plan`** — merged same-model + cross-reference plan review with
  `{{ASK_USER_QUESTION_TOOL}}` at Step 0a (mode picker) and Step 0b
  (cross-ref picker, orthogonal). Detects artifacts under common section
  headings, classifies LOCAL paths vs URLs, runs the 7 internal + 6
  cross-ref checks. Activates a HARD-GATE ("plan corrected, artifacts never
  edited") on cross-ref mode.
- **`review-code`** — same-model adversarial review of a git ref. 7-item
  checklist (logic bugs, race conditions, error handling, schema/migrations,
  API contracts, file/function references, test coverage). Range-aware ref
  validation (triple-dot detected first, then double-dot, then single),
  shape-specific diff command that avoids the `git diff <single-ref>`
  worktree-leak bug.
- **Step 0 mode picker (`local` | `codex` | `both`, default `both`)** in
  both review skills. `both` runs local first (cheap, fast) then codex on
  the CLEANED artifact / SAME captured diff. Honors `--mode=...` for
  non-interactive use.
- **Sealed envelope preservation in `both` mode** — the codex briefing
  receives only the cleaned artifact + external constraints, never the
  local findings or fix log. Anti-framing rule baked into the skill body
  and Red Flags table (cites [arXiv 2603.18740](https://arxiv.org/abs/2603.18740)).
- **`review-code` captured-diff invariant** — both phases consume the same
  `CAPTURED_DIFF` materialized once via the shape-specific git command;
  `git diff` is never re-run. Guarantees byte-identical material across
  reviewers.
- **`{{ASK_USER_QUESTION_TOOL}}` template variable** — resolves to
  `AskUserQuestion tool` on Claude Code and to a descriptive plain-text
  fallback on every other IDE. Documented in `CLAUDE.md`, `AGENTS.md`,
  `docs/kb/gemini-cli-compatibility.md`.
- **Argument contract** documented at the top of both review skill bodies:
  `--mode=local|codex|both|internal`, `--no-cross-ref`, `--cross-ref=...`,
  `--allow-dirty`, plus the non-interactive abort policy.
- **G1+G2+G6 code-quality gates** in the merged review skills, plus a
  self-review block printed before closing.
- **README is fully generator-driven for catalog-coupled content.** Five
  marker pairs are populated from `meta/catalog.yaml` (+ `src/config.js`):
  `IDES_TABLE`, `VERSION_NOTE`, `SKILLS_TABLE`, `SKILL_DETAILS`, `MODULES`.
  The 230-line hand-written `<details>` prose duplicate was deleted.
- **Dashboard data generator** (`scripts/generate-helpview-data.js`) emits
  `src/dashboard/data/skills.generated.ts` consumed by HelpView; subcommands
  now render in the detail panel.
- **`module_meta` block** in catalog (sibling of `modules:`, not a reshape)
  carries per-module `title / version_added / intro / features / notes`
  and is cross-checked against `modules` (no orphans, no missing).
- **`release_highlight` block** in catalog carries the editorial body of
  the versioned `> Note (vX.Y.Z):` callout; version is pulled from
  `package.json` so the two cannot disagree.
- **README static-prose lint** in `scripts/validate-skills.js` fails when
  an `atomic-skills:<name>` mention does not resolve to any catalog entry.
- **Husky pre-commit auto-regenerates docs** when any generator input is
  staged (`meta/catalog.yaml`, `skills/en/**`, `src/config.js`,
  `package.json`, renderer code) and re-stages `README.md` +
  `src/dashboard/data/skills.generated.ts` so the commit captures inputs
  and outputs atomically. Hand-edits to README static sections are
  preserved across regen runs.

### Changed

- `review-plan` Step 0 split into Step 0a (mode picker) + Step 0b
  (cross-ref picker). The two pickers are orthogonal — cross-ref selection
  applies to every mode.
- `review-code` Step 0 simplified to a single mode picker; ref validation
  and diff capture moved to a dedicated "Argument & diff capture contract"
  section that runs BEFORE the picker so abort paths (invalid ref, dirty
  tree without `--allow-dirty`) do not depend on TTY.
- `ACCEPTED_SCHEMA_VERSIONS` narrowed to `{ '0.2' }`.
- Skill catalog: 13 → 11 entries (4 review skills removed, 2 added; net -2).
- Body-↔-catalog parity check enforced; `## Iron Law` heading required
  after normalizing 4 bodies that previously used `## Fundamental Rule`.
- `validate-catalog` (= `validate-skills` + `check-docs`) gated by husky
  pre-commit and GitHub Actions `test.yml` on every push/PR.

### Fixed

- `review-code-with-codex` (later removed in this release) had a Step 2 bug
  where `git rev-parse --verify <ref>` rejected revision-range syntax —
  `main..HEAD` failed even when both endpoints existed. The ref-shape
  detection now lives in the new `review-code`.

### Rationale

Empirically verified across two consecutive sessions (2026-05-21 and
2026-05-22), local self-review and codex cross-review catch DISJOINT sets
of findings — neither subsumes the other (literature: arXiv
[2603.12123](https://arxiv.org/abs/2603.12123),
[2410.21819](https://arxiv.org/abs/2410.21819),
[2604.19049](https://arxiv.org/html/2604.19049v1)). The mode picker encodes
the common workflow with a default and lets the user opt down for
cost-sensitive cases. Local runs first in `both` so cheap issues filter out
before the paid codex pass, and so codex sees a CLEANED artifact without
anchoring on local findings (reverse order would let self-preference bias
contaminate the cross-model invariant).

[Unreleased]: https://github.com/henryavila/atomic-skills/compare/v2.9.0...HEAD
[2.9.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.9.0
[2.8.2]: https://github.com/henryavila/atomic-skills/releases/tag/v2.8.2
[2.8.1]: https://github.com/henryavila/atomic-skills/releases/tag/v2.8.1
[2.8.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.8.0
[2.7.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.7.0
[2.6.1]: https://github.com/henryavila/atomic-skills/releases/tag/v2.6.1
[2.6.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.6.0
[2.5.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.5.0
[2.4.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.4.0
[2.3.1]: https://github.com/henryavila/atomic-skills/releases/tag/v2.3.1
[2.3.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.3.0
[2.2.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.2.0
[2.1.0]: https://github.com/henryavila/atomic-skills/releases/tag/v2.1.0
