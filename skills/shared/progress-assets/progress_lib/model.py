"""One project's view: card states, milestone and project rows, alerts."""

import datetime
import json
import math
import re
from pathlib import Path

from delegate_lib.card_match import card_matches, token_regex

from progress_lib.registry import ID_RE, telemetry_log
from progress_lib.repo import read_map, repo_identity
from progress_lib.map_schema import DEFAULT_UNIT, SIZE_WEIGHTS, nonempty_str, validate_map


class ProjectView:
    def __init__(self, path, ref, stored_id=None):
        self.path = path
        self.ref = ref
        self.data = None
        self.issues = []
        self.stored_id = (stored_id if isinstance(stored_id, str)
                          and ID_RE.fullmatch(stored_id) else None)
        self.id = self.stored_id or Path(path).name
        self.map_id = None
        self.title = Path(path).name
        self.unit = DEFAULT_UNIT
        self.note = ""
        self.cards = []
        self.milestones = []
        self.repo = repo_identity(path)

    @property
    def valid(self):
        return not self.issues


def load_project(path, ref, sha=None, stored_id=None):
    view = ProjectView(path, ref, stored_id=stored_id)
    raw, error = read_map(path, sha or ref, display=ref)
    if error:
        view.issues = ["$: %s" % error]
        return view
    try:
        data = json.loads(raw)
    except ValueError as exc:
        view.issues = ["$: invalid JSON in .atomic-skills/marcos.json: %s" % exc]
        return view
    view.data = data
    if isinstance(data, dict):
        if nonempty_str(data.get("id")) and ID_RE.fullmatch(data["id"]):
            view.map_id = data["id"]
            if view.stored_id is None:
                view.id = data["id"]
        if nonempty_str(data.get("title")):
            view.title = data["title"]
        if nonempty_str(data.get("unit")):
            view.unit = data["unit"]
        if isinstance(data.get("note"), str):
            view.note = data["note"]

    issues = validate_map(data)
    if issues:
        view.issues = issues
        return view

    view.milestones = data["milestones"]
    for milestone in view.milestones:
        for card in milestone["cards"]:
            view.cards.append(card)
    return view


def card_weight(card):
    if "weight" in card:
        return card["weight"]
    return SIZE_WEIGHTS[card["size"]]


def pct(done, total):
    if total <= 0:
        return 0
    value = int(math.floor(done * 100.0 / total + 0.5))
    if value >= 100 and done < total:
        value = 99
    return min(max(value, 0), 100)


def summary(done, total, unit, percentage):
    return "%d/%d %s · %d%%" % (done, total, unit, percentage)


def weighted_summary(counts, unit):
    done, total, prontos, cards = counts
    value = pct(done, total)
    value = 99 if value == 100 and prontos < cards else value
    if total != cards:
        return value, "%d/%d pontos · %d%% · %d de %d %s" % (done, total, value, prontos, cards, unit)
    return value, summary(done, total, unit, value)


def has_evidence(value):
    return isinstance(value, str) and value.strip() != ""


def run_touches_card(run, card_id, expected_repo):
    if expected_repo is None or run.get("repo") != expected_repo:
        return False
    task_id = run.get("id")
    if not isinstance(task_id, str):
        return False
    return bool(token_regex(re.escape(card_id)).search(task_id))


def card_states(view, active_runs, subjects):
    base = {}
    for card in view.cards:
        card_id = card["id"]
        if has_evidence(card.get("validated")):
            base[card_id] = "validated"
        elif has_evidence(card.get("done")):
            base[card_id] = "integrated"
        elif any(card_matches(card, subject) for subject in subjects):
            base[card_id] = "integrated"
        elif any(run_touches_card(run, card_id, view.repo) for run in active_runs):
            base[card_id] = "running"
        else:
            base[card_id] = "ready"

    deps = {card["id"]: card.get("deps") or [] for card in view.cards}
    states = dict(base)
    for card in view.cards:
        card_id = card["id"]
        if states[card_id] != "ready":
            continue
        if any(states.get(dep) not in ("integrated", "validated")
               for dep in deps[card_id]):
            states[card_id] = "blocked"
    return states


def milestone_caption(prontos, cards, bloqueados, rodando):
    text = "%d de %d prontos" % (prontos, cards)
    if bloqueados > 0:
        text += " · %d %s" % (
            bloqueados, "bloqueado" if bloqueados == 1 else "bloqueados",
        )
    if rodando > 0:
        text += " · %d rodando" % rodando
    return text


