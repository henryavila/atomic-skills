Standardize this project's memory to `{{memory_path}}` (canonical, versioned in git).

Announce when starting: "I will standardize this project's memory to `{{memory_path}}`."

## Iron Law

NO DELETION WITHOUT CONFIRMED BACKUP.
Original memory directories can only be removed AFTER confirming that
ALL files were successfully copied to `{{memory_path}}`.
Confirm = run `ls` on both directories and compare.

## Critical Context — How Claude Code Reads Memory

Moving files to `{{memory_path}}` does NOT make Claude Code read them — by default
it loads `~/.claude/projects/{project_dir}/memory/MEMORY.md`. Connecting the
canonical path needs explicit wiring (`autoMemoryDirectory`, or a fragile
redirect). The full derivation + both connection paths live in
`skills/shared/memory-assets/connect.md` § *Critical Context*; Process step 5
executes them.

## MEMORY.md Limits

- Only the first **200 lines** or **25000 bytes** load at startup; the rest is **silently cut**
- Topic files are read on demand

## Process

### 1. Detect existing memory and resolve paths

Resolve this project's auto-memory path:
```bash
PROJECT_DIR=$(pwd | sed 's|/|-|g; s|^-||')
AUTO_MEMORY_DIR="$HOME/.claude/projects/-${PROJECT_DIR}/memory"
echo "Default auto-memory: $AUTO_MEMORY_DIR"
ls "$AUTO_MEMORY_DIR" 2>/dev/null
```

Resolve the absolute path for the canonical memory:
```bash
CANONICAL_PATH=$(realpath {{memory_path}} 2>/dev/null || echo "$(pwd)/{{memory_path}}")
echo "Canonical memory: $CANONICAL_PATH"
```

Scan known locations:
- `{{memory_path}}`
- `.memory/`
- `docs/memory/`
- `$AUTO_MEMORY_DIR` — default auto-memory (may have content)

Search for references and existing configurations:
```bash
{{GREP_TOOL}} -r "memory\|autoMemoryDirectory" CLAUDE.md AGENTS.md .claude/settings*.json ~/.claude/settings.json 2>/dev/null
```

If you find unexpected directories, list them and ask the user.

### 2. Present findings and request confirmation

**If no memory was found in any location:**
Inform the user and skip directly to step 4 (create memory from scratch).

**If memory was found:** list with origin, file count, and total size.

Present as Structured Options:

> Found memory in:
> 1. `.memory/` (8 files, 12KB)
> 2. `$AUTO_MEMORY_DIR` (3 files, 4KB) — Claude Code auto-memory
>
> Options:
> A) Migrate everything to `{{memory_path}}`
> B) Select which to migrate
> C) Cancel

Wait for a response before proceeding.

### 3. Migrate files

- Create `{{memory_path}}` if it does not exist
- Copy the approved files to `{{memory_path}}`
- If there are multiple `MEMORY.md` files, merge them into a single index
- Run `ls` on the destination to confirm all files arrived

<HARD-GATE>
DO NOT remove the original directories yet.
Removal only happens in step 8, after ALL validation.
If the user asks to remove now: explain that validation
ensures safety and removal comes at the end.
</HARD-GATE>

### 4. Organize content

- **Already has structure** (multiple thematic files): preserve as-is
- **No memory at all**: create `{{memory_path}}MEMORY.md` with an empty index
- **Single blob** (one giant file with everything mixed): separate into thematic
  files grouped by affinity. Descriptive names matching the domain.
  Only mandatory file: `MEMORY.md` as the index.

Add index entries, and check the size, only with this script (call it `$INDEX`):
```bash
node "$(cat "$HOME/.atomic-skills/package-root" 2>/dev/null || echo .)/scripts/memory-index.js" check {{memory_path}}MEMORY.md
```
`set <MEMORY.md> '- [Title](file.md) — text'` writes one entry. Exit 3 means over
the limit, and names the lines whose detail belongs in topic files.

### 5. Connect to Claude Code

Wire the canonical path so Claude Code actually reads it: {{READ_TOOL}}
`skills/shared/memory-assets/connect.md` § *Step 5 — Connect to Claude Code* and
follow it — detect the IDE, then check/set `autoMemoryDirectory` in
`.claude/settings.local.json` (Path A, recommended) or create the redirect
(Path B); skip for non-Claude IDEs.

### 6. Update project instructions

- If the project's instruction file does NOT exist: create it with a memory section
- If it ALREADY exists AND `autoMemoryDirectory` was configured (step 5A):
  DO NOT add memory instructions — Claude already reads it automatically.
  Every line in CLAUDE.md costs tokens in EVERY session.
- If it ALREADY exists AND using redirect (step 5B) or other IDE:
  Add the minimum:
  ```
  ## Memory
  Consult `{{memory_path}}MEMORY.md` before implementing.
  Update memory when learning something relevant for future sessions.
  ```

### 7. Update broken references

Run `{{GREP_TOOL}} -r` on the old memory paths throughout the entire project.

- **Operational files** (project instructions, agent configs):
  update references to `{{memory_path}}`
- **Historical docs** (plans, designs, specs): list the references
  but DO NOT change without asking — they are historical records

### 8. Validation and cleanup

Verify by running each command (not just "verify"):

- Run `ls {{memory_path}}` — should show the migrated files
- Run `$INDEX check {{memory_path}}MEMORY.md` — exit 0
- Verify the Claude Code connection:
  - If autoMemoryDirectory: `{{GREP_TOOL}} autoMemoryDirectory .claude/settings*.json ~/.claude/settings.json`
  - If redirect: `cat "$AUTO_MEMORY_DIR/MEMORY.md" 2>/dev/null | head -5`
- Verify that project instructions DO NOT have redundant memory instructions
  (if autoMemoryDirectory was configured)

If EVERYTHING passed: remove the original directories (the ones that were migrated).
For each directory to remove, list the full path and ask for confirmation:

> Remove original directory `.memory/`? (files are already in `{{memory_path}}`)
> Type "remove" to confirm.

## Closing

Present report:
- Files migrated: [count] from [origin(s)]
- MEMORY.md: [lines and bytes, from `check`]
- Claude Code connection: [autoMemoryDirectory / redirect / not configured]
- Project instructions: [created/updated/not needed]
- References updated: [which files]
- Directories removed: [which]
- Problems found: [if any]

## Red Flags

- "I'll remove the original directory before validating"
- "The content was probably copied, I don't need to test"
- "The project instructions should already have the reference, I don't need to check"
- "I'll edit a historical doc to update the path"
- "That unexpected memory directory is probably not important"
- "I don't need to check autoMemoryDirectory, Claude will find it"
- "I'll add memory instructions to CLAUDE.md even with autoMemoryDirectory configured"
- "The settings.local.json should already exist, I don't need to check"

If you thought any of the above: STOP. Run the verification you were skipping.

## Rationalization

| Temptation | Reality |
|-----------|---------|
| "Claude reads .ai/memory/ by default" | It does NOT. Needs autoMemoryDirectory or redirect |
| "Relative path works in autoMemoryDirectory" | Absolute path only. Run `realpath` to obtain it |
| "I'll create settings.local.json without checking if it exists" | If it exists, add the key. If not, create. Always check |
| "The redirect is good enough" | Redirect breaks when new files are created. autoMemoryDirectory is definitive |
| "The index is short, I won't reach the limit" | Long lines pass 25000 bytes first. Run `check` |
