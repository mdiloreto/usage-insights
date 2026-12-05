#!/usr/bin/env python3
"""One headless Omarchy quota pass; no auth refresh or forced probes."""

import copy
import fcntl
import json
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

MAX_BYTES = 256 * 1024
# A native collector may pay a cold local-stats scan: its --limits-only path
# reuses a cached scan for 900 s and then re-runs it, which measured 48 s for
# Codex's native path on a real host while a warm probe takes 1 s. The bound has
# to clear a real scan, not only a warm one, or the reading goes stale.
TIMEOUT = 100
COLLECTOR_PREFIX = "omarchy-agent-usage-"
# Batch updater shipped beside the per-provider collectors, not a provider.
BATCH_UPDATER = "update"
# The id becomes part of an executable filename and argv, so the charset is
# limited to lowercase alphanumerics: no path separators, no leading dash, no
# uppercase, no spaces, and \Z stops a trailing newline from slipping through.
PROVIDER_NAME = re.compile(r"[a-z][a-z0-9]{0,31}\Z")
NATIVE_STATUS_MESSAGES = {
    "Limits paused": "native status: Limits paused",
    "Sign-in expired": "native status: Sign-in expired",
    "Waiting for auth": "native status: Waiting for auth",
    "Claude limits unavailable": "native status: Claude limits unavailable",
}
CLAUDE_QUOTA_DIAGNOSTICS = {
    "Anthropic's usage endpoint is rate limiting checks right now": "native quota endpoint rate limited",
    "Couldn't reach Anthropic's usage endpoint.": "native quota endpoint unreachable",
    "Anthropic refused Claude Code's sign-in.": "native quota endpoint refused sign-in",
    "Anthropic's usage endpoint returned an invalid answer.": "native quota endpoint invalid data",
    "Anthropic's usage endpoint returned no limits.": "native quota endpoint missing quota data",
    "Anthropic's usage endpoint returned status ": "native quota endpoint rejected request",
}

# Private Omarchy interface: preserve native quota/auth/cache handling, but
# bypass the transcript scan that even --limits-only performs on a cold cache.
CLAUDE_QUOTA_BOOTSTRAP = """
import datetime
import inspect
import math
import runpy
import sys

try:
    native = runpy.run_path(sys.argv[1], run_name='herdr_quota_adapter')
    main = native.get('main')
    if not inspect.isfunction(main):
        raise ValueError('unsupported main')
    scope = main.__globals__
    local_stats, emit = scope.get('local_stats'), scope.get('emit')
    scoped_limits = scope.get('scoped_limits')
    usage_bucket = scope.get('usage_bucket')
    normalize_utilization = scope.get('normalize_utilization')
    if (scope.get('AGENT_ID') != 'claude' or not callable(local_stats)
            or not callable(emit) or not {'local_stats', 'emit'} <= set(main.__code__.co_names)):
        raise ValueError('unsupported collector')
    inspect.signature(main).bind()
    inspect.signature(local_stats).bind(None, 0, use_index=True)
    inspect.signature(emit).bind({}, sort_keys=True)
    inspect.signature(scoped_limits).bind({})
    inspect.signature(usage_bucket).bind({}, 'five_hour')
    inspect.signature(normalize_utilization).bind(0)
except Exception:
    raise SystemExit(78) from None

def no_history(claude_dir, max_age, use_index=True):
    return {}

def quota_emit(record, **kwargs):
    record['hasLocalStats'] = False
    return emit(record, **kwargs)

def amount(value):
    if type(value) not in (int, float):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) and number >= 0 else None

def quota_scopes(payload):
    original = scoped_limits(payload)
    if not isinstance(original, list):
        raise SystemExit(78)
    if any(isinstance(row, dict) and amount(row.get('percent')) is not None for row in original):
        return original
    for key in ('five_hour', 'seven_day'):
        bucket = usage_bucket(payload, key)
        if bucket is not None and amount(normalize_utilization(bucket.get('utilization'))) is not None:
            return original
    extra = payload.get('extra_usage')
    if not isinstance(extra, dict) or extra.get('is_enabled') is not True:
        return original
    cap, used = amount(extra.get('monthly_limit')), amount(extra.get('used_credits'))
    if cap is None or cap <= 0 or used is None:
        return original
    percent = used / cap
    if not math.isfinite(percent):
        return original
    reset = ''
    raw_reset = extra.get('resets_at')
    if isinstance(raw_reset, str):
        try:
            parsed = datetime.datetime.fromisoformat(raw_reset.replace('Z', '+00:00'))
            if parsed.tzinfo is not None:
                reset = parsed.isoformat()
        except ValueError:
            pass
    return original + [{'label': 'Monthly spend', 'percent': percent, 'resetsAt': reset}]

scope['local_stats'] = no_history
scope['emit'] = quota_emit
scope['scoped_limits'] = quota_scopes
sys.argv = [sys.argv[1], '--limits-only']
raise SystemExit(main())
"""

