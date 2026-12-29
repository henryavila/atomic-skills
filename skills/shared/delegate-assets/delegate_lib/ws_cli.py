"""`delegate.py workstream` — the command surface of the versioned workstream store."""
import functools
import json
import os
import shutil
import sys
from pathlib import Path

from delegate_lib.config import CLAUDE_REVIEWS, MUSE_PROFILES, MUSE_WARNING
from delegate_lib.model_policy import check_one_cheap_reviewer
from delegate_lib.core import common_dir_path, git, repo_identity, usage_error
from delegate_lib.ws_approval import (
    approval_profiles, latest_approval, message_sha256, message_text, refuse_stale_answer,
)
from delegate_lib.ws_advance import advance_card, advance_step
from delegate_lib.ws_batch import batch_value, members, open_batch, summary_lines
from delegate_lib.ws_home import create_home
from delegate_lib.ws_items import (
    AGENT_DOES, ITEM_ID_RE, build_item, fold_events, item_problems,
)
from delegate_lib.ws_loose import loose_ends
from delegate_lib.ws_next import next_result
from delegate_lib.ws_pr import read_pr_facts
from delegate_lib.ws_render import render_next_text, render_status_text, write_status_file
from delegate_lib.ws_state import (
    CLOSED_STATES, compute_states, load_facts, load_milestone, milestone_add_refusal,
    triaged_ids, untriaged_messages,
)
from delegate_lib.ws_store import (
    current_git_context, read_events, read_inbox, read_registries, read_registry,
    registry_dir, repo_slug, resolved_path, unpushed_count, workstream_folder,
    workstream_lock, write_event, write_events, write_registry,
)


def require_slug():
    slug = repo_slug(os.getcwd())
    if not slug:
        usage_error("not inside a git repository")
    return slug


def _has_close(events):
    return any(event.get("type") == "workstream_closed" for event in events)


def _is_closed(home, ws_id):
    events, _ = read_events(home, ws_id)
    return _has_close(events)


def refuse_missing(events, ws_id, home):
    if not events:
        usage_error('workstream "%s" has no readable events in %s: the worktree was '
                    "removed or is on another branch" % (ws_id, home))


def open_events(home, ws_id):
    """The events of a workstream that takes writes; exit 2 when it does not."""
    events, _ = read_events(home, ws_id)
    refuse_missing(events, ws_id, home)
    if _has_close(events):
        usage_error('workstream "%s" is closed' % ws_id)
    return events


def open_candidates(slug):
    return [ws_id for ws_id, reg in read_registries(slug)
            if not _is_closed(reg["home"], ws_id)]


def _resolve_registered_match(registries, top_resolved, branch):
    """Match current worktree top-level first, then current branch, across all registered entries."""
    if top_resolved:
        for ws_id, reg in registries:
            if resolved_path(reg.get("home")) == top_resolved:
                return ws_id, reg["home"]
    if branch:
        for ws_id, reg in registries:
            if reg.get("branch") == branch:
                return ws_id, reg["home"]
    return None


def resolve_workstream(slug, explicit):
    ws_id = explicit or os.environ.get("ATOMIC_SKILLS_WORKSTREAM")
    if ws_id:
        if not valid_id(ws_id):
            usage_error("invalid workstream id: use 1 to 64 letters, digits, dots, underscores or hyphens")
        registry = read_registry(slug, ws_id)
        home = registry.get("home") if registry else None
        if not home:
            usage_error('workstream "%s" is not registered for this repository' % ws_id)
        return ws_id, home
    top_resolved, branch = current_git_context()
    matched = _resolve_registered_match(read_registries(slug), top_resolved, branch)
    if matched:
        return matched
    candidates = open_candidates(slug)
    if len(candidates) == 1:
        return candidates[0], read_registry(slug, candidates[0])["home"]
    if not candidates:
        usage_error("no open workstream for this repository; run workstream init")
    usage_error("several workstreams are open: %s; pass --workstream" % ", ".join(candidates))


