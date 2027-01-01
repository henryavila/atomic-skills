# Integrator file of this repository

Copy this file to `.ci-queue/integrador.md` at the root of the repository and fill every section. The skill `/atomic-skills:integrator` reads it at the start of each round and stops without it. It reads each section by its heading: keep the headings as they are, and change only what is under them. A section the round needs and finds empty stops the round with a message to the operator.

The values below are examples. Replace each one with this repository's.

## Repository

- Remote: `origin`
- Base branch: `main`
- GitHub: `owner/name`

## Labels

The skill names each label by its key; the name is this repository's. Create each one with `gh label create` before the first round.

| Key | Label | Meaning |
|---|---|---|
| `ready` | `integrate` | The implementer opened the pull request and asks for integration |
| `integrating` | `integrating` | The pull request is inside an open integration pull request |
| `integration` | `integration` | The integration pull request; only the integrator opens one |
| `blocked` | `integrate-blocked` | The integrator cannot take it alone; the comment says why |
| `queue` | `queue` | The CI queue takes the pull request |
| `queue_failed` | `queue-failed` | The queue's CI was red; its comment names the jobs |
| `queue_conflict` | `queue-conflict` | The queue could not merge it with the base branch |

## Integration branch

- Prefix: `integration/` (the queue's target for this repository takes only branches with this prefix, drafts included)
- Stamp: `YYYYMMDD-HHMM`, in the operator's time zone

## Delivery note

The implementer writes it in the pull request body, from `.github/pull_request_template.md`. A pull request without these headings goes to `blocked`.

- Plan or issue
- What changes
- What must not break
- Generated files and how to regenerate each
- Gate output and Hy4 verdict
- What is checked only by hand

## Gate

Run on the host, on the integration branch. Pick every area the merged changes touch.

| Area | Paths | Command |
|---|---|---|
| backend | `api/` | `bash scripts/qa.sh changed` |
| frontend | `web/` | `npm --prefix web test` |
| everything | any other path | `bash scripts/qa.sh full` |

Notes on the modes: `changed` compares with `origin/main`; on a branch already pushed, set `QA_BASE=origin/main`.

## Not covered by the gate

Only the queue's CI proves these; name them in the integration pull request body.

- Layout and smoke tests
- Database migrations against Postgres
- The debt ratchet against the base branch

## Generated files

Never resolve one of these by hand: run its command and commit the result.

| File | Command |
|---|---|
| `qa/debt/*.tsv` | `python3 -I qa/ratchet.py lower` |
| `web/app/types/api/*.ts` | `npm --prefix web run gen:api` |

## Conflict rules

| File | How to resolve |
|---|---|
| `docs/to-validate.md` | Keep the sections of both sides |
| `.ai/memory/MEMORY.md` | Keep the lines of both sides |
| `CHANGELOG.md` | Keep the entries of both sides under `[Unreleased]` |

## Review

- Project (`--project` of the delegate runner): `name`
- Profile (`--profile`): `hy4-flash-review`

## Hotfix

A production hotfix with the operator's yes goes straight to the base branch, after the gate of the area it touches. The queue rebuilds the running batch on the new base by itself; the integrator acts only on `queue-conflict`.

## Forbidden here

Beyond what the skill already forbids (publishing, `gh pr merge`, pushing to the base branch outside an approved hotfix, rewriting another session's branch, cancelling a queue run):

- Touching the `v1` branches
- Writing under `production/`

## Notice

- Round interval: `20m`
- The app's pull request monitor wakes the session on a red `ci-queue` status: `not proven` (until it is proven in this repository, the round on the interval is the only notice)
