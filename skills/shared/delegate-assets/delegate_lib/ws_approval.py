"""The workstream route approval: the profiles it holds and the cards it covers."""
import datetime as dt
import hashlib
import json

from delegate_lib.config import MODELS, ORCHESTRATOR
from delegate_lib.core import usage_error
from delegate_lib.review_routes import review_profiles, route_profiles


def normalize_profiles(raw, review=False):
    """The profiles of a route option, with aliases and reviewer names resolved."""
    values = review_profiles(raw) if review else route_profiles(raw)
    profiles = []
    for value in values:
        if value not in profiles:
            profiles.append(value)
    return profiles


def approval_profiles(raw, review=False):
    """The profiles one route option of `approve` names; exit 2 when one does not exist."""
    profiles = normalize_profiles(raw, review)
    if not profiles:
        usage_error("route needs at least one profile")
    unknown = [profile for profile in profiles if profile not in MODELS
               and (review or profile != ORCHESTRATOR)]
    if unknown:
        usage_error("unknown profile: %s; run `delegate.py profiles` for the list"
                    % ", ".join(unknown))
    return profiles


def latest_approval(events):
    """The data of the last `approved` event, or None before the first approval."""
    found = None
    for event in events:
        if event.get("type") == "approved" and isinstance(event.get("data"), dict):
            found = event["data"]
    return found


def covers(item, approval):
    """Whether the approval holds every executor and reviewer profile of this card."""
    if not isinstance(approval, dict):
        return False
    route = set(normalize_profiles(approval.get("route")))
    review_route = set(normalize_profiles(approval.get("review_route"), review=True))
    return (set(normalize_profiles(item.get("route"))) <= route
            and set(normalize_profiles(item.get("review_route"), review=True)) <= review_route)


def message_text(message):
    """The text of an inbox message, as the event stores or hashes it."""
    text = message.get("text")
    if not isinstance(text, str):
        text = json.dumps(text, ensure_ascii=False)
    return text


def message_sha256(message):
    """The digest that binds an approval or a decision to the captured message."""
    return hashlib.sha256(message_text(message).encode("utf-8")).hexdigest()


def _moment(raw):
    try:
        return dt.datetime.fromisoformat(str(raw))
    except ValueError:
        return None


def refuse_stale_answer(events, item_id, message):
    """Refuse words said before the question they would answer was last changed."""
    changed = [event.get("at") for event in events if event.get("type") == "item_changed"
               and (event.get("data") or {}).get("item") == item_id]
    if not changed:
        return
    said, last = _moment(message.get("at")), _moment(changed[-1])
    if said is None or last is None or said < last:
        usage_error('message "%s" was said before decision "%s" was changed; show the new '
                    "question and capture a new answer" % (message.get("id"), item_id))