# Same idea for Codex: its --limits-only still scans local history once the
# cached scan expires, which can cost minutes and gigabytes.
# PROVIDER and ARITY (of cached_local_stats) are prepended per provider.
CACHED_STATS_BOOTSTRAP = """
import inspect
import runpy
import sys

try:
    native = runpy.run_path(sys.argv[1], run_name='herdr_quota_adapter')
    main = native.get('main')
    if not inspect.isfunction(main):
        raise ValueError('unsupported main')
    scope = main.__globals__
    cached_local_stats = scope.get('cached_local_stats')
    if (scope.get('AGENT_ID') != PROVIDER or not callable(cached_local_stats)
            or 'cached_local_stats' not in main.__code__.co_names):
        raise ValueError('unsupported collector')
    inspect.signature(main).bind()
    inspect.signature(cached_local_stats).bind(*[None] * ARITY)
except Exception:
    raise SystemExit(78) from None

def no_history(*args, **kwargs):
    return {'hasLocalStats': False}

scope['cached_local_stats'] = no_history
sys.argv = [sys.argv[1], '--limits-only']
raise SystemExit(main())
"""
# Copilot has two collector shapes: the mateod.agents plugin wrapper (which
# loads UPSTREAM and OPENCODE modules) and the upstream Omarchy collector.
# Both scan local history/opencode.db even under --limits-only; bypass scans
# and model probes while preserving quota/auth/account-pinning behavior.
COPILOT_QUOTA_BOOTSTRAP = """
import inspect
import runpy
import sys

try:
    native = runpy.run_path(sys.argv[1], run_name='herdr_quota_adapter')
    upstream = native.get('UPSTREAM')
    opencode = native.get('OPENCODE')
    if inspect.ismodule(upstream) and inspect.ismodule(opencode):
        main = getattr(upstream, 'main', None)
        cached_scan = getattr(upstream, 'cached_scan', None)
        blank_stats = getattr(upstream, 'blank_stats', None)
        probe = getattr(opencode, 'cached_probe_models', None)
        if (getattr(upstream, 'AGENT_ID', None) != 'copilot'
                or not inspect.isfunction(main)
                or not callable(cached_scan)
                or not callable(blank_stats)
                or not callable(probe)
                or 'cached_scan' not in main.__code__.co_names):
            raise ValueError('unsupported plugin collector')
        inspect.signature(main).bind()
        inspect.signature(cached_scan).bind('copilot', [], 0, None)
        inspect.signature(blank_stats).bind()
        inspect.signature(probe).bind('github-copilot', '', False)

        def no_scan(*args, **kwargs):
            return {**blank_stats(), 'nativeHasStats': False, 'opencodeHasStats': False}

        def no_probe(*args, **kwargs):
            return {'ready': False}

        upstream.cached_scan = no_scan
        opencode.cached_probe_models = no_probe
    else:
        main = native.get('main')
        if not inspect.isfunction(main):
            raise ValueError('unsupported main')
        scope = main.__globals__
        cached_scan = scope.get('cached_scan')
        blank_stats = scope.get('blank_stats')
        if (scope.get('AGENT_ID') != 'copilot'
                or not callable(cached_scan)
                or not callable(blank_stats)
                or 'cached_scan' not in main.__code__.co_names):
            raise ValueError('unsupported collector')
        inspect.signature(main).bind()
        inspect.signature(cached_scan).bind('copilot', [], 0, None)
        inspect.signature(blank_stats).bind()

        def no_scan(*args, **kwargs):
            return blank_stats()

        scope['cached_scan'] = no_scan
except Exception:
    raise SystemExit(78) from None

sys.argv = [sys.argv[1], '--limits-only']
raise SystemExit(main())
"""
# Seconds to wait after a successful pass. Claude's usage endpoint rate limits
# a probe made about 60 s after a success, so it waits longer.
SUCCESS_INTERVAL = {"claude": 150}
DEFAULT_SUCCESS_INTERVAL = 60
QUOTA_ONLY_BOOTSTRAPS = {
    "claude": CLAUDE_QUOTA_BOOTSTRAP,
    "codex": "PROVIDER, ARITY = 'codex', 1\n" + CACHED_STATS_BOOTSTRAP,
    "copilot": COPILOT_QUOTA_BOOTSTRAP,
}
COPILOT_PLUGIN_RELATIVE = Path("omarchy/plugins/mateod.agents/agent-usage-copilot")
# Antigravity has no collector here: the quota helper's bundle carries the one
# script that runs agy, and it keeps its own saved reading and backoff.
AGY_SCRIPT = ".local/lib/herdr-quota-v1/mods/usage-limits-fleet-canary/helpers/agy-usage.sh"
AGY_OUTCOMES = {"ok", "failed", "signed-out", "unsupported", "pending"}
NOT_INSTALLED = 127