def writes_open_workstream(command):
    """Run `command(a, slug, ws_id, home)` under the event lock of an open workstream.

    The fixed binding also resolves a closed workstream, so its state can be
    read. A write there would be lost, so it is refused. What the command
    checks (a message not used yet, an item still open) holds when it writes.
    """
    @functools.wraps(command)
    def run(a):
        slug = require_slug()
        ws_id, raw_home = resolve_workstream(slug, a.workstream)
        home = Path(raw_home)
        with workstream_lock(home, ws_id):
            open_events(home, ws_id)
            command(a, slug, ws_id, home)
    return run


def _resolve_home(a):
    cwd = Path.cwd()
    if a.home:
        home = Path(a.home).expanduser()
        if not home.is_absolute():
            home = cwd / home
    else:
        top = git(str(cwd), "rev-parse", "--show-toplevel")
        if not top:
            usage_error("not inside a git repository")
        home = Path(top)
    home = home.resolve()
    if not home.is_dir():
        usage_error("--home %s is not a directory" % home)
    if common_dir_path(str(home)) != common_dir_path(str(cwd)):
        usage_error("--home %s is not in the same repository" % home)
    return home


def _init_branch(home):
    branch = git(str(home), "rev-parse", "--abbrev-ref", "HEAD")
    if not branch or branch == "HEAD" or "\n" in branch:
        usage_error("cannot read checked-out branch of --home %s (detached HEAD or unreadable)" % home)
    return branch


def _check_init_conflicts(slug, home, branch):
    resolved_home = str(home)
    for existing_id, reg in read_registries(slug):
        if resolved_path(reg.get("home")) == resolved_home:
            usage_error('worktree %s is already registered to workstream "%s"'
                        % (home, existing_id))
        if reg.get("branch") == branch:
            usage_error('branch "%s" is already registered to workstream "%s"'
                        % (branch, existing_id))


def _init_home(a, slug):
    """The worktree that keeps the folder: the one named, the current one, or a new one."""
    if a.home_branch and not a.create_home:
        usage_error("--home-branch needs --create-home")
    if not a.create_home:
        return _resolve_home(a)
    if a.home:
        usage_error("--home names an existing worktree and --create-home makes one: pass one of them")
    return create_home(os.getcwd(), a.id, a.home_branch, a.integration_ref,
                       lambda home, branch: _check_init_conflicts(slug, home, branch))


def cmd_init(a):
    slug = require_slug()
    if not valid_id(a.id):
        usage_error("invalid workstream id: use 1 to 64 letters, digits, dots, underscores or hyphens")
    if a.max_parallel is not None and a.max_parallel < 1:
        usage_error("--max-parallel must be an integer of at least 1")
    if registry_dir(slug, a.id).exists():
        usage_error('workstream "%s" already exists' % a.id)
    home = _init_home(a, slug)
    if workstream_folder(home, a.id).exists():
        usage_error('workstream "%s" already exists' % a.id)
    branch = _init_branch(home)
    _check_init_conflicts(slug, home, branch)
    write_registry(slug, a.id, home, branch)
    data = {
        "goal": a.goal,
        "done_when": a.done_when,
        "integration_ref": a.integration_ref,
        "policy": {"max_parallel": a.max_parallel, "push": a.push,
                   "store_messages": False, "agent_does": list(a.agent_does or [])},
    }
    write_event(home, a.id, "workstream_created", data, write_status_file)
    print("workstream %s created in %s" % (a.id, home))


def valid_id(value):
    return bool(value) and ITEM_ID_RE.fullmatch(value) is not None


def _copy_cards(home, ws_id, a):
    cards = workstream_folder(home, ws_id) / "cards"
    for dest, suffix in (("card", ".md"), ("review_card", ".review.md")):
        raw = getattr(a, dest, None)
        if not raw:
            continue
        cards.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(raw, cards / ("%s%s" % (a.id, suffix)))


