Review this conversation, save learnings to memory, and commit + push the work.

## Iron Law

NO PUSH WITHOUT FRESH VERIFICATION.
If you did not run `git status` and `git diff` IN THIS execution of the command, you cannot push.

<HARD-GATE>
Resolve the **default branch** via `skills/shared/release-assets/default-branch.md`
(`git symbolic-ref refs/remotes/origin/HEAD`, else fallback `main`|`master`).

If the current branch **is** that default branch:
STOP. **Refuse** to push. Do **NOT** ask to push directly to main/master (or any
other default). There is no confirmation path for a direct push on the default.

Required path instead:
1. Create (or switch to) a work branch off the default.
2. Commit on that work branch (conventional prefixes per
   `skills/shared/release-assets/conventional-commits.md`).
3. Push the **work branch** only (`git push -u origin HEAD`).
4. Open a PR:
   - If `gh` is installed and authenticated (`gh auth status` exits 0): run
     `gh pr create` (base = resolved default branch).
   - Else: STOP with explicit PR instructions — include the pushed branch name,
     the default base, and either the `gh pr create` command to run after auth
     or the GitHub compare/PR URL. Do **not** merge locally into the default.
Auto-merge / merging the PR is out of scope for this skill.
</HARD-GATE>

## Process

### 1. Save learnings to memory

Identify learnings useful for FUTURE sessions:
- Decisions made and their reasons
- Bugs found and their root causes
- Patterns that worked or failed
- User feedback on approach

DO NOT save: context from this conversation that won't be useful later, facts that can
be derived by reading code or `git log`, ephemeral details (temporary branches,
discarded attempts, corrected typos).

If `{{memory_path}}` does not exist, run `as-init-memory` first.
Update existing files instead of creating duplicates.

Write the index only through the script, after the topic file exists. It changes
your entries and no other line, even when another session writes at the same time:
```bash
node "$(cat "$HOME/.atomic-skills/package-root" 2>/dev/null || echo .)/scripts/memory-index.js" set {{memory_path}}MEMORY.md '- [Title](file.md) — one short line'
```
`remove <MEMORY.md> <file.md>` takes an entry out. Exit 3: the index would pass
what Claude Code loads (200 lines or 25000 bytes). Move the detail of the lines
it names to their topic files, shorten them with `set`, then try again.

### 2. Save work in progress

If there is work in progress (brainstorm, plan, artifact, spec),
save it to the corresponding file. Do not leave work only in conversation context.

### 3. Prepare commits

**3a. Gather complete state:**
Run `git status` — list the full output.
Run `git diff --stat` — summary of changes per file.
Run `git diff` — analyze the content of changes.
Run `git log --oneline -5` — see recent commit style.

**3b. Filter files that should NOT be committed:**
Run `git diff --name-only` and analyze each changed file:
- **Sensitive** (NEVER commit without asking): `.env`, `.env.*`, `credentials.*`,
  `*secret*`, `*token*`, `*.pem`, `*.key`
- **Suspicious content:** run `grep -rn "password\|api_key\|secret\|token\|Bearer" <changed files>`
- **Generated files** that should not be in the repo: `node_modules/`, `dist/`,
  `__pycache__/`, `.DS_Store`, `*.log`
- **Unrelated files** to this session's work: if a file appears
  in the diff but was not intentionally modified, DO NOT include it in the commit.
  Ask the user if unsure.

If any sensitive or suspicious files are found: STOP and ask the user.

**3c. Classify and group by logical unit:**
Analyze the remaining files and group by functional affinity.
DO NOT make one giant commit with everything. DO NOT make one commit per file.

Grouping criteria (from most specific to most general):
1. **Same feature/fix:** files implementing the same functionality together
2. **Same layer:** if there's no clear feature, group by nature:
   - Memory (`{{memory_path}}`) = separate commit
   - Documentation (`docs/`) = separate commit
   - Code/commands = separate commit
   - Config/infra = separate commit
   - Tests = together with the code they test
3. **If EVERYTHING is the same nature:** 1 commit is sufficient

**3c.5. Format code (if applicable):**
If the project has a formatter configured (check `CLAUDE.md`, `package.json` scripts,
`composer.json` scripts, `pyproject.toml`, or `Makefile`):
- Run the formatter on changed files (e.g., `pint --dirty`, `prettier --write`, `black`)
- If the formatter changed files, include the changes in the corresponding commit
- If no formatter is configured: skip this step

Present the commit plan for review:
> Planned commits:
> 1. `feat: [description]` — files: [list]
> 2. `docs: [description]` — files: [list]
> Proceed?

**3d. Execute commits:**
For each group, run `git add <group files>` followed by `git commit`.
Descriptive messages with conventional prefixes per
`skills/shared/release-assets/conventional-commits.md` (feat, fix, perf, docs,
refactor, …).
NEVER use `git add .` or `git add -A` — always name files explicitly.

### 4. Push

Run `git status` — confirm it's clean after commits.
Check the current branch with `git branch --show-current`.
Resolve the default branch per
`skills/shared/release-assets/default-branch.md` (`origin/HEAD`, else
`main`|`master`) and apply the HARD-GATE above when on that default — refuse
push; branch + `gh pr create` (or stop with explicit PR instructions).
Only when **not** on the default: run `git push` for the current branch.
Run `git status` again — confirm the push was accepted.

## Closing

Report:
- Learnings saved: which memory files were changed
- Commits: count, messages, branch
- Push: final status (success/failure)
- If something failed: describe the error and suggest a fix

## Red Flags

- "I'll rewrite MEMORY.md by hand, it's one line"
- "I'll push without checking, I already know it's fine"
- "It's just a small file, no need for git status"
- "I'll include the .env because the user didn't mention secrets"
- "I'll push to main, it's just a quick fix"
- "Ask if they want to push directly to main"
- "I don't need to separate commits, it's all related"
- "I've already seen the diff mentally, no need to run git diff"
- "I'll use git add . to be faster"
- "That unrelated file should probably be committed too"
- "The code is already formatted, I don't need to run the formatter"

If you thought any of the above: STOP. Run the verification you were skipping.