def milestone_rows(view, states):
    rows = []
    for milestone in view.milestones:
        total = done = validated = prontos = bloqueados = rodando = 0
        for card in milestone["cards"]:
            weight = card_weight(card)
            total += weight
            state = states[card["id"]]
            if state in ("integrated", "validated"):
                done += weight
                prontos += 1
            if state == "validated":
                validated += weight
            elif state == "blocked":
                bloqueados += 1
            elif state == "running":
                rodando += 1
        cards = len(milestone["cards"])
        if total == 0:
            percentage = 0 if cards == 0 else 100 if prontos == cards else 0
            resumo = "sem cartões" if cards == 0 else "sem peso · %d de %d prontos" % (prontos, cards)
        else:
            percentage, resumo = weighted_summary((done, total, prontos, cards), view.unit)
        rows.append({
            "projeto": view.id, "marco": milestone["id"], "titulo": milestone["title"],
            "legenda": milestone_caption(prontos, cards, bloqueados, rodando),
            "feito": done, "total": total, "pct": percentage, "resumo": resumo,
            "prontos": prontos, "bloqueados": bloqueados, "rodando": rodando,
        })
    return rows


def project_row(view, states):
    total = done = validated = prontos = 0
    for card in view.cards:
        weight = card_weight(card)
        total += weight
        state = states[card["id"]]
        if state in ("integrated", "validated"):
            done += weight
            prontos += 1
        if state == "validated":
            validated += weight
    percentage, resumo = weighted_summary((done, total, prontos, len(view.cards)), view.unit)
    validated_pct = pct(validated, total)
    if validated_pct or any("validated" in card for card in view.cards):
        resumo += " · validado %d%%" % validated_pct
    return {
        "id": view.id, "nome": view.title, "feito": done, "total": total,
        "pct": percentage, "validado": validated, "validadoPct": validated_pct,
        "resumo": resumo, "legenda": view.note,
    }


def card_id_prefixes(cards):
    """The letters and separator of every card id shaped like `AB-12`."""
    prefixes = set()
    for card in cards:
        card_id = card.get("id")
        if not isinstance(card_id, str):
            continue
        match = re.match(r"([A-Za-z]{1,8}-?)\d", card_id)
        if match:
            prefixes.add(match.group(1))
    return sorted(prefixes, key=lambda value: (-len(value), value))


def unknown_card_alerts(view, subjects):
    prefixes = card_id_prefixes(view.cards)
    if not prefixes:
        return []
    token = token_regex("(?:%s)\\d{1,5}[a-z]?" % "|".join(re.escape(prefix) for prefix in prefixes))
    known = {card["id"] for card in view.cards}
    matches = []
    for card in view.cards:
        match = card.get("match")
        matches += match if isinstance(match, list) else [match] if isinstance(match, str) else []
    matches = [value.lower() for value in matches if isinstance(value, str)]
    seen = set()
    alerts = []
    for subject in subjects:
        for match in token.finditer(subject):
            found = match.group(0)
            if not found or found in seen or found in known or any(found.lower() in value for value in matches):
                continue
            seen.add(found)
            alerts.append({"projeto": view.id, "tipo": "card_desconhecido",
                           "detalhe": "%s aparece num merge e não está no mapa: %s" % (found, subject)})
    return alerts


def read_logged_runs():
    path = telemetry_log()
    if not path.exists():
        return []
    runs = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict) and record.get("kind") in ("run", "pipeline"):
                runs.append(record)
    except OSError:
        return []
    return runs


def logged_run_is_recent(run, now):
    try:
        started = datetime.datetime.fromisoformat(
            str(run.get("started")).strip().replace("Z", "+00:00"))
    except ValueError:
        return False
    return started.tzinfo is not None and now - started <= datetime.timedelta(days=7)


def unknown_milestone_alerts(view, active_runs, logged_runs, now=None):
    if not view.valid or view.repo is None:
        return []
    now = now or datetime.datetime.now(datetime.timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=datetime.timezone.utc)
    runs = [run for run in active_runs if isinstance(run, dict)]
    runs += [run for run in logged_runs if isinstance(run, dict) and logged_run_is_recent(run, now)]
    known = {milestone["id"] for milestone in view.milestones}
    by_milestone: dict = {}
    for run in runs:
        milestone = run.get("milestone")
        if run.get("repo") == view.repo and isinstance(milestone, str) and milestone and milestone not in known:
            by_milestone.setdefault(milestone, []).append(run.get("id", "?"))
    alerts = []
    for milestone, found in by_milestone.items():
        count, example = len(found), found[0]
        if count > 1:
            detail = "%d execuções usam o marco desconhecido %s (ex.: %s)" % (
                count, milestone, example)
        else:
            detail = "execução %s usa o marco desconhecido %s" % (example, milestone)
        alerts.append({"projeto": view.id, "tipo": "marco_desconhecido", "detalhe": detail})
    return alerts