@writes_open_workstream
def cmd_add(a, _slug, ws_id, home):
    # Under the lock: the open batch read here is still open when the item is written.
    events, _ = read_events(home, ws_id)
    definition, items = fold_events(events)
    problems = item_problems(a, a.item_type, items)
    refusal = milestone_add_refusal(a, definition, home)
    if refusal:
        problems.append(refusal)
    if problems:
        for problem in problems:
            print("delegate: %s" % problem, file=sys.stderr)
        sys.exit(2)
    _copy_cards(home, ws_id, a)
    item = build_item(a, a.item_type)
    batch = open_batch(events)
    if batch and not a.next:
        item["batch"] = batch["id"]
    writes = [("item_created", {"item": item})]
    if item.get("origin"):
        writes.append(("triaged", {"ids": [str(item["origin"])],
                                   "to": {"item": item["id"]}}))
    write_events(home, ws_id, writes, write_status_file)
    print("item %s added to %s" % (item["id"], ws_id))


def _load(home, ws_id):
    events, skipped = read_events(home, ws_id)
    definition, items = fold_events(events)
    return events, skipped, definition, items


def load_workstream(slug, home, ws_id, with_pr=False):
    """Events, skipped names, definition, items and computed states of one workstream.

    The one loader of the command surface and of `pipeline`: every reader that
    needs more than the raw events goes through it. `with_pr` is explicit: only
    `status`, `next` and `advance` ask `gh`; the hook and `STATUS.md` never do.
    """
    events, skipped, definition, items = _load(home, ws_id)
    facts = load_facts(slug, home, ws_id)
    if any(item.get("milestone_card") for item in items):
        facts["milestone_map"], facts["subjects"] = load_milestone(
            home, definition.get("integration_ref"))
    states = compute_states(definition, items, events, facts)
    if with_pr:
        states = compute_states(definition, items, events, facts,
                                read_pr_facts(home, items, states))
    return events, skipped, definition, items, states


def current_loose_ends(events, ws_id):
    """The open loose ends of the repository this command runs in."""
    return loose_ends(events, repo_identity(os.getcwd()), ws_id)


def next_payload(target, loaded, states, refresh=False):
    """The `next` answer, for the command and for a refusal that prints it.

    `target` is `(slug, ws_id, home)` and `loaded` is `(events, skipped,
    definition, items)`. With an open batch, `refresh` lets the command ask
    `gh` for its package PR, as `batch close` does.
    """
    slug, ws_id, _ = target
    events, skipped, definition, items = loaded
    ctx = {"ws_id": ws_id, "events": events, "inbox": read_inbox(slug, ws_id),
           "loose_ends": current_loose_ends(events, ws_id), "scope": None}
    batch = open_batch(events)
    if batch is not None:
        ctx["scope"] = [item.get("id") for item in members(batch, items)]
        value = batch_value(target, (events, skipped), items, refresh)
        ctx["close_reasons"] = value["reasons"] if value else []
    return next_result(definition, items, states, ctx)


def _item(items, item_id):
    for item in items:
        if item.get("id") == item_id:
            return item
    return None


def _require_item(items, item_id):
    item = _item(items, item_id)
    if item is None:
        usage_error('item "%s" names no item in this workstream' % item_id)
    return item


def _triage_destination(a, items):
    chosen = [value for value in (a.no_demand, a.covered_by, a.other_workstream) if value]
    if len(chosen) != 1:
        usage_error("triage needs exactly one of --no-demand, --covered-by or --other-workstream")
    if a.covered_by:
        _require_item(items, a.covered_by)
        return {"item": a.covered_by}
    if a.other_workstream:
        if not valid_id(a.other_workstream):
            usage_error("invalid workstream id: use 1 to 64 letters, digits, dots, underscores or hyphens")
        return {"workstream": a.other_workstream}
    return {"no_demand": True}


def _triage_ids(raw_ids, messages, inbox_states, triaged, loose_keys):
    ids = []
    for raw in raw_ids:
        value = str(raw)
        if value in messages:
            if value in triaged:
                usage_error('"%s" is already triaged' % value)
        elif value in inbox_states:
            if inbox_states[value] != "untriaged":
                usage_error('"%s" is already closed' % value)
        elif value in loose_keys:
            pass
        elif value in triaged:
            usage_error('"%s" is already triaged' % value)
        else:
            usage_error('"%s" names no inbox message, inbox item or loose end' % value)
        if value not in ids:
            ids.append(value)
    return ids


