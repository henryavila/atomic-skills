"""`delegate.py workstream plan`: write the plan for its review, then record that review."""
import shlex
from pathlib import Path

from delegate_lib.config import LOG
from delegate_lib.core import usage_error
from delegate_lib.ws_cli import load_workstream, require_item, writes_open_workstream
from delegate_lib.ws_limits import delegate_path
from delegate_lib.ws_plan import (
    PAST_PLAN, PLAN_FILE, card_files, card_sha, last_plan, plan_markdown, waiting,
)
from delegate_lib.ws_quality import author_family
from delegate_lib.ws_render import write_status_file
from delegate_lib.ws_store import read_jsonl, workstream_folder, write_event


def _chosen(a, items, states):
    """The cards this plan asks a review for: the named ones, else all that wait."""
    if not a.item:
        return waiting(items, states)
    for item_id in a.item:
        if require_item(items, item_id).get("type") != "card":
            usage_error('item "%s" is not a card' % item_id)
        state = (states.get(item_id) or {}).get("state")
        if state in PAST_PLAN:
            usage_error('card "%s" is %s: there is no plan to review' % (item_id, state))
    return list(dict.fromkeys(a.item))


def _review_command(review_id, ws_id, home, sources):
    folder = workstream_folder(home, ws_id)
    words = ["python3", str(delegate_path()), "review", "--kind", "plan", "--id", review_id,
             "--cwd", str(home), "--artifact", str(folder / PLAN_FILE)]
    for path in sources:
        words += ["--source", str(path)]
    words += ["--author-family", author_family(home), "--workstream", ws_id]
    return " ".join(shlex.quote(word) for word in words)


def _write_plan(a, slug, ws_id, home):
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    chosen = _chosen(a, items, states)
    drafts = [item["id"] for item in items if (states.get(item["id"]) or {}).get("state") == "draft"
              and item.get("type") == "card"]
    if drafts:
        print("left out, no card file yet: " + ", ".join(drafts))
    if not chosen:
        print("no card waits for a plan review")
        return
    folder = workstream_folder(home, ws_id)
    by_id = {item["id"]: item for item in items}
    review_id = "%s-plan-%d" % (
        ws_id, 1 + sum(event.get("type") == "plan_written" for event in events))

    def render(where, name):
        (folder / PLAN_FILE).write_text(
            plan_markdown(definition, items, states, chosen, folder), encoding="utf-8")
        return write_status_file(where, name)

    write_event(home, ws_id, "plan_written", {
        "review_id": review_id,
        "cards": {item_id: card_sha(by_id[item_id], folder) for item_id in chosen}}, render)
    print("plan of %s written to %s" % (", ".join(chosen), folder / PLAN_FILE))
    print("review it, then record it with `workstream plan --reviewed %s`:" % review_id)
    print(_review_command(review_id, ws_id, home,
                          [path for item_id in chosen for path in card_files(folder, item_id)]))


def _finished_review(review_id, ws_id, sources):
    """The audit log record of the review that read these cards; exit 2 without one."""
    found = [rec for rec in read_jsonl(LOG)
             if rec.get("kind") == "review" and rec.get("review_kind") == "plan"
             and rec.get("id") == review_id and rec.get("workstream") == ws_id
             and sources <= {str(Path(raw).resolve()) for raw in rec.get("sources") or []}]
    if not found:
        usage_error("no review %s of this plan ran: run the command `workstream plan` printed" % review_id)
    if found[-1].get("outcome") != "reviewed":
        usage_error("review %s ended %s (%s): run it again when a reviewer is back, or ask the operator "
                    "and record the yes with `workstream approve ... --waive-plan-review`" % (
                        review_id, found[-1].get("outcome"), found[-1].get("error")))
    return found[-1]


def _planned(a, events):
    plan = last_plan(events)
    if plan is None:
        usage_error("no plan was written: run `workstream plan` first")
    if a.reviewed != plan["review_id"]:
        usage_error("the last plan waits for review %s, not %s" % (plan["review_id"], a.reviewed))
    if any(event.get("type") == "plan_reviewed" and event["data"].get("review") == a.reviewed
           for event in events):
        usage_error("review %s is already recorded; a card changed after it needs a new "
                    "`workstream plan`" % a.reviewed)
    return plan


def _record_review(a, slug, ws_id, home):
    events, _, _, items, states = load_workstream(slug, home, ws_id)
    plan = _planned(a, events)
    folder = workstream_folder(home, ws_id)
    by_id = {item["id"]: item for item in items
             if item.get("id") in plan["cards"] and states[item["id"]]["state"] != "dropped"}
    sources = {str(path.resolve()) for item_id in by_id for path in card_files(folder, item_id)}
    review = _finished_review(a.reviewed, ws_id, sources)
    cards = {item_id: card_sha(item, folder) for item_id, item in by_id.items()}
    changed = [item_id for item_id, sha in cards.items() if sha != plan["cards"][item_id]]
    counts = review.get("counts") or {}
    if (changed or counts.get("major")) and not (a.changes or "").strip():
        usage_error("say with --changes what you did with the findings (%s major; cards changed: %s)" % (
            counts.get("major") or 0, ", ".join(changed) or "none"))
    write_event(home, ws_id, "plan_reviewed", {
        "review": a.reviewed, "reviewers": review.get("reviewers") or [], "counts": counts,
        "cards": cards, "changed": changed, "changes": a.changes,
        "unresolved": list(a.unresolved or [])}, write_status_file)
    print("plan review %s recorded for %s" % (a.reviewed, ", ".join(cards)))


@writes_open_workstream
def cmd_plan(a, slug, ws_id, home):
    if a.reviewed:
        if a.item:
            usage_error("--item chooses the cards of a new plan; --reviewed covers those of the last one")
        _record_review(a, slug, ws_id, home)
        return
    if a.changes or a.unresolved:
        usage_error("--changes and --unresolved go with --reviewed")
    _write_plan(a, slug, ws_id, home)


def add_plan_parser(commands):
    plan = commands.add_parser("plan", help="write the plan of the cards that wait for a review, or "
                                            "record its review")
    plan.add_argument("--item", action="append", help="a card of this plan; default: every one that waits")
    plan.add_argument("--reviewed", metavar="REVIEW_ID", help="record this finished review for the cards "
                                                              "as they are now")
    plan.add_argument("--changes", help="what you changed in the cards, or why a major changed nothing")
    plan.add_argument("--unresolved", action="append",
                      help="a grave finding left to the operator, shown in the table (repeatable)")
    plan.add_argument("--workstream")
    plan.set_defaults(f=cmd_plan)
