"""Delegate status, fetches and the panel data the collector writes."""

import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from progress_lib.registry import (
    ASSETS_DIR, OUTPUT_NAMES, REF_RE, load_registry, resolve_project, write_json_if_changed,
)
from progress_lib.repo import git, merge_subjects, resolve_ref, run_cmd
from progress_lib.model import (
    ProjectView, card_states, load_project, milestone_rows, project_row, read_logged_runs,
    summary, unknown_card_alerts, unknown_milestone_alerts,
)


class CollectorStopped(Exception):
    """The watcher was signalled while a fetch was running."""


def find_delegate(explicit=None):
    # An explicit path or DELEGATE_PY is honoured even when it is wrong: the
    # failure must be reported, never hidden by silently falling back.
    if explicit:
        return str(Path(explicit).expanduser())
    if os.environ.get("DELEGATE_PY"):
        return str(Path(os.environ["DELEGATE_PY"]).expanduser())
    for candidate in (ASSETS_DIR / "delegate.py", ASSETS_DIR.parent / "delegate-assets" / "delegate.py"):
        if candidate.is_file():
            return str(candidate)
    return None


def load_active_runs(delegate_path=None):
    path = find_delegate(delegate_path)
    if not path:
        return [], {
            "projeto": "",
            "tipo": "delegate_indisponivel",
            "detalhe": "delegate.py não encontrado",
        }
    try:
        result = run_cmd([sys.executable or "python3", path, "status", "--json"], timeout=60)
    except (OSError, subprocess.SubprocessError) as exc:
        return [], {
            "projeto": "",
            "tipo": "delegate_indisponivel",
            "detalhe": "delegate.py status --json falhou: %s" % exc,
        }
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "exit %d" % result.returncode).strip()
        detail = detail.splitlines()[-1] if detail else "exit %d" % result.returncode
        return [], {
            "projeto": "",
            "tipo": "delegate_indisponivel",
            "detalhe": "delegate.py status --json falhou: %s" % detail,
        }
    try:
        data = json.loads(result.stdout)
    except ValueError as exc:
        return [], {
            "projeto": "",
            "tipo": "delegate_indisponivel",
            "detalhe": "delegate.py status --json devolveu saída inválida: %s" % exc,
        }
    active = data.get("active") if isinstance(data, dict) else None
    if not isinstance(active, list):
        return [], {
            "projeto": "",
            "tipo": "delegate_indisponivel",
            "detalhe": "delegate.py status --json não devolveu a lista active",
        }
    return [run for run in active if isinstance(run, dict)], None


