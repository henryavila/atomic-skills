"""Constants and validation of a project's milestone map."""

from progress_lib.registry import ID_RE, SCHEMA_VERSION


SIZE_WEIGHTS = {"P": 1, "M": 2, "G": 4}
TOP_KEYS = {"schemaVersion", "id", "title", "unit", "note", "milestones"}
MILESTONE_KEYS = {"id", "title", "cards"}
CARD_KEYS = {"id", "size", "deps", "match", "weight", "done", "validated"}
DEFAULT_UNIT = "itens"


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def nonempty_str(value):
    return isinstance(value, str) and value.strip() != ""


class _MapValidator:
    """Collect a map's problems in the order they are reported."""

    def __init__(self):
        self.issues: list[str] = []
        self.cards_by_id: dict[str, str] = {}
        self.milestone_ids: set[str] = set()
        self.saw_weighted_card = False
        self.has_positive_weight = False

    def issue(self, path, message):
        self.issues.append("%s: %s" % (path, message))

    def validate(self, data):
        if not isinstance(data, dict):
            return ["$: the map must be a JSON object"]
        self.check_top_level(data)
        milestones = data.get("milestones")
        if "milestones" not in data:
            self.issue("$.milestones", "required")
            return self.issues
        if not isinstance(milestones, list):
            self.issue("$.milestones", "must be an array")
            return self.issues
        self.check_milestones(milestones)
        if self.saw_weighted_card and not self.has_positive_weight:
            self.issue("$.milestones",
                       "all cards weigh 0; at least one card must weigh more than 0")
        self.check_dependencies(milestones)
        self.check_cycles(milestones)
        return self.issues

    def check_top_level(self, data):
        for key in data:
            if key not in TOP_KEYS:
                self.issue("$.%s" % key, "unknown key")
        if "schemaVersion" not in data:
            self.issue("$.schemaVersion", "required")
        elif not _is_int(data["schemaVersion"]) or data["schemaVersion"] != SCHEMA_VERSION:
            self.issue("$.schemaVersion", "must be the integer %d" % SCHEMA_VERSION)
        for key in ("id", "title", "unit"):
            if key not in data:
                self.issue("$.%s" % key, "required")
            elif not nonempty_str(data[key]):
                self.issue("$.%s" % key, "must be a non-empty string")
            elif key == "id" and not ID_RE.fullmatch(data[key]):
                self.issue("$.id", "must match [A-Za-z0-9._-]{1,64}")
        if "note" in data and not isinstance(data["note"], str):
            self.issue("$.note", "must be a string")

    def check_milestones(self, milestones):
        for index, milestone in enumerate(milestones):
            base = "$.milestones[%d]" % index
            if not isinstance(milestone, dict):
                self.issue(base, "must be an object")
                continue
            for key in milestone:
                if key not in MILESTONE_KEYS:
                    self.issue("%s.%s" % (base, key), "unknown key")
            for key in ("id", "title"):
                if key not in milestone:
                    self.issue("%s.%s" % (base, key), "required")
                elif not nonempty_str(milestone[key]):
                    self.issue("%s.%s" % (base, key), "must be a non-empty string")
                elif key == "id":
                    self.check_milestone_id(milestone[key], base)
            cards = milestone.get("cards")
            if "cards" not in milestone:
                self.issue("%s.cards" % base, "required")
                continue
            if not isinstance(cards, list):
                self.issue("%s.cards" % base, "must be an array")
                continue
            for card_index, card in enumerate(cards):
                card_base = "%s.cards[%d]" % (base, card_index)
                if not isinstance(card, dict):
                    self.issue(card_base, "must be an object")
                else:
                    self.check_card(card, card_base)

    def check_milestone_id(self, value, base):
        if not ID_RE.fullmatch(value):
            self.issue("%s.id" % base, "must match [A-Za-z0-9._-]{1,64}")
        elif value in self.milestone_ids:
            self.issue("%s.id" % base, "duplicate milestone id %r" % value)
        else:
            self.milestone_ids.add(value)

    def check_card(self, card, card_base):
        for key in card:
            if key not in CARD_KEYS:
                self.issue("%s.%s" % (card_base, key), "unknown key")
        self.check_card_id(card, card_base)
        self.check_card_weight(card, card_base)
        if "match" in card:
            self.check_card_match(card["match"], card_base)
        for key in ("done", "validated"):
            if key in card and not isinstance(card[key], str):
                self.issue("%s.%s" % (card_base, key), "must be a string")
        if "deps" in card:
            deps = card["deps"]
            if not isinstance(deps, list):
                self.issue("%s.deps" % card_base, "must be an array")
            else:
                for dep_index, dep in enumerate(deps):
                    if not isinstance(dep, str) or not dep:
                        self.issue("%s.deps[%d]" % (card_base, dep_index),
                                   "must be a non-empty string")

    def check_card_id(self, card, card_base):
        if "id" not in card:
            self.issue("%s.id" % card_base, "required")
            return
        card_id = card["id"]
        if not nonempty_str(card_id):
            self.issue("%s.id" % card_base, "must be a non-empty string")
        elif not ID_RE.fullmatch(card_id):
            self.issue("%s.id" % card_base, "must match [A-Za-z0-9._-]{1,64}")
        elif card_id in self.cards_by_id:
            self.issue("%s.id" % card_base, "duplicate card id %r" % card_id)
        else:
            self.cards_by_id[card_id] = card_base

    def check_card_weight(self, card, card_base):
        has_size = "size" in card
        has_weight = "weight" in card
        if not has_size and not has_weight:
            self.issue(card_base, "card needs a size or a weight")
        if has_size and (
            not isinstance(card["size"], str) or card["size"] not in SIZE_WEIGHTS
        ):
            self.issue("%s.size" % card_base, "must be one of P, M or G")
        if has_weight and (not _is_int(card["weight"]) or card["weight"] < 0):
            self.issue("%s.weight" % card_base, "must be a non-negative integer")
        weight = None
        if has_weight and _is_int(card["weight"]) and card["weight"] >= 0:
            weight = card["weight"]
        elif has_size and isinstance(card["size"], str) and card["size"] in SIZE_WEIGHTS:
            weight = SIZE_WEIGHTS[card["size"]]
        if weight is not None:
            self.saw_weighted_card = True
            if weight > 0:
                self.has_positive_weight = True

    def check_card_match(self, match, card_base):
        if isinstance(match, list):
            if not match:
                self.issue("%s.match" % card_base, "must not be an empty array")
            for match_index, value in enumerate(match):
                if not nonempty_str(value):
                    self.issue("%s.match[%d]" % (card_base, match_index),
                               "must be a non-empty string")
        elif not nonempty_str(match):
            self.issue("%s.match" % card_base,
                       "must be a non-empty string or a non-empty array of them")

    def check_dependencies(self, milestones):
        for card_id, card_base in self.cards_by_id.items():
            card = None
            for milestone in milestones:
                if not isinstance(milestone, dict):
                    continue
                for candidate in milestone.get("cards") or []:
                    if isinstance(candidate, dict) and candidate.get("id") == card_id:
                        card = candidate
                        break
            deps = card.get("deps") if isinstance(card, dict) else None
            if not isinstance(deps, list):
                continue
            for dep in deps:
                if isinstance(dep, str) and dep not in self.cards_by_id:
                    self.issue("%s.deps" % card_base,
                               "unknown dependency %r" % dep)

    def check_cycles(self, milestones):
        graph: dict[str, list[str]] = {}
        for card_id in self.cards_by_id:
            graph[card_id] = []
        for milestone in milestones:
            if not isinstance(milestone, dict):
                continue
            for card in milestone.get("cards") or []:
                if not isinstance(card, dict) or not isinstance(card.get("id"), str):
                    continue
                deps = card.get("deps")
                if isinstance(deps, list):
                    graph[card["id"]] = [d for d in deps
                                         if isinstance(d, str) and d in graph]
        state: dict[str, int] = {}
        stack: list[str] = []
        reported: set[tuple[str, ...]] = set()

        def visit(node):
            state[node] = 1
            stack.append(node)
            for dep in graph.get(node, []):
                if state.get(dep) == 1:
                    cycle = stack[stack.index(dep):] + [dep]
                    key = tuple(sorted(set(cycle)))
                    if key not in reported:
                        reported.add(key)
                        self.issue("%s.deps" % self.cards_by_id[node],
                                   "dependency cycle: %s" % " -> ".join(cycle))
                elif state.get(dep, 0) == 0:
                    visit(dep)
            stack.pop()
            state[node] = 2

        for card_id in graph:
            if state.get(card_id, 0) == 0:
                visit(card_id)


def validate_map(data):
    """Return every problem as `"<json path>: <message>"` (empty when valid)."""
    return _MapValidator().validate(data)