@writes_open_workstream
def cmd_triage(a, slug, ws_id, home):
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    messages = {str(message["id"]) for message in read_inbox(slug, ws_id)
                if message.get("id")}
    inbox_states = {item["id"]: (states.get(item["id"]) or {}).get("state")
                    for item in items
                    if item.get("type") == "inbox" and item.get("id")}
    triaged = triaged_ids(events)
    loose_keys = {entry["key"] for entry in current_loose_ends(events, ws_id)}
    ids = _triage_ids(a.ids, messages, inbox_states, triaged, loose_keys)
    write_event(home, ws_id, "triaged",
                {"ids": ids, "to": _triage_destination(a, items)}, write_status_file)
    print("triaged %d message(s)" % len(ids))


def _message_by_id(inbox, message_id):
    for message in inbox:
        if str(message.get("id")) == message_id:
            return message
    return None


def consume_message(slug, ws_id, events, message_id):
    """Look up `message_id` in the inbox and refuse reuse after any triage/decide/approve."""
    message = _message_by_id(read_inbox(slug, ws_id), message_id)
    if message is None:
        usage_error('message "%s" is not in the inbox' % message_id)
    if message_id in triaged_ids(events):
        # Executor choice: single-use refusal wording when message id was already triaged.
        usage_error('message "%s" was already used' % message_id)
    return message


def open_decision(items, states, item_id):
    """The decision `item_id` names, still open; exit 2 when it is anything else."""
    item = _require_item(items, item_id)
    if item.get("type") != "decision":
        usage_error('item "%s" is not a decision' % item_id)
    state = (states.get(item_id) or {}).get("state")
    if state == "answered":
        usage_error('decision "%s" is already answered' % item_id)
    if state in CLOSED_STATES:
        usage_error('decision "%s" is already closed' % item_id)
    return item


@writes_open_workstream
def cmd_decide(a, slug, ws_id, home):
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    open_decision(items, states, a.decision)
    message = consume_message(slug, ws_id, events, a.message)
    refuse_stale_answer(events, a.decision, message)
    data = {
        "item": a.decision,
        "answer": a.answer,
        "message": a.message,
        "message_sha256": message_sha256(message),
    }
    policy = definition.get("policy") if isinstance(definition.get("policy"), dict) else {}
    if policy.get("store_messages"):
        data["text"] = message_text(message)
    write_events(home, ws_id, [
        ("decided", data),
        ("triaged", {"ids": [a.message], "to": {"decision": a.decision}}),
    ], write_status_file)
    print("decision %s answered" % a.decision)


@writes_open_workstream
def cmd_approve(a, slug, ws_id, home):
    events, _, definition, _, _ = load_workstream(slug, home, ws_id)
    message = consume_message(slug, ws_id, events, a.message)
    route = approval_profiles(a.route)
    review_route = approval_profiles(a.review_route, review=True)
    check_one_cheap_reviewer(review_route)
    if any(p in CLAUDE_REVIEWS for p in review_route) and not a.allow_claude_review:
        usage_error("claude-review needs --allow-claude-review: pass it only after the "
                    "operator said yes to a Claude review")
    muse = [p for p in route + review_route if p in MUSE_PROFILES]
    if muse and not a.allow_muse:
        usage_error(f"{MUSE_WARNING}. The route names {', '.join(muse)}: approve it only when the "
                    "operator asked for Muse by name, after showing them this warning, and pass --allow-muse")
    data = {
        "route": route,
        "review_route": review_route,
        "allow_claude_review": bool(a.allow_claude_review),
        "allow_muse": bool(a.allow_muse),
        "message": {"id": a.message, "sha256": message_sha256(message)},
    }
    policy = definition.get("policy") if isinstance(definition.get("policy"), dict) else {}
    if policy.get("store_messages"):
        data["text"] = message_text(message)
    write_events(home, ws_id, [
        ("approved", data),
        ("triaged", {"ids": [a.message], "to": {"approved": a.message}}),
    ], write_status_file)
    print("route approved with %s" % ", ".join(route + review_route))