def log(provider: str, message: str, stream: Any = None) -> None:
    try:
        print(f"herdr-fleet-quota-refresh: {provider}: {message}",
              file=sys.stdout if stream is None else stream, flush=True)
    except (OSError, ValueError):
        # A closed or broken stdout (a journal pipe that went away) must not turn
        # a refresh into an unexplained failure: the work still happened.
        pass


def collectors(bin_dir: Path) -> list[str]:
    try:
        names = os.listdir(bin_dir)
    except OSError:
        return []
    ids = [name[len(COLLECTOR_PREFIX):] for name in names
           if name.startswith(COLLECTOR_PREFIX)
           and PROVIDER_NAME.fullmatch(name[len(COLLECTOR_PREFIX):])
           and name[len(COLLECTOR_PREFIX):] != BATCH_UPDATER
           and (bin_dir / name).is_file()]
    return sorted(ids)


def directory(path: Path) -> None:
    for node in reversed((path, *path.parents)):
        try:
            node.mkdir(mode=0o700)
        except FileExistsError:
            pass
        if not stat.S_ISDIR(node.lstat().st_mode):
            raise OSError("unsafe directory")


def regular(path: Path) -> None:
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return
    if not stat.S_ISREG(mode):
        raise OSError("unsafe file")


def reject_constant(value: str) -> None:
    raise ValueError("non-JSON constant")


def decode(raw: bytes) -> dict[str, Any]:
    if len(raw) > MAX_BYTES:
        raise ValueError("oversized record")
    value = json.loads(raw, parse_constant=reject_constant)
    if not isinstance(value, dict):
        raise ValueError("not an object")
    return value


def read(path: Path) -> dict[str, Any]:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise OSError("unsafe file")
        return decode(source.read(MAX_BYTES + 1))


def atomic(path: Path, value: dict[str, Any]) -> None:
    regular(path)
    raw = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
    if len(raw) > MAX_BYTES:
        raise ValueError("oversized result")
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as target:
            target.write(raw)
            target.flush()
            os.fsync(target.fileno())
        regular(path)
        os.replace(name, path)
        dfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        Path(name).unlink(missing_ok=True)


def stamp(value: Any) -> int:
    return value if type(value) is int and 0 < value < 10**15 else 0