def minutes(age_s):
    try:
        return max(0, int(age_s) // 60)
    except (TypeError, ValueError):
        return 0


def stop_fetch_group(proc):
    """Terminate the process group this fetch created, then kill it."""
    pgid = proc.pid
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except OSError:
        pass
    deadline = time.monotonic() + 1
    gone = False
    while time.monotonic() < deadline:
        proc.poll()
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            gone = True
            break
        except OSError:
            break
        time.sleep(0.05)
    if not gone:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass
    try:
        proc.wait(timeout=1)
    except subprocess.TimeoutExpired:
        pass


def run_fetch(repo, branch, stop_event=None, timeout=30):
    """Run a contained fetch; return (ok, detail, stopped)."""
    if stop_event is not None and stop_event.is_set():
        return False, "", True
    args = [
        "git", "-C", str(repo),
        "-c", "gc.auto=0", "-c", "maintenance.auto=false",
        "fetch", "--quiet", "--no-recurse-submodules", "--no-write-fetch-head",
        "origin", "--", branch,
    ]
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    false_path = shutil.which("false")
    if false_path:
        env["GIT_ASKPASS"] = false_path
        env["SSH_ASKPASS"] = false_path
    env["SSH_ASKPASS_REQUIRE"] = "never"
    if (
        not env.get("GIT_SSH_COMMAND")
        and not env.get("GIT_SSH")
        and not git(repo, "config", "--get", "core.sshCommand")
    ):
        env["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes"
    start = time.monotonic()
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace") as errors:
        try:
            proc = subprocess.Popen(
                args,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=errors,
                env=env,
                start_new_session=True,
            )
        except OSError as exc:
            return False, "git fetch falhou em %s: %s" % (repo, exc), False
        while proc.poll() is None:
            if stop_event is not None and stop_event.is_set():
                stop_fetch_group(proc)
                return False, "git fetch interrompido em %s" % repo, True
            if time.monotonic() - start >= timeout:
                stop_fetch_group(proc)
                return False, "git fetch excedeu %d segundos em %s" % (timeout, repo), False
            time.sleep(0.05)
        errors.seek(0)
        detail = (errors.read() or "").strip().splitlines()
    if proc.returncode != 0:
        return False, "git fetch falhou em %s%s" % (
            repo,
            ": " + detail[-1] if detail else "",
        ), False
    return True, "", False


def fetch_projects(projects, stop_event=None):
    """Fetch `origin/<branch>` refs; return ({path: detail}, attempted paths)."""
    failures = {}
    attempted = set()
    for project in projects:
        path = resolve_project(project["path"])
        ref = project["ref"]
        if not isinstance(ref, str) or not ref.startswith("origin/"):
            continue
        branch = ref[len("origin/"):]
        attempted.add(path)
        if not branch or not REF_RE.fullmatch(branch):
            failures[path] = "branch inválida em %s: %r" % (path, branch)
            continue
        ok, detail, stopped = run_fetch(project["path"], branch, stop_event)
        if stopped:
            raise CollectorStopped()
        if not ok:
            failures[path] = detail
    return failures, attempted


def empty_project_row(view):
    return {
        "id": view.id,
        "nome": view.title,
        "feito": 0,
        "total": 0,
        "pct": 0,
        "validado": 0,
        "validadoPct": 0,
        "resumo": summary(0, 0, view.unit, 0),
        "legenda": view.note,
    }


def previous_rows(out_dir, project_id):
    """Rows of `project_id` from the last panel, or None when there is none."""
    if not out_dir:
        return None
    out = Path(out_dir).expanduser()
    try:
        projetos = json.loads((out / "projetos.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(projetos, list):
        return None
    row = next(
        (item for item in projetos
         if isinstance(item, dict) and item.get("id") == project_id),
        None,
    )
    if row is None:
        return None
    try:
        marcos = json.loads((out / "marcos.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        marcos = []
    if not isinstance(marcos, list):
        marcos = []
    rows = []
    for item in marcos:
        if not (isinstance(item, dict) and item.get("projeto") == project_id):
            continue
        kept = dict(item)
        if not isinstance(kept.get("titulo"), str) or not kept["titulo"]:
            kept["titulo"] = kept.get("marco") if isinstance(kept.get("marco"), str) else ""
        if not isinstance(kept.get("legenda"), str):
            kept["legenda"] = ""
        rows.append(kept)
    return row, rows


def panel_registry(carried_failures):
    carried = dict(carried_failures or {})
    try:
        registry = load_registry()
    except (OSError, ValueError) as exc:
        alert = {"projeto": "", "tipo": "registro_invalido",
                 "detalhe": "projects.json inválido: %s" % exc}
        return None, [alert], carried
    projects = registry["projects"]
    origin_paths = {
        resolve_project(project["path"]) for project in projects
        if isinstance(project.get("ref"), str)
        and project["ref"].startswith("origin/")
    }
    carried = {path: detail for path, detail in carried.items()
               if resolve_project(path) in origin_paths}
    return projects, list(registry.get("alerts", [])), carried


def panel_fetch_failures(projects, carried, fetch=False, stop_event=None):
    if not fetch:
        return carried
    failures, attempted = fetch_projects(projects, stop_event=stop_event)
    kept = {path: detail for path, detail in carried.items()
            if path not in attempted}
    kept.update(failures)
    return kept


def panel_loaded_projects(projects, alerts):
    loaded = []
    for project in projects:
        view = ProjectView(project["path"], project["ref"], project.get("id"))
        try:
            sha, error = resolve_ref(project["path"], project["ref"])
            if sha is None:
                loaded.append({"project": project, "view": view, "sha": None,
                               "log_error": error or "cannot resolve %s" % project["ref"]})
                continue
            view = load_project(project["path"], project["ref"], sha=sha,
                                stored_id=project.get("id"))
            if view.stored_id and view.map_id and view.map_id != view.stored_id:
                detail = ("o id do mapa mudou de %s para %s; rode add %s --ref %s de novo"
                          % (view.stored_id, view.map_id,
                             shlex.quote(project["path"]), project["ref"]))
                alerts.append({"projeto": view.id, "tipo": "id_mapa_mudou",
                               "detalhe": detail})
            loaded.append({"project": project, "view": view, "sha": sha,
                           "log_error": None})
        except Exception as exc:  # one project never stops the others
            loaded.append({"project": project, "view": view, "sha": None,
                           "internal": exc})
    return loaded


def panel_carried_alerts(carried, loaded):
    path_to_id = {resolve_project(item["project"]["path"]): item["view"].id
                  for item in loaded}
    return [{"projeto": path_to_id.get(resolve_project(path), Path(path).name),
             "tipo": "fetch_falhou", "detalhe": detail}
            for path, detail in carried.items()]


def panel_execucoes(active_runs, loaded):
    by_repo: dict[str, str] = {}
    for item in loaded:
        if item["view"].repo:
            by_repo.setdefault(item["view"].repo, item["view"].id)
    rows = []
    for run in active_runs:
        repo = run.get("repo")
        project_id = by_repo.get(repo) if repo else None
        if project_id is None:
            project_id = run.get("project") or ""
        milestone = run.get("milestone")
        rows.append({
            "projeto": project_id, "repo": repo or "",
            "marco": milestone if isinstance(milestone, str) else "",
            "tarefa": run.get("id") or "", "papel": run.get("role") or "",
            "executor": run.get("profile") or "",
            "equipamento": run.get("machine") or "",
            "remoto": bool(run.get("remote")),
            "minutos": minutes(run.get("age_s")),
        })
    return rows


def panel_log_failure(error, view, out_dir):
    prior = previous_rows(out_dir, view.id)
    if prior is None:
        return ("%s; sem linhas anteriores, %s fica com feito: 0" % (error, view.id),
                empty_project_row(view), [])
    row, rows = prior
    return ("%s; mantidas as linhas anteriores de %s" % (error, view.id), row, rows)


def panel_project_rows(loaded, active_runs, logged_runs, out_dir):
    projetos = []
    marcos = []
    alerts = []
    seen_ids = set()
    for item in loaded:
        view = item["view"]
        if view.id in seen_ids:
            detail = "o id %s já pertence a outro projeto; %s não foi listado" % (
                view.id, item["project"]["path"])
            alerts.append({"projeto": view.id, "tipo": "id_duplicado",
                           "detalhe": detail})
            continue
        seen_ids.add(view.id)
        if "internal" in item:
            detail = "erro ao calcular %s: %s" % (
                item["project"]["path"], item["internal"])
            alerts.append({"projeto": view.id, "tipo": "erro_interno",
                           "detalhe": detail})
            projetos.append(empty_project_row(view))
            continue
        if item["log_error"] is not None:
            detail, row, rows = panel_log_failure(item["log_error"], view, out_dir)
            alerts.append({"projeto": view.id, "tipo": "git_log_falhou",
                           "detalhe": detail})
            projetos.append(row)
            marcos.extend(rows)
            continue
        if not view.valid:
            alerts.append({"projeto": view.id, "tipo": "mapa_invalido",
                           "detalhe": "; ".join(view.issues)})
            projetos.append(empty_project_row(view))
            continue
        try:
            subjects, log_error = merge_subjects(view.path, item["sha"])
            if log_error is not None:
                detail, row, rows = panel_log_failure(log_error, view, out_dir)
                alerts.append({"projeto": view.id, "tipo": "git_log_falhou",
                               "detalhe": detail})
                projetos.append(row)
                marcos.extend(rows)
                continue
            states = card_states(view, active_runs, subjects)
            row = project_row(view, states)
            rows = milestone_rows(view, states)
            projetos.append(row)
            marcos.extend(rows)
            alerts.extend(unknown_card_alerts(view, subjects))
            alerts.extend(unknown_milestone_alerts(view, active_runs, logged_runs))
        except Exception as exc:  # one project never stops the others
            detail = "erro ao calcular %s: %s" % (item["project"]["path"], exc)
            alerts.append({"projeto": view.id, "tipo": "erro_interno",
                           "detalhe": detail})
            projetos.append(empty_project_row(view))
    return projetos, marcos, alerts


def build_panel(fetch=False, delegate_path=None, out_dir=None,
                carried_failures=None, stop_event=None):
    """Return (projetos, marcos, execucoes, alertas, fetch failures)."""
    projects, alerts, carried = panel_registry(carried_failures)
    if projects is None:
        return [], [], [], alerts, carried
    carried = panel_fetch_failures(projects, carried, fetch, stop_event)
    active_runs, delegate_alert = load_active_runs(delegate_path)
    if delegate_alert:
        alerts.append(delegate_alert)
    logged_runs = read_logged_runs()
    loaded = panel_loaded_projects(projects, alerts)
    alerts.extend(panel_carried_alerts(carried, loaded))
    execucoes = panel_execucoes(active_runs, loaded)
    projetos, marcos, project_alerts = panel_project_rows(
        loaded, active_runs, logged_runs, out_dir)
    alerts.extend(project_alerts)
    return projetos, marcos, execucoes, alerts, carried


def write_panel(out_dir, fetch=False, delegate_path=None,
                carried_failures=None, stop_event=None):
    projetos, marcos, execucoes, alertas, carried = build_panel(
        fetch,
        delegate_path,
        out_dir=out_dir,
        carried_failures=carried_failures,
        stop_event=stop_event,
    )
    out = Path(out_dir).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    for name, value in zip(OUTPUT_NAMES, (projetos, marcos, execucoes, alertas)):
        write_json_if_changed(out / ("%s.json" % name), value)
    return projetos, marcos, execucoes, alertas, carried
