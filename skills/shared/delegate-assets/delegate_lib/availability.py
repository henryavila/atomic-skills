import argparse, datetime as dt, json, os, re, subprocess, tempfile
from fnmatch import fnmatchcase
from pathlib import Path

from delegate_lib.config import (
    AGY_BUCKET_POOLS, AGY_MODEL_PATTERNS, AGY_POOLS, AGY_POOL_PATTERNS, AGY_QUOTA_TIMEOUT_S,
    CHEAP_REVIEWERS, CLAUDE_REVIEW, CLAUDE_REVIEWS, DEFAULT_COOLDOWN_S, EXECUTOR_ROUTES,
    LIMIT_CLEARED_BY, LOG, MODELS, MONTHS, MUSE_PROFILES, MUSE_WARNING, OPEN_DESIGN_ROUTE,
    ORCHESTRATOR,
    RESET_AT_DATE_RE, RESET_AT_RE, RESET_IN_RE, RESET_ZONE_RE, REVIEW_ROUTES, RUN_OUTPUT_SUFFIXES,
    FIDELITY_REVIEWERS,
)
from delegate_lib.model_catalog import agy_models, agy_signed_in, resolve_model
from delegate_lib.claude_sandbox import claude_sandbox, sandbox_help
from delegate_lib.core import (
    find_optional, in_peak, now, usage_error,
)
from delegate_lib import route_config
from delegate_lib.orchestrator import orchestrator_name, profile_family
from delegate_lib.failures import (
    claude_login, claude_login_help, claude_login_problem,
)
from delegate_lib.opencode_version import incompatible_message, opencode_version
from delegate_lib.queues import long_limit_lines, long_limits, print_lines
from delegate_lib.review_coverage import short_review_routes
from delegate_lib.process import (
    duration_arg,
)
from delegate_lib.slots import (
    get_active_slots, get_max_slots,
)