def valid_record(record: dict[str, Any], provider: str) -> bool:
    return (record.get("id") == provider
            and isinstance(record.get("limits", []), list)
            and isinstance(record.get("accounts", []), list)
            and all(isinstance(a, dict) and isinstance(a.get("limits", []), list)
                    for a in record.get("accounts", [])))


def usable_quota(record: dict[str, Any]) -> bool:
    def amount(value: Any) -> bool:
        return type(value) in (int, float) and 0 <= value <= sys.float_info.max

    balance = record.get("balance")
    return (any(isinstance(window, dict) and window.get("invalid") is not True
                and amount(window.get("percent")) for window in record.get("limits", []))
            or isinstance(balance, dict) and balance.get("invalid") is not True
            and amount(balance.get("remaining")))


def fresh(new: dict[str, Any], old: dict[str, Any], field: str, stale: str,
          started_ms: int, observed_ms: int) -> bool:
    fetched = stamp(new.get(field))
    # Cached windows may have been auto-opened to zero after reset. Only a
    # measurement stamped during this invocation can replace historical quota.
    return (started_ms <= fetched <= observed_ms and fetched > stamp(old.get(field))
            and new.get(stale) is not True and usable_quota(new))


def stale_record(record: dict[str, Any]) -> dict[str, Any]:
    result = copy.deepcopy(record)
    result["limitsStale"] = True
    for account in result.get("accounts", []):
        if isinstance(account, dict):
            account["stale"] = True
    return result