@writes_open_workstream
def cmd_done(a, slug, ws_id, home):
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    item = _require_item(items, a.item)
    if item.get("type") not in ("wait", "operator_task"):
        usage_error('item "%s" is a %s, not a wait or operator_task' % (a.item, item.get("type")))
    if (states.get(a.item) or {}).get("state") in CLOSED_STATES:
        usage_error('item "%s" is already closed' % a.item)
    write_event(home, ws_id, "item_closed", {"item": a.item, "note": a.note},
                write_status_file)
    print("item %s closed" % a.item)


@writes_open_workstream
def cmd_drop(a, slug, ws_id, home):
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    _require_item(items, a.item)
    if (states.get(a.item) or {}).get("state") in CLOSED_STATES:
        usage_error('item "%s" is already closed' % a.item)
    write_event(home, ws_id, "item_dropped", {"item": a.item, "reason": a.reason},
                write_status_file)
    print("item %s dropped" % a.item)


def cmd_close(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    with workstream_lock(home, ws_id):
        _close(slug, ws_id, home)


def _close(slug, ws_id, home):
    """Check and record the close under the lock, so no event lands in between."""
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    refuse_missing(events, ws_id, home)
    if _has_close(events):
        usage_error('workstream "%s" is already closed' % ws_id)
    open_items = [item.get("id") for item in items
                  if (states.get(item.get("id")) or {}).get("state") not in CLOSED_STATES]
    untriaged = untriaged_messages(read_inbox(slug, ws_id), events)
    loose = current_loose_ends(events, ws_id)
    if open_items or untriaged or loose:
        if open_items:
            print("open items: " + ", ".join(open_items))
        if untriaged:
            print("untriaged messages: " + ", ".join(str(value["id"]) for value in untriaged))
        if loose:
            print("loose ends: " + ", ".join(entry["key"] for entry in loose))
        sys.exit(1)
    write_event(home, ws_id, "workstream_closed", {}, write_status_file)
    print("workstream %s closed" % ws_id)


@writes_open_workstream
def cmd_card(a, slug, ws_id, home):
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    item = _require_item(items, a.item)
    if item.get("type") != "card":
        usage_error('item "%s" is a %s, not a card' % (a.item, item.get("type")))
    state = (states.get(a.item) or {}).get("state")
    if state in CLOSED_STATES:
        usage_error('item "%s" is already closed' % a.item)
    if not Path(a.card).is_file():
        usage_error("--card file not found: %s" % a.card)
    if a.review_card and not Path(a.review_card).is_file():
        usage_error("--review-card file not found: %s" % a.review_card)
    cards = workstream_folder(home, ws_id) / "cards"
    cards.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(a.card, cards / ("%s.md" % a.item))
    data = {"item": a.item, "card": "%s.md" % a.item}
    if a.review_card:
        shutil.copyfile(a.review_card, cards / ("%s.review.md" % a.item))
        data["review_card"] = "%s.review.md" % a.item
    write_event(home, ws_id, "card_attached", data, write_status_file)
    print("card %s attached" % a.item)


def status_view(slug, ws_id, home, with_pr=False):
    """Everything `workstream status` shows: events, skipped names, definition, items, states."""
    events, skipped, definition, items, states = load_workstream(
        slug, home, ws_id, with_pr=with_pr)
    untriaged = untriaged_messages(read_inbox(slug, ws_id), events)
    return events, skipped, definition, items, states, untriaged


def next_view(slug, ws_id, home, with_pr=False):
    """The `workstream next` answer for one workstream."""
    events, skipped, definition, items, states = load_workstream(
        slug, home, ws_id, with_pr=with_pr)
    return next_payload((slug, ws_id, home), (events, skipped, definition, items), states,
                        refresh=with_pr)


def cmd_status(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    events, skipped, definition, items, states, untriaged = status_view(
        slug, ws_id, home, with_pr=True)
    approval = latest_approval(events)
    value = {"id": ws_id}
    value.update(definition)
    value["approval"] = approval
    rendered = []
    for item in items:
        copy = dict(item)
        info = states.get(item.get("id")) or {}
        copy["state"] = info.get("state")
        copy["blocked"] = info.get("blocked")
        for key in ("ci", "url", "number"):
            if key in info:
                copy[key] = info[key]
        if info.get("blocked_reason"):
            copy["blocked_reason"] = info["blocked_reason"]
        rendered.append(copy)
    value.update({
        "home": str(home),
        "items": rendered,
        "skipped_events": skipped,
        "unpushed": unpushed_count(home, ws_id),
        "untriaged_messages": [str(message["id"]) for message in untriaged],
        "loose_ends": current_loose_ends(events, ws_id),
    })
    batch = batch_value((slug, ws_id, home), (events, skipped), items, refresh=True)
    if batch:
        value["batch"] = batch
    if a.json:
        print(json.dumps(value, ensure_ascii=False))
        return
    print(render_status_text(definition, items, states, {
        "untriaged": untriaged, "skipped": skipped, "loose_ends": value["loose_ends"],
        "approval": approval}))
    if batch:
        print("\n".join(summary_lines(batch)))


def cmd_next(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    result = next_view(slug, ws_id, home, with_pr=True)
    read = read_events(home, ws_id)
    batch = batch_value((slug, ws_id, home), read, fold_events(read[0])[1])
    if batch:
        result["batch"] = batch
    if a.json:
        print(json.dumps(result, ensure_ascii=False))
        return
    print(render_next_text(result))
    if batch:
        print("\n".join(summary_lines(batch)))


def _refuse_advance(message, next_text):
    print("delegate: " + message, file=sys.stderr)
    print(next_text, file=sys.stderr)
    sys.exit(2)


def cmd_advance(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    events, skipped, definition, items, states = load_workstream(
        slug, home, ws_id, with_pr=True)
    item = _require_item(items, a.item)
    if item.get("type") != "card":
        usage_error('item "%s" is a %s, not a card' % (a.item, item.get("type")))
    info = states.get(a.item) or {}
    step = advance_step(info, definition)
    if step is None:
        next_text = render_next_text(
            next_payload((slug, ws_id, home), (events, skipped, definition, items), states))
        _refuse_advance('item "%s" in state %s calls for no step' % (a.item, info.get("state")),
                        next_text)
    result = advance_card(step, {"item": item, "info": info, "home": home,
                                 "ws_id": ws_id, "definition": definition})
    print("advanced %s: %s %s" % (a.item, step, result))


def _add_definition_parsers(commands):
    """Register `init` and `add`, the two commands that define the workstream."""
    init = commands.add_parser("init")
    init.add_argument("id")
    init.add_argument("--goal", required=True)
    init.add_argument("--done-when", required=True)
    init.add_argument("--home")
    init.add_argument("--create-home", action="store_true",
                      help="cut the home worktree in <repo>-delegate/<id>")
    init.add_argument("--home-branch", help="branch of the new home; default workstream/<id>")
    init.add_argument("--integration-ref", default="origin/main")
    init.add_argument("--max-parallel", type=int, default=2)
    init.add_argument("--push", choices=("manual", "always"), default="manual")
    init.add_argument("--agent-does", action="append",
                      choices=AGENT_DOES,
                      default=[])
    init.set_defaults(f=cmd_init)

    add = commands.add_parser("add")
    add.add_argument("item_type", metavar="type")
    add.add_argument("--id", required=True)
    add.add_argument("--title", required=True)
    add.add_argument("--workstream")
    add.add_argument("--origin")
    add.add_argument("--deps")
    add.add_argument("--role")
    add.add_argument("--route")
    add.add_argument("--review-route")
    add.add_argument("--gate")
    add.add_argument("--card")
    add.add_argument("--review-card")
    add.add_argument("--branch")
    add.add_argument("--worktree")
    add.add_argument("--files", action="append")
    add.add_argument("--milestone-card")
    add.add_argument("--option", action="append")
    add.add_argument("--recommendation")
    add.add_argument("--every-round", action="store_true")
    add.add_argument("--until-date")
    add.add_argument("--until-item")
    add.add_argument("--condition")
    add.add_argument("--text")
    add.add_argument("--next", action="store_true")
    add.set_defaults(f=cmd_add)


def add_workstream_parser(sub):
    workstream = sub.add_parser("workstream")
    commands = workstream.add_subparsers(dest="workstream_cmd", required=True)

    _add_definition_parsers(commands)

    status = commands.add_parser("status")
    status.add_argument("--workstream")
    status.add_argument("--json", action="store_true")
    status.set_defaults(f=cmd_status)

    triage = commands.add_parser("triage")
    triage.add_argument("ids", nargs="+")
    triage.add_argument("--no-demand", action="store_true")
    triage.add_argument("--covered-by")
    triage.add_argument("--other-workstream")
    triage.add_argument("--workstream")
    triage.set_defaults(f=cmd_triage)

    _add_answer_parsers(commands)

    done = commands.add_parser("done")
    done.add_argument("item")
    done.add_argument("--note", required=True)
    done.add_argument("--workstream")
    done.set_defaults(f=cmd_done)

    drop = commands.add_parser("drop")
    drop.add_argument("item")
    drop.add_argument("--reason", required=True)
    drop.add_argument("--workstream")
    drop.set_defaults(f=cmd_drop)

    close = commands.add_parser("close")
    close.add_argument("--workstream")
    close.set_defaults(f=cmd_close)

    card = commands.add_parser("card")
    card.add_argument("item")
    card.add_argument("--card", required=True)
    card.add_argument("--review-card")
    card.add_argument("--workstream")
    card.set_defaults(f=cmd_card)

    nxt = commands.add_parser("next")
    nxt.add_argument("--workstream")
    nxt.add_argument("--json", action="store_true")
    nxt.set_defaults(f=cmd_next)

    advance = commands.add_parser("advance")
    advance.add_argument("item")
    advance.add_argument("--workstream")
    advance.set_defaults(f=cmd_advance)
    add_read_parsers(commands)
    add_owner_parsers(commands)
    add_wait_parser(commands)
    add_hook_parsers(commands)
    add_batch_parsers(commands)


def add_read_parsers(commands):
    """Register `list`, `inbox` and `say`; imported here to keep ws_cli.py under its line ceiling."""
    from delegate_lib.ws_cli_read import add_read_parsers as _register

    _register(commands)


def add_owner_parsers(commands):
    """Register `policy` and `edit`; imported here because ws_owner reads this module."""
    from delegate_lib.ws_owner import add_owner_parsers as _register

    _register(commands)


def add_batch_parsers(commands):
    """Register `batch`; imported here because ws_batch_cli reads this module's resolvers."""
    from delegate_lib.ws_batch_cli import add_batch_parser

    add_batch_parser(commands)


def add_wait_parser(commands):
    """Register `wait-ci`; the module is imported here for the same cycle reason as `hook`."""
    from delegate_lib.ws_wait import cmd_wait_ci

    wait = commands.add_parser("wait-ci")
    wait.add_argument("--workstream")
    wait.add_argument("--timeout", type=int, default=1500)
    wait.add_argument("--interval", type=int, default=None)
    wait.set_defaults(f=cmd_wait_ci)


def _add_answer_parsers(commands):
    decide = commands.add_parser("decide")
    decide.add_argument("decision")
    decide.add_argument("--answer", required=True)
    decide.add_argument("--message", required=True)
    decide.add_argument("--workstream")
    decide.set_defaults(f=cmd_decide)

    approve = commands.add_parser("approve")
    approve.add_argument("--message", required=True)
    approve.add_argument("--route", required=True)
    approve.add_argument("--review-route", required=True)
    approve.add_argument("--allow-claude-review", action="store_true")
    approve.add_argument("--allow-muse", action="store_true",
                         help="the operator asked for Muse by name after seeing its warning")
    approve.add_argument("--workstream")
    approve.set_defaults(f=cmd_approve)


def add_hook_parsers(commands):
    """Register `hook` and `bind`.

    Imported here, not at the top: ws_hooks reads this module's resolvers, so a
    top-level import on either side would close the cycle.
    """
    from delegate_lib.ws_hooks import cmd_bind, cmd_hook

    hook = commands.add_parser("hook")
    hook.set_defaults(f=cmd_hook)

    bind = commands.add_parser("bind")
    bind.add_argument("id")
    bind.add_argument("--session")
    bind.set_defaults(f=cmd_bind)
