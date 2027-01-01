# Route configuration

Reference of the `delegate` skill. The rules and the loop are in the skill itself; this file holds the detail it points to. Step numbers are the steps of its loop.

The route and the review route can also come from files, in three layers:

- **user** — `$ATOMIC_SKILLS_HOME/delegate/config.json` (`~/.atomic-skills` by default).
- **project** — `<repo>/.atomic-skills/delegate.json`, versioned with the project.
- **project-local** — `<repo>/.atomic-skills/delegate.local.json`, personal: keep it out of git with an ignore rule.

For one key, the highest layer that sets it wins: `--route`/`--review-route` of the invocation, then the files, then the built-in route. The files are `user`, `project` and `project-local`; from a linked worktree they are, low to high: user, main-checkout project, worktree project, main-checkout project-local, worktree project-local. `config set --scope project` writes the worktree's file and `--scope project-local` the main checkout's. The project layers are found from `--cwd` through the git common directory; outside git, `--cwd` and its parent directories are walked for `.atomic-skills`.

A file is a JSON object like this (`version`, when present, must be `1`):

```json
{
  "version": 1,
  "orchestrator_family": "anthropic",
  "executor_routes": {
    "default": "hy4-flash,flash,savant,codex,agy",
    "open_design": ["hy4-flash", "flash", "savant", "codex", "agy"],
    "implement": "hy4-flash,flash,savant,codex,agy"
  },
  "review_routes": {
    "default": "codex-review,agy-sonnet-review",
    "tencent": ["flash-review", "savant-review"]
  }
}
```

`executor_routes` takes `default`, `open_design` and each role (`mechanical`, `test`, `implement`, `fix`); `review_routes` takes `default` and each family (`deepseek`, `tencent`, `subquadratic`, `meta`, `openai`, `gemini`, `anthropic`). A route value is a comma-separated string or a list of profile names. When layers merge, object keys merge and a list or a string replaces the lower value. `orchestrator_family` names the family of the orchestrating model (`anthropic` when unset); `route --orchestrator-family` overrides it.

A route must be non-empty and name no profile twice (an alias counts as the profile it names: `deepseek-light` is `flash`). `executor_routes` takes executor profiles only and `review_routes` review profiles only; the short review form is accepted, so `flash` in a review route is read as `flash-review`. `orchestrator_family` is one of the seven families.

A role resolves from its own key, else `default`, else the built-in route; `open_design` resolves from `open_design`, else `default`, never from a role key; a family resolves from its family key, else `review_routes.default`, else the built-in review route (none for `anthropic`).

Each command takes `--cwd`:

```bash
python3 {{ASSETS_PATH}}/delegate.py config show [--json] [--all]
python3 {{ASSETS_PATH}}/delegate.py config get <key>
python3 {{ASSETS_PATH}}/delegate.py config set <key> <value> --scope <user|project|project-local>
python3 {{ASSETS_PATH}}/delegate.py config unset <key> --scope <user|project|project-local>
python3 {{ASSETS_PATH}}/delegate.py config check
```

`show` lists every layer and the keys that are configured (`--all` adds the built-in ones; `--json` prints layers, effective values and sources); `get` prints one effective value; `check` validates every layer and prints how many exist. `get` refuses with exit 2 an unset `executor_routes.default` or `review_routes.default` (they have no single built-in value; name a role or a family instead). `set` and `unset` write one key in one scope under a lock, and they refuse an invalid file instead of overwriting it; both refuse `version`. On the command line a route value is the comma-separated form (`flash,savant`), not a JSON list.

An invalid file is refused with exit 2, naming the file (and the key for a schema error), and does not fall back to a lower layer or the built-in route. A hand edit is read and judged by the next command.

`route` prints where its route came from: `[user]`, `[project]`, `[project local]`, or no bracket for the built-in route. `route` selects the open-design route only with `--open-design` (not with `--risk high`, which only picks the cheap reviewer); `pipeline` fills an omitted `--route` from the config and uses the `open_design` route when `--risk high`, and a `pipeline` without `--review-route` resolves it from the family of the first executor profile. The config never bypasses `--confirmed`, the reviewer family rule, the Savant and Muse warnings, the cheap reviewer yes or the slot limits.