def merge(new: dict[str, Any], old: dict[str, Any], started_ms: int,
          observed_ms: int) -> tuple[dict[str, Any], bool]:
    root_fresh = fresh(new, old, "limitsFetchedAt", "limitsStale", started_ms, observed_ms)
    result = copy.deepcopy(new if root_fresh else (old or new))
    result["limitsStale"] = not root_fresh
    accounts = new.get("accounts")
    previous = old.get("accounts", [])
    if not accounts and previous:
        return stale_record(old), False
    if not accounts:
        return result, root_fresh
    if not isinstance(accounts, list) or not all(isinstance(a, dict) for a in accounts):
        return stale_record(old or {"id": new["id"], "limits": []}), False
    previous = previous if isinstance(previous, list) else []

    def identities(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
        ids = [a.get("id") for a in rows if isinstance(a, dict)]
        return {a["id"]: a for a in rows if isinstance(a, dict)
                and isinstance(a.get("id"), str) and a["id"]
                and ids.count(a["id"]) == 1}

    before, incoming = identities(previous), identities(accounts)
    if len(incoming) != len(accounts) or len(before) != len(previous):
        return stale_record(old or new), False
    merged = []
    all_fresh = True
    for account in accounts:
        identity = account.get("id")
        known = isinstance(identity, str) and identity in incoming
        saved = before.get(identity, {}) if known else {}
        ok = known and fresh(account, saved, "fetchedAt", "stale", started_ms, observed_ms)
        row = copy.deepcopy(account if ok else (saved or account))
        # Activity is current metadata, not evidence that old quota is fresh.
        row["active"] = account.get("active") is True
        row["stale"] = not ok
        merged.append(row)
        all_fresh = all_fresh and ok
    for identity, account in before.items():
        if identity not in incoming:
            row = copy.deepcopy(account)
            row.update(stale=True, active=False)
            merged.append(row)
            all_fresh = False
    result["accounts"] = merged
    return result, all_fresh


def run_group(command: list[str], environment: dict[str, str]) -> tuple[int, bytes]:
    """Runs one command in its own process group, killed at TIMEOUT or on exit."""
    with tempfile.TemporaryFile() as output:
        process = subprocess.Popen(command, env=environment,
                                   stdin=subprocess.DEVNULL, stdout=output,
                                   stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            code = process.wait(timeout=TIMEOUT)
            output.seek(0)
            return code, output.read(MAX_BYTES + 1)
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()


def safe_plugin_executable(path: Path, config_home: Path) -> bool:
    try:
        relative = path.relative_to(config_home)
        uid = os.geteuid()
        current = config_home
        for part in (None, *relative.parts[:-1]):
            if part is not None:
                current = current / part
            dir_stat = current.lstat()
            if (not stat.S_ISDIR(dir_stat.st_mode)
                    or dir_stat.st_uid != uid
                    or (dir_stat.st_mode & 0o022) != 0):
                return False
        file_stat = path.lstat()
        if (not stat.S_ISREG(file_stat.st_mode)
                or file_stat.st_uid != uid
                or (file_stat.st_mode & 0o022) != 0):
            return False
        return os.access(path, os.X_OK)
    except (OSError, ValueError):
        return False


def collector_executable(provider: str, environment: dict[str, str]) -> Path:
    if provider == "copilot":
        raw_config = environment.get("XDG_CONFIG_HOME")
        try:
            config_home = (Path(raw_config)
                           if isinstance(raw_config, str) and raw_config
                           and os.path.isabs(raw_config)
                           and os.path.normpath(raw_config) == raw_config
                           else Path.home() / ".config")
            plugin = config_home / COPILOT_PLUGIN_RELATIVE
            if safe_plugin_executable(plugin, config_home):
                return plugin
            if os.path.lexists(plugin):
                log("copilot", "mateod.agents plugin rejected (symlinked, foreign-owned, group/world-writable, or non-executable path); using the Omarchy collector")
        except (OSError, RuntimeError, ValueError):
            pass
    return Path(environment["OMARCHY_PATH"]) / "bin" / f"{COLLECTOR_PREFIX}{provider}"


def collect(executable: Path, environment: dict[str, str], provider: str) -> dict[str, Any]:
    bootstrap = QUOTA_ONLY_BOOTSTRAPS.get(provider)
    command = ([sys.executable, "-B", "-c", bootstrap, str(executable)]
               if bootstrap else [str(executable), "--limits-only"])
    code, raw = run_group(command, environment)
    if code:
        if bootstrap and code == 78:
            log(provider, "quota-only adapter unavailable or incompatible; no CLI fallback (exit 78)")
        else:
            log(provider, f"collector failed (exit {code})")
        raise ValueError("collector failure")
    record = decode(raw)
    if not valid_record(record, provider):
        raise ValueError("wrong provider")
    return record


def refresh_agy(environment: dict[str, str]) -> bool:
    script = Path.home() / AGY_SCRIPT
    try:
        # Checked first: a shell may report a missing script as 127 too.
        if not script.is_file():
            log("agy", "usage script missing; install the quota helper")
            return False
        code, raw = run_group(["/bin/sh", str(script)], environment)
        if code == NOT_INSTALLED:
            log("agy", "not installed")
            return True
        outcome = decode(raw).get("outcome") if code == 0 else None
    except (OSError, ValueError, RecursionError, subprocess.TimeoutExpired):
        outcome = None
    if not isinstance(outcome, str) or outcome not in AGY_OUTCOMES:
        log("agy", "usage script failed or timed out")
        return False
    log("agy", outcome)
    return outcome in ("ok", "pending")


def refresh(provider: str, usage: Path, control: Path, environment: dict[str, str]) -> bool:
    destination = usage / f"{provider}.json"
    state_path = control / f"{provider}.state"
    old: dict[str, Any] = {}
    try:
        regular(destination)
        try:
            old = read(destination)
            if not valid_record(old, provider):
                old = {}
        except (FileNotFoundError, ValueError, RecursionError):
            pass
        regular(state_path)
        try:
            state = read(state_path)
        except FileNotFoundError:
            state = {"failures": 0, "next": 0}
        failures, next_attempt = state.get("failures"), state.get("next")
        if (type(failures) is not int or not 0 <= failures <= 5
                or type(next_attempt) is not int or not 0 <= next_attempt <= int(time.time()) + 900):
            raise ValueError("invalid control state")
        if time.time() < next_attempt:
            log(provider, "retry deferred (persisted backoff)")
            return True
        delay = min(60 * 2**failures, 900)
        reservation = {"failures": min(failures + 1, 5), "next": int(time.time()) + delay}
        # Fail closed: no remote call until the next attempt is durably reserved.
        atomic(state_path, reservation)
    except (OSError, ValueError, RecursionError):
        log(provider, "unsafe record or control state unavailable; no collector called")
        return False

    try:
        try:
            started_ms = time.time_ns() // 1_000_000
            new = collect(collector_executable(provider, environment), environment, provider)
            observed_ms = time.time_ns() // 1_000_000
            native_status = new.get("usageStatusText")
            if isinstance(native_status, str) and native_status in NATIVE_STATUS_MESSAGES:
                log(provider, NATIVE_STATUS_MESSAGES[native_status])
            if provider == "claude" and isinstance(new.get("authHelpText"), str):
                for prefix, message in CLAUDE_QUOTA_DIAGNOSTICS.items():
                    if new["authHelpText"].startswith(prefix):
                        log(provider, message)
                        break
            record, success = merge(new, old, started_ms, observed_ms)
        except (OSError, ValueError, RecursionError, subprocess.TimeoutExpired):
            log(provider, "collector unavailable, timed out, or invalid; retaining prior quota")
            record = stale_record(old or {"id": provider, "limits": [], "limitsFetchedAt": 0})
            success = False
        atomic(destination, record)
        if success:
            atomic(state_path, {"failures": 0, "next": int(time.time())
                                 + SUCCESS_INTERVAL.get(provider, DEFAULT_SUCCESS_INTERVAL)})
            log(provider, "fresh quota published")
        else:
            log(provider, f"stale/unknown quota published; retry deferred {delay}s")
        return success
    except (OSError, ValueError, RecursionError):
        log(provider, "record/control write failed; reserved retry remains in effect")
        return False


def interrupted(signum: int, frame: Any) -> None:
    raise KeyboardInterrupt


def main() -> int:
    arguments = sys.argv[1:]
    environment = dict(os.environ)
    environment["OMARCHY_PATH"] = environment.get("OMARCHY_PATH") or "/usr/share/omarchy"
    if "--list" in arguments:
        if arguments != ["--list"]:
            log("arguments", "--list takes no provider names", sys.stderr)
            return 2
        try:
            for provider in collectors(Path(environment["OMARCHY_PATH"]) / "bin"):
                print(provider, flush=True)
        except BrokenPipeError:
            # The listing is meant to be piped; a reader that quits early is not
            # an error. Point the descriptor at devnull so the interpreter's
            # final flush cannot raise a second time.
            os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return 0
    providers = arguments or ["claude", "copilot"]
    if BATCH_UPDATER in providers:
        log("arguments", "refusing the batch updater; name a provider such as claude or copilot")
        return 2
    if any(not PROVIDER_NAME.fullmatch(p) for p in providers):
        log("arguments", "invalid provider name; allowed: [a-z][a-z0-9]*, at most 32 characters")
        return 2
    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupted)
    state = Path(environment.get("XDG_STATE_HOME") or str(Path.home() / ".local/state"))
    if not state.is_absolute():
        log("state", "absolute state path required")
        return 2
    usage, control = state / "omarchy/agents/usage", state / "herdr-fleet-quota"
    try:
        directory(usage)
        directory(control)
        lock_path = control / "refresh.lock"
        regular(lock_path)
        with os.fdopen(os.open(lock_path, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                log("lock", "another refresh is running; skipping")
                return 0
            results = [refresh_agy(environment) if p == "agy" else refresh(p, usage, control, environment)
                       for p in dict.fromkeys(providers)]
            return 0 if all(results) else 1
    except (OSError, ValueError):
        log("state", "state directory or lock unavailable")
        return 2


if __name__ == "__main__":
    try:
        code = main()
    except KeyboardInterrupt:
        code = 130
    try:
        sys.stdout.flush()
    except (OSError, ValueError):
        # stdout is gone (a journal pipe that closed). Point it at devnull so
        # the interpreter's final flush cannot raise or change the exit status.
        try:
            os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        except OSError:
            pass
    sys.exit(code)
