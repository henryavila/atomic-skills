"""`route --role review`: who reviews the work of each family, and who can now."""
import json

from delegate_lib.availability import (
    availability, cheap_reviewer, chosen_family, cmd_route, config_lines, configured_review_routes,
    load_route_config,
    print_cooling,
)
from delegate_lib.config import MODELS


def _print_review_route(a):
    cfg = load_route_config(a.cwd)
    avail = availability()
    cheap = cheap_reviewer(chosen_family(a.orchestrator_family, cfg),
                           "high" if a.review_class == "fidelity" else a.risk)
    routes = configured_review_routes(cfg, avail, a.review_class, cheap,
                                      [a.author_family] if a.author_family else [])
    # The cheap reviewer is of the orchestrator's family: never for that family's work.
    routes = {family: [name for name in route if MODELS[name][2] != family]
              for family, route in routes.items()}
    if a.author_family:
        routes = {a.author_family: routes[a.author_family]}
    if a.json:
        print(json.dumps({"role": "review", "review_class": a.review_class, "review_routes": routes,
                          "profiles": avail}, indent=2))
        return
    for family, route in sorted(routes.items()):
        print(f"review route for {family} work: " + (",".join(route) or "none"))
    print(f"review class: {a.review_class}")
    for line in config_lines(cfg):
        print(line)
    print_cooling(avail)


def cmd_any_route(a):
    """The route of an executor role, or the review routes alone for `--role review`."""
    (_print_review_route if a.role == "review" else cmd_route)(a)