def run_output_paths(out_path, task_id, attempt, reserve=True, step=None):
    """Output paths that never overwrite an earlier round of the same id.

    The first attempt of a fresh id keeps `<id>.<ext>`. A repeated id or an
    attempt above 1 gets `<id>.attempt<N>.<ext>`; when that name is taken too,
    the next free number is used. A run of a pipeline step names its files
    `<id>.step<N>.<ext>` instead, and keeps the attempt suffix only when that
    step is resumed or repeated. With `reserve`, the prompt file is created
    with O_EXCL before the stem is chosen, so two concurrent runs of one id
    take different stems. The record names the paths chosen here.
    """
    def free(stem):
        return not any((out_path / f"{stem}{suffix}").exists()
                       for suffix in RUN_OUTPUT_SUFFIXES)

    root = task_id if step is None else f"{task_id}.step{step}"
    first = attempt <= 1
    number = max(2, attempt)
    while True:
        if first:
            stem = root
        else:
            while not free(f"{root}.attempt{number}"):
                number += 1
            stem = f"{root}.attempt{number}"
        if not reserve:
            break
        prompt = out_path / f"{stem}.prompt.md"
        try:
            fd = os.open(prompt, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            first = False
            if stem != root:
                number += 1
            continue
        os.close(fd)
        break
    base = out_path / stem
    return (Path(f"{base}.out.md"), Path(f"{base}.err"),
            Path(f"{base}.last.md"), Path(f"{base}.prompt.md"))


def parse_reset(text, limit_time):
    """The UTC time a provider limit ends, read from the CLI's own message, or None."""
    found = None
    for found in RESET_IN_RE.finditer(text):
        pass
    if found:
        seconds = sum(int(n) * {"h": 3600, "m": 60, "s": 1}[unit.lower()]
                      for n, unit in re.findall(r"(\d+)([hms])", found.group(1), re.IGNORECASE))
        return limit_time + dt.timedelta(seconds=seconds)
    for found in RESET_AT_DATE_RE.finditer(text):
        pass
    if found:
        month = found.group(1)[:3].lower()
        hour, minute = int(found.group(4)), int(found.group(5))
        if month not in MONTHS or not 1 <= hour <= 12 or minute > 59:
            return None
        hour = hour % 12 + (12 if found.group(6).upper() == "PM" else 0)
        try:
            # A naive time read as the machine's own zone, as the CLI prints it.
            local = dt.datetime(int(found.group(3)), MONTHS.index(month) + 1, int(found.group(2)),
                                hour, minute).astimezone()
        except (ValueError, OverflowError, OSError):
            return None
        return local.astimezone(dt.timezone.utc)
    zone = None
    for found in RESET_ZONE_RE.finditer(text):
        pass
    if found:
        try:
            from zoneinfo import ZoneInfo
            zone = ZoneInfo(found.group(4))
        except (ImportError, KeyError, OSError, ValueError, TypeError):
            return None
    else:
        for found in RESET_AT_RE.finditer(text):
            pass
    if not found:
        return None
    hour, minute, half = int(found.group(1)), int(found.group(2) or 0), found.group(3).upper()
    if not 1 <= hour <= 12 or minute > 59:
        return None
    hour = hour % 12 + (12 if half == "PM" else 0)
    # The message has a clock time and no date: it is the next time a clock in
    # that zone (the machine's, when the message names none) shows it, counted
    # from the moment of the limit.
    local = limit_time.astimezone(zone)
    reset = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if reset < local - dt.timedelta(minutes=5):
        reset += dt.timedelta(days=1)
    return reset.astimezone(dt.timezone.utc)


def cooldown_s(executor):
    raw = os.environ.get(f"DELEGATE_COOLDOWN_{executor.upper()}")
    if raw:
        try:
            return duration_arg(raw)
        except argparse.ArgumentTypeError:
            pass
    return DEFAULT_COOLDOWN_S


def cpu_count():
    """The core count `route` and `status` compare the local runs against.

    `DELEGATE_CPU_COUNT` wins when it is a positive integer; anything else is
    ignored in favour of the platform's count, which may be unknown (None).
    """
    override = os.environ.get("DELEGATE_CPU_COUNT", "")
    try:
        cores = int(override)
    except (TypeError, ValueError):
        cores = 0
    return cores if cores > 0 else os.cpu_count()


def oversubscription_warning(local_runs, cores):
    """The one line shown when more local executors run than the machine has cores."""
    if cores is not None and local_runs > cores:
        return (f"warning: {local_runs} executors running on {cores} cores; "
                "slow test suites may hit the idle limit (--idle-timeout)")
    return None


def run_end(rec):
    """When a run record ended, as an aware UTC time, or None."""
    raw = rec.get("completed") or rec.get("started")
    if not raw:
        return None
    try:
        end = dt.datetime.fromisoformat(raw)
    except (TypeError, ValueError):
        return None
    if end.tzinfo is None:
        end = end.replace(tzinfo=dt.timezone.utc)
    if not rec.get("completed"):
        try:
            end += dt.timedelta(seconds=rec.get("duration_s") or 0)
        except TypeError:
            return None
    return end.astimezone(dt.timezone.utc)


def agy_pool(model):
    """The Antigravity quota group of a model, or None for a model outside them."""
    for pattern, pool in AGY_POOL_PATTERNS:
        if fnmatchcase(model, pattern):
            return pool
    return None


def limit_key(executor, model):
    """What a provider limit belongs to: the quota group on Antigravity, else the model."""
    if executor == "agy":
        return (executor, agy_pool(model) or model)
    return (executor, model)


def agy_claude_model(executor, model):
    return executor == "agy" and str(model).startswith("claude-")


def parse_utc(raw):
    """An ISO time as aware UTC, or None."""
    if not isinstance(raw, str):
        return None
    try:
        parsed = dt.datetime.fromisoformat(raw[:-1] + "+00:00" if raw.endswith("Z") else raw)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def agy_quota(now_dt=None):
    """Antigravity's own quota per group: {pool: {"remaining", "until"}}, or {}.

    `/quota` is answered by the CLI without a model call, so it spends no quota.
    Any failure returns {} and the caller keeps what the run log says. Signed
    out, `/quota` would open a login in the browser, so it is not asked.
    """
    exe = find_optional("agy")
    if not exe or not agy_signed_in():
        return {}
    now_dt = now_dt or now()
    try:
        done = subprocess.run([exe, "-p", "/quota", "--output-format", "json"],
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                              cwd=tempfile.gettempdir(), timeout=AGY_QUOTA_TIMEOUT_S)
        if done.returncode != 0:
            return {}
        pools: dict = {}
        for group in json.loads(done.stdout)["command"]["data"]["groups"]:
            for bucket in group.get("buckets") or []:
                bucket_id = str(bucket.get("id") or "")
                pool = next((p for prefix, p in AGY_BUCKET_POOLS if bucket_id.startswith(prefix)), None)
                fraction = bucket.get("remaining_fraction")
                if (pool is None or bucket.get("disabled") or isinstance(fraction, bool)
                        or not isinstance(fraction, (int, float))):
                    continue
                state = pools.setdefault(pool, {"remaining": 1.0, "until": None})
                if fraction <= 0:
                    reset = parse_utc(bucket.get("reset_time"))
                    if reset is None:
                        reset = now_dt + dt.timedelta(seconds=cooldown_s("agy"))
                    # A reset already past means the bucket has refreshed.
                    if reset <= now_dt:
                        continue
                    if state["until"] is None or reset > state["until"]:
                        state["until"] = reset
                state["remaining"] = min(state["remaining"], float(fraction))
        return pools
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        return {}


def provider_limits(now_dt=None):
    """Limits still in force: {limit_key: {"until", "source", "at"}}.

    A limit belongs to the executor and model of the run that hit it, or to the
    model's quota group on Antigravity. It holds until the reset the provider
    printed, or for the default cooldown when the message has none, and ends
    early when a later run under the same key reached the provider.
    """
    now_dt = now_dt or now()
    latest: dict = {}
    if LOG.exists():
        for line in LOG.read_text(errors="replace").splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if not isinstance(rec, dict) or rec.get("kind") != "run":
                continue
            failure = rec.get("failure")
            if failure != "provider_limit" and failure not in LIMIT_CLEARED_BY:
                continue
            executor, model, end = rec.get("executor"), rec.get("model"), run_end(rec)
            if executor is None or model is None or end is None or end > now_dt:
                continue
            key = limit_key(executor, str(model))
            if key not in latest or end > latest[key][0]:
                latest[key] = (end, rec)
    limits = {}
    for key, (end, rec) in latest.items():
        if rec.get("failure") != "provider_limit":
            continue
        until = None
        for name in ("stderr", "stdout"):
            try:
                until = parse_reset(Path(rec[name]).read_text(errors="replace")[-4000:], end)
            except (KeyError, TypeError, OSError):
                continue
            if until:
                break
        source = "provider" if until else "default"
        until = until or end + dt.timedelta(seconds=cooldown_s(key[0]))
        if until > now_dt:
            limits[key] = {"until": until, "source": source, "at": end}
    return limits


def quota_summary(avail):
    """Antigravity's groups in the CLI's order: {pool: {"remaining", "until"}}."""
    pools = {}
    for state in avail.values():
        if state["quota_remaining"] is not None:
            pools[state["pool"]] = {
                "remaining": state["quota_remaining"],
                "until": state["cooling_until"] if state["reset_source"] == "quota" else None,
            }
    return {pool: pools[pool] for pool in AGY_POOLS if pool in pools}


def usable(profile, avail):
    return (avail[profile]["found"] and not avail[profile].get("incompatible")
            and avail[profile].get("offered") is not False
            and sandbox_ok(profile, avail)
            and not avail[profile]["cooling_until"])


def sandbox_ok(profile, avail):
    """False only for a Claude profile whose sandbox cannot start here."""
    sandbox = avail[profile].get("sandbox")
    return not sandbox or sandbox["ok"]


def no_sandbox(profiles, avail):
    """The installed Claude profiles of `profiles` whose sandbox cannot start here.

    Such a profile is treated as a missing CLI: the runner skips it without
    an attempt, because Claude Code would refuse to start.
    """
    return [p for p in profiles if avail[p]["found"] and not sandbox_ok(p, avail)]


def sandbox_warning(avail, warnings=()):
    """The `route` warnings plus the one for Claude reviewers installed but unable to start."""
    blocked = no_sandbox(CLAUDE_REVIEWS, avail)
    if not blocked:
        return list(warnings)
    text = sandbox_help(", ".join(blocked), avail[blocked[0]]["sandbox"])
    if any(text in w for w in warnings):
        return list(warnings)
    return [*warnings, text]


def offered(profile, avail=None):
    """Whether `agy models` offers this profile: False gone, None unknown."""
    return (avail if avail is not None else availability())[profile].get("offered")


def order_route(route, avail):
    """Usable profiles first, in their given order; nothing is removed."""
    ready = [p for p in route if usable(p, avail)]
    return ready + [p for p in route if p not in ready]


def no_reviewer_reason(author_families, review_route, avail):
    """Why no reviewer of another family can run: (code, text).

    `author_families` is one family or a collection of the families that wrote
    the work; `review_route` is the route as it was given, including any profile
    of an author family. The parts are joined in their fixed order, so a mixed
    case reads as one sentence: same family only, CLIs not installed, cooling
    until a time, then a refused Claude login with the runner's own help text.
    """
    authors = ({author_families} if isinstance(author_families, str)
               else set(author_families or ()))
    route = list(review_route)
    others = [p for p in route if MODELS[p][2] not in authors]
    codes, parts = [], []
    if not others:
        codes.append("only_same_family")
        parts.append(f"no reviewer of another family in the route ({', '.join(route)})")
    else:
        gone = [p for p in others if avail[p].get("offered") is False]
        live = [p for p in others if p not in gone]
        missing = []
        for profile in live:
            cli = avail[profile]["executor"]
            if not avail[profile]["found"] and cli not in missing:
                missing.append(cli)
        if missing:
            codes.append("cli_missing")
            parts.append("reviewers of another family not installed: " + ", ".join(missing))
        blocked = no_sandbox(live, avail)
        if blocked:
            codes.append("sandbox_missing")
            parts.append(sandbox_help(", ".join(blocked), avail[blocked[0]]["sandbox"]))
        cooling = [(p, avail[p]["cooling_until"]) for p in live
                   if avail[p]["found"] and avail[p]["cooling_until"]]
        if cooling:
            codes.append("cooling")
            parts.append("reviewers of another family cooling: " + ", ".join(
                f"{profile} until {until}" for profile, until in cooling))
        if gone:
            codes.append("not_offered")
            parts.append("reviewers of another family not offered: " + ", ".join(gone))
    named = next((p for p in route if p in CLAUDE_REVIEWS), None)
    claude = avail.get(named) if named else None
    if claude and claude.get("found") and sandbox_ok(named, avail):
        state, detail = claude_login()
        reason = claude_login_problem(state, detail)
        if reason:
            codes.append("refused")
            parts.append(claude_login_help(reason))
    if not parts:
        # Installed but unusable for a reason the codes above do not name
        # (an OpenCode the runner cannot launch, for one).
        codes.append("unusable")
        parts.append(f"no reviewer of another family usable now ({', '.join(route)})")
    return "; ".join(codes), "; ".join(parts)


def cheap_reviewer(orchestrator_family, risk):
    """The cheap reviewer for this orchestrator and card risk, or None when its family has none."""
    return CHEAP_REVIEWERS.get(orchestrator_family, {}).get(risk)


def review_warning(profile, avail, cheap=None, review_routes=None, review_class="logic"):
    """One line when the work of `profile` would have no reviewer now, else None.

    `review_routes` is the route `route` prints, after the filter or reorder of
    the review class. A fidelity review takes only a fidelity reviewer, so its
    empty route says so; the quota fallback follows only when the cheap reviewer
    is one of them.
    """
    family = MODELS[profile][2]
    reviewers = (REVIEW_ROUTES if review_routes is None else review_routes)[family]
    if any(usable(r, avail) for r in reviewers if MODELS[r][2] != family):
        return None
    _, reason = no_reviewer_reason(family, reviewers, avail)
    if review_class == "fidelity":
        reason = reason if reviewers else "no fidelity reviewer in the review route"
        if cheap not in FIDELITY_REVIEWERS:
            return fidelity_warning(profile, reason)
    fallback = "; no cheap reviewer for this orchestrator: the review waits as review_pending"
    if cheap and MODELS[cheap][2] == family:
        fallback = f"; {cheap} cannot review {family} work: the review waits as review_pending"
    elif cheap and usable(cheap, avail):
        state, detail = claude_login()
        problem = claude_login_problem(state, detail)
        fallback = ("; " + claude_login_help(problem) if problem else
                    f"; the cheap reviewer {cheap} can review with the operator's yes "
                    "(--allow-claude-review or --cheap-review-grant)")
    elif cheap:
        fallback = f"; the cheap reviewer {cheap} is not usable now either"
    return f"{profile}: {reason}{fallback}"


def executor_route(role, open_design=False, cfg=None):
    """The route for a role: the layered config's when one is given, else the
    fixed route. No route names Muse unless the config does."""
    if cfg is not None:
        return cfg.executor_route(role, open_design)
    return list(OPEN_DESIGN_ROUTE if open_design else EXECUTOR_ROUTES[role])


def availability(now_dt=None):
    """What each profile can do now: CLI found, free slots, and a limit in force."""
    now_dt = now_dt or now()
    limits = provider_limits(now_dt)
    quota = agy_quota(now_dt)
    catalogue = agy_models(now_dt)
    sandbox = claude_sandbox()
    out = {}
    for name, (executor, model, family) in MODELS.items():
        is_offered = None
        if executor == "agy":
            resolved = resolve_model(name, catalogue)
            # Unknown stays unknown; a known list without a match retires the profile.
            is_offered = None if catalogue is None else resolved is not None
            model = resolved if resolved is not None else model
        pool = agy_pool(model) if executor == "agy" else None
        live = quota.get(pool)
        limit = limits.get(limit_key(executor, model))
        if live is not None and live["until"] and (limit is None or live["until"] > limit["until"]):
            # What Antigravity reports now adds to what the log inferred and
            # never clears it: a group whose quota reads as left can still
            # refuse a run (a sub-limit the quota does not show), and the run
            # that hit it is what the log remembers. The later reset wins.
            limit = {"until": live["until"], "source": "quota"}
        path = find_optional(executor)
        incompatible = None
        if path and executor == "opencode":
            version, compatible = opencode_version(path)
            incompatible = None if compatible else version
        out[name] = {
            "executor": executor, "model": model, "family": family, "pool": pool,
            "found": bool(path),
            "incompatible": incompatible,
            "offered": is_offered,
            "slots_free": max(0, get_max_slots(executor) - len(get_active_slots(executor))),
            "cooling_until": limit["until"].isoformat(timespec="seconds") if limit else None,
            "reset_source": limit["source"] if limit else None,
            "quota_remaining": live["remaining"] if live is not None else None,
            # Claude Code's Bash sandbox, which the Claude reviewers require.
            "sandbox": sandbox if executor == "claude" else None,
        }
    return out


def incompatible_profiles(avail):
    """(profile names, version) of the OpenCode profiles this runner cannot launch."""
    names = sorted(name for name, state in avail.items() if state.get("incompatible"))
    if not names:
        return [], None
    return names, avail[names[0]]["incompatible"]


def print_not_offered(avail):
    """One line per profile the catalogue no longer offers."""
    for name, pattern in AGY_MODEL_PATTERNS.items():
        if avail[name]["offered"] is False:
            print(f"not offered: {name} ({pattern} not in agy models)")


def reserve_payload(cheap, risk, orchestrator_family):
    """The cheap reviewer and the profiles no route names, for `route --json`."""
    return {"risk": risk, "orchestrator_family": orchestrator_family, "cheap_reviewer": cheap,
            "not_by_default": {"profiles": list(MUSE_PROFILES), "warning": MUSE_WARNING}}


def print_reserve(cheap, risk, orchestrator_family, review_class="logic"):
    """The cheap reviewer line and the Muse warning of plain `route`."""
    if cheap and review_class == "fidelity" and cheap not in FIDELITY_REVIEWERS:
        print(f"cheap reviewer ({risk} risk, {orchestrator_family} orchestrator): {cheap}, "
              f"but a fidelity review takes only {', '.join(FIDELITY_REVIEWERS)}")
    elif cheap:
        print(f"cheap reviewer ({risk} risk, {orchestrator_family} orchestrator): {cheap}, only when "
              "every reviewer above is out of quota, one reviewer only, with the operator's yes")
    else:
        print(f"cheap reviewer: none for a {orchestrator_family} orchestrator; "
              "a review with no reviewer waits as review_pending")
    print(f"not by default: {MUSE_WARNING}")


def fidelity_warning(profile, reason):
    """The warning of an executor whose fidelity review route is empty or unusable."""
    return (f"{profile}: {reason}; a fidelity review takes only a reviewer with a shell "
            f"({', '.join(FIDELITY_REVIEWERS)})")


def review_class_routes(review_routes, review_class, cheap):
    """The review routes `route` prints, after the filter or reorder of the class.

    A fidelity review needs a reviewer that can run the checks, so only the
    profiles with a shell stay. A mechanical review is a logic review whose
    route starts with the cheap reviewer, when there is one: mechanical work
    does not spend Codex quota first.
    """
    routes = {}
    for family, profiles in review_routes.items():
        selected = ([p for p in profiles if p in FIDELITY_REVIEWERS]
                    if review_class == "fidelity" else list(profiles))
        if review_class == "mechanical" and cheap:
            selected = [cheap] + [p for p in selected if p != cheap]
        routes[family] = selected
    return routes


def route_short_warnings(review_class, route, review_routes, cheap, avail):
    """The short review route warnings of `route`, for a logic review only.

    Each family's route ends with the cheap reviewer, the reserve `route`
    prints apart. A mechanical review puts it first by design, and a fidelity
    review keeps only its fidelity reviewers by design, so neither gets the warning.
    """
    if review_class != "logic":
        return []
    per_family = {family: [*profiles, *([cheap] if cheap and cheap not in profiles else [])]
                  for family, profiles in review_routes.items()}
    return short_review_routes([MODELS[p][2] for p in route], [], lambda p: usable(p, avail), per_family=per_family)


def load_route_config(cwd="."):
    """The layered route config of `cwd`; a bad layer ends the command with exit 2."""
    try:
        return route_config.load(cwd)
    except route_config.ConfigError as exc:
        usage_error(str(exc))


SOURCE_LABELS = {"project-local": "project local"}


def route_line(route, source):
    """The `route:` line, naming the layer when it is not the built-in route."""
    label = SOURCE_LABELS.get(source, source)
    return "route: " + ",".join(route) + ("" if source == "builtin" else f" [{label}]")


def config_lines(cfg):
    """One `config:` line per layer that exists."""
    return [f"config: {layer['label']} {layer['path']}"
            for layer in cfg.layers if layer["exists"]]


def chosen_family(flag, cfg):
    """The --orchestrator-family flag, else the config's family."""
    return flag or cfg.orchestrator_family()


def configured_review_routes(cfg, avail, review_class, cheap, also=()):
    """Every family's review route from the config, ordered and classed.

    `also` names a family that writes here and may have no route of its own."""
    return review_class_routes(
        {family: order_route(cfg.review_route(family), avail)
         for family in dict.fromkeys([*cfg.review_families(), *also])},
        review_class, cheap)


def print_cooling(avail):
    """The `cooling:` lines, grouped by reset time and source."""
    groups: dict[tuple, list] = {}
    for name, state in avail.items():
        if state["cooling_until"]:
            groups.setdefault((state["cooling_until"], state["reset_source"]), []).append(name)
    for (until, source), names in sorted(groups.items()):
        print(f"cooling: {', '.join(names)} until {until} ({source})")


def orchestrator_warnings(family, review_routes, avail):
    """Why the orchestrator's own work may have no reviewer now.

    A reviewer of the orchestrator's family never reads that work, the cheap
    reviewer included, so there is no reserve to name.
    """
    reviewers = [p for p in review_routes.get(family, []) if MODELS[p][2] != family]
    if any(usable(p, avail) for p in reviewers):
        return []
    if not reviewers:
        return [f"{ORCHESTRATOR}: no review route for {family} work; "
                f"set review_routes.{family}"]
    _, reason = no_reviewer_reason(family, reviewers, avail)
    return [f"{ORCHESTRATOR}: {reason}; the review waits as review_pending"]


def warn_cheap_login(review_class, cheap, review_routes, avail, warnings):
    """Add the login instruction to `warnings` when the cheap reviewer is wanted without one."""
    # The cheap reviewer is the way out of a warning, and a mechanical review
    # starts every route with it: say now whether it can run, warning or not.
    cheap_in_routes = bool(cheap) and any(
        cheap in profiles for profiles in review_routes.values())
    login_wanted = ((bool(warnings) and review_class != "fidelity")
                    or (review_class == "mechanical" and cheap_in_routes))
    if login_wanted and cheap and avail[cheap]["found"]:
        state, detail = claude_login()
        avail[cheap]["login"] = detail if state == "ok" else state
        reason = claude_login_problem(state, detail)
        if reason:
            warnings.append(claude_login_help(reason))


def cmd_route(a):
    cfg = load_route_config(a.cwd)
    orchestrator_family = chosen_family(a.orchestrator_family, cfg)
    avail = availability()
    peak = in_peak()
    risk = "high" if a.open_design or a.review_class == "fidelity" else a.risk
    route = executor_route(a.role, a.open_design, cfg)
    writes_here = route == [ORCHESTRATOR]
    # The cheap reviewer is of the orchestrator's family: never for its own work.
    cheap = None if writes_here else cheap_reviewer(orchestrator_family, risk)
    review_routes = configured_review_routes(cfg, avail, a.review_class, cheap,
                                             [orchestrator_family] if writes_here else [])
    if writes_here:
        warnings = orchestrator_warnings(orchestrator_family, review_routes, avail)
    else:
        route = order_route(route, avail)
        warnings = [w for w in (review_warning(p, avail, cheap, review_routes, a.review_class)
                                for p in route) if w]
    load_warning = oversubscription_warning(len(get_active_slots()), cpu_count())
    warn_cheap_login(a.review_class, cheap, review_routes, avail, warnings)
    if not writes_here:
        warnings += route_short_warnings(a.review_class, route, review_routes, cheap, avail)
    warnings = sandbox_warning(avail, warnings)
    quota = quota_summary(avail)
    bad_names, bad_version = incompatible_profiles(avail)
    if a.json:
        payload = {"role": a.role, "route": route, "peak": peak, "review_routes": review_routes,
                   "review_class": a.review_class,
                   **reserve_payload(cheap, risk, orchestrator_family),
                   "profiles": avail, "quota": quota, "warnings": warnings,
                   "long_limits": long_limits(avail),
                   "config": {"layers": cfg.layers, "sources": cfg.sources}}
        if bad_names:
            payload["incompatible"] = {"profiles": bad_names, "opencode": bad_version,
                                       "fix": incompatible_message(bad_version)}
        print(json.dumps(payload, indent=2))
        return
    print(route_line(route, cfg.executor_source(a.role, a.open_design)))
    print(f"review class: {a.review_class}")
    for line in config_lines(cfg):
        print(line)
    print_lines(long_limit_lines(avail))
    if load_warning:
        print(load_warning)
    if bad_names:
        print(f"incompatible: {', '.join(bad_names)} (opencode {bad_version}) "
              f"— {incompatible_message(bad_version)}")
    print_not_offered(avail)
    if peak:
        print("peak: DeepSeek peak hours, Flash costs double now; the route does not change")
    if quota:
        print("agy quota: " + ", ".join(
            f"{pool} {state['remaining'] * 100:.0f}%" + (f" until {state['until']}" if state["until"] else "")
            for pool, state in quota.items()))
    if writes_here:
        print(f"executor: {orchestrator_name(orchestrator_family)}, the model of this session, writes the code")
    for profile in route:
        family = profile_family(profile, orchestrator_family)
        print(f"review route after {profile} ({family}): " + ",".join(review_routes[family]))
    print_reserve(cheap, risk, orchestrator_family, a.review_class)
    print_cooling(avail)
    missing = sorted({state["executor"] for state in avail.values() if not state["found"]})
    if missing:
        print("missing CLI: " + ", ".join(missing))
    for warning in warnings:
        print(f"warning: {warning}")
