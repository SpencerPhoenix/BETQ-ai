#!/usr/bin/env python3
"""Independent, bounded recovery for the licensed P0 digest. Dry-run by default.
No NFL.com, odds, forecasting, receipt writes, or secret logging.
Run on an independent Linux host; use a repository-scoped token with Actions
read and Contents read. Live dispatch is disabled; use Cloudflare only. The original independent auditor is unchanged.
"""
import argparse
import base64
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import uuid

REPO = 'SpencerPhoenix/BETQ-ai'
API = f'https://api.github.com/repos/{REPO}'
WORKFLOW_ID = 437800152
BRANCH = 'evidence/p0-schedule-digests'
WORKFLOW = 'p0-licensed-schedule-digest.yml'
SOURCE = 'https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv'
MAX_ATTEMPTS = 2
COOLDOWN = dt.timedelta(minutes=45)
UTC = dt.timezone.utc
TERMINAL_FAILURES = {'failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'stale'}

class Unsafe(Exception):
    pass

def utc_time(value):
    try:
        if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)', value):
            raise ValueError('not a UTC timestamp')
        return dt.datetime.fromisoformat(value).astimezone(UTC)
    except (ValueError, TypeError, OverflowError) as exc:
        raise Unsafe('INVALID_UTC_TIMESTAMP') from exc


def expected_season(day):
    date = dt.date.fromisoformat(day)
    return date.year - (date.month < 3)


def recovery_key(run, day):
    if run.get('event') != 'workflow_dispatch':
        return None
    title = run.get('display_title', '')
    prefix = 'P0 recovery ' + day
    if title == prefix:
        return 'legacy:' + str(run['id'])
    match = re.fullmatch(re.escape(prefix) + r' #([a-f0-9]{32})', title)
    return match[1] if match else None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

class GitHub:
    def __init__(self, token):
        if not token:
            raise Unsafe('MISSING_SCOPED_TOKEN')
        self.token = token
        self.opener = urllib.request.build_opener(NoRedirect())

    def request(self, path, method='GET', payload=None, allowed=(200,)):
        if method != 'GET':
            raise Unsafe('PYTHON_DISPATCH_DISABLED')
        request = urllib.request.Request(API + path,
            data=None if payload is None else json.dumps(payload).encode(), method=method,
            headers={'Authorization': 'Bearer ' + self.token, 'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'BETQ-P0-recovery',
            'Content-Type': 'application/json'})
        try:
            response = self.opener.open(request, timeout=25)
        except urllib.error.HTTPError as e:
            response = e
        except (OSError, TimeoutError) as e:
            raise Unsafe('GITHUB_TRANSPORT_UNCERTAIN') from e
        with response:
            status = response.code
            if status not in allowed:
                raise Unsafe(f'GITHUB_HTTP_{status}')
            body = response.read(8_000_001)
            if len(body) > 8_000_000:
                raise Unsafe('GITHUB_RESPONSE_TOO_LARGE')
            return status, body, response.headers

    def get(self, path, allow_missing=False):
        status, body, _ = self.request(path, allowed=(200, 404) if allow_missing else (200,))
        return None if status == 404 else json.loads(body)

    def pages(self, path, key):
        items = []
        for page in range(1, 11):
            data = self.get(path + ('&' if '?' in path else '?') + f'per_page=100&page={page}')
            batch = data[key]
            items.extend(batch)
            if len(items) >= data['total_count']:
                if len({item['id'] for item in items}) != len(items) or len(items) != data['total_count']:
                    raise Unsafe('INCONSISTENT_HISTORY')
                return items
            if len(batch) != 100:
                break
        raise Unsafe('INCOMPLETE_HISTORY')

    def receipt(self, day):
        # Establish authenticated evidence-branch visibility before interpreting a 404.
        self.get('/git/ref/heads/' + urllib.parse.quote(BRANCH, safe='/'))
        path = day.replace('-', '/') + '-nflverse.json'
        raw = self.get('/contents/' + path + '?ref=' + urllib.parse.quote(BRANCH, safe=''), True)
        if raw is None:
            return None
        if raw.get('encoding') != 'base64':
            raise Unsafe('BAD_RECEIPT_ENCODING')
        return json.loads(base64.b64decode(raw['content']))

    def verify_configuration(self):
        repo = self.get('')
        workflow = self.get(f'/actions/workflows/{WORKFLOW_ID}')
        if repo.get('default_branch') != 'main' or workflow.get('state') != 'active' or workflow.get('path') != '.github/workflows/' + WORKFLOW:
            raise Unsafe('WORKFLOW_CONFIGURATION_CHANGED')
        raw = self.get('/contents/.github/workflows/' + WORKFLOW + '?ref=main')
        content = base64.b64decode(raw['content']).decode()
        if "cron: '12 8 * * *'" not in content or 'recovery_request_id:' not in content or 'id: recovery_guard' not in content:
            raise Unsafe('RECOVERY_WORKFLOW_NOT_INSTALLED')

    def runs(self, day):
        # Include prior-day queued runs: concurrency group is global to this workflow.
        prior = (dt.date.fromisoformat(day) - dt.timedelta(days=1)).isoformat()
        return self.pages(f'/actions/runs?branch=main&created={prior}..{day}', 'workflow_runs')

    def dispatch(self, day, request_id):
        # The Cloudflare coordinator is the only authorized live dispatcher.
        # Retain offline decision/fixture interfaces without permitting a real POST.
        raise Unsafe('PYTHON_DISPATCH_DISABLED')

    def download_resource(self, path):
        status, body, headers = self.request(path, allowed=(200, 302, 303, 307))
        if status == 200:
            return body
        # Never forward the GitHub token to object storage or arbitrary redirect targets.
        url = headers.get('Location', '')
        parsed = urllib.parse.urlparse(url)
        host = parsed.hostname or ''
        if parsed.scheme != 'https' or parsed.username or parsed.password or not (
                host.endswith('.blob.core.windows.net') or host.endswith('.actions.githubusercontent.com') or host == 'objects.githubusercontent.com'):
            raise Unsafe('UNRECOGNIZED_ARTIFACT_STORAGE')
        with self.opener.open(urllib.request.Request(url), timeout=30) as response:
            data = response.read(8_000_001)
        if len(data) > 8_000_000:
            raise Unsafe('ARTIFACT_TOO_LARGE')
        return data

    def download(self, artifact_id):
        return self.download_resource(f'/actions/artifacts/{artifact_id}/zip')

    def retryable_failure(self, run):
        # Inspect exact attempt jobs even when GitHub labels the run cancelled/stale.
        rid, attempt = run['id'], run['run_attempt']
        jobs = self.pages(f'/actions/runs/{rid}/attempts/{attempt}/jobs', 'jobs')
        terminal = run.get('conclusion')
        if any(j.get('name') not in ('snapshot', 'publish') or j.get('status') not in (None, 'completed') for j in jobs):
            return False
        if not jobs:
            return terminal in {'cancelled', 'startup_failure', 'stale'}
        allowed = re.compile(r'\b(?:P0_VINTAGE_SOURCE_HTTP_|P0_DIGEST_GITHUB_(?:READ|WRITE)_)(?:429|500|502|503|504)\b')
        # Unknown explicit P0 error markers are never assumed transient.
        codes = re.compile(r'\bP0_(?:VINTAGE|DIGEST|RECOVERY)_[A-Z0-9_]+\b')
        benign = {'P0_RECOVERY_EXISTING_RECEIPT_NO_OP', 'P0_RECOVERY_MISSING_RECEIPT'}
        retry_evidence = False
        for job in jobs:
            conclusion = job.get('conclusion')
            if conclusion == 'skipped':
                continue
            if conclusion not in {'success', 'failure', 'cancelled', 'timed_out', 'startup_failure', 'stale'}:
                return False
            if conclusion in {'startup_failure', 'stale'} and not job.get('started_at'):
                retry_evidence = True
                continue
            # A cancelled job may have hit an integrity error before cancellation.
            log = self.download_resource(f"/actions/jobs/{job['id']}/logs").decode('utf-8', 'replace')
            # Only inspect emitted log messages, not expanded scripts/env names.
            # The known scripts use single-line error codes on stderr.
            markers = [x for x in codes.findall(log) if x not in benign]
            if any(not allowed.fullmatch(x) for x in markers):
                return False
            if conclusion == 'failure':
                if not markers or not all(allowed.fullmatch(x) for x in markers):
                    return False
                retry_evidence = True
            elif conclusion in {'cancelled', 'timed_out', 'startup_failure', 'stale'}:
                # Only a positively identified transient code permits retry after a started job.
                if not markers:
                    return False
                retry_evidence = True
        return retry_evidence

    def verify_receipt(self, receipt, day):
        if receipt.get('kind') != 'P0_LICENSED_SCHEDULE_DIGEST_V1' or receipt.get('utcDay') != day or receipt.get('sourceUrl') != SOURCE or receipt.get('evidenceBranch') != BRANCH or receipt.get('paidOddsRequests') != 0 or receipt.get('forecastLedgerModified') is not False:
            raise Unsafe('BAD_PUBLISHED_RECEIPT')
        rid, attempt = receipt.get('githubRunId'), receipt.get('runAttempt')
        if type(rid) is not int or type(attempt) is not int or min(rid, attempt) < 1:
            raise Unsafe('BAD_RUN_IDENTITY')
        observed = utc_time(receipt.get('observedAt'))
        if observed.date().isoformat() != day or receipt.get('season') != expected_season(day):
            raise Unsafe('OBSERVATION_IDENTITY_MISMATCH')
        run = self.get(f'/actions/runs/{rid}/attempts/{attempt}')
        if run.get('id') != rid or run.get('workflow_id') != WORKFLOW_ID or run.get('head_branch') != 'main' or run.get('event') not in ('schedule', 'workflow_dispatch') or run.get('run_attempt') != attempt or run.get('created_at', '')[:10] != day:
            raise Unsafe('RECEIPT_RUN_MISMATCH')
        created = utc_time(run.get('created_at'))
        if run.get('status') != 'completed':
            return 'PUBLICATION_IN_PROGRESS'
        if run.get('conclusion') != 'success':
            raise Unsafe('RECEIPT_FROM_UNSUCCESSFUL_RUN')
        started = utc_time(run.get('run_started_at'))
        if started < created or observed < started or (run.get('updated_at') is not None and observed > utc_time(run['updated_at'])):
            raise Unsafe('OBSERVATION_OUTSIDE_RUN')
        jobs = self.pages(f'/actions/runs/{rid}/attempts/{attempt}/jobs', 'jobs')
        if any(len([j for j in jobs if j.get('name') == name and j.get('conclusion') == 'success']) != 1 for name in ('snapshot', 'publish')):
            raise Unsafe('RECEIPT_JOB_MISMATCH')
        artifacts = self.pages(f'/actions/runs/{rid}/artifacts', 'artifacts')
        matches = [a for a in artifacts if a['name'] == f'betq-p0-licensed-schedule-{rid}-{attempt}' and not a.get('expired')]
        if len(matches) != 1:
            raise Unsafe('RECEIPT_ARTIFACT_MISSING_OR_AMBIGUOUS')
        artifact = matches[0]
        data = self.download(artifact['id'])
        verify_archive(data, artifact.get('digest'), receipt, day)
        if run['event'] == 'schedule':
            slot = utc_time(day+'T08:12:00Z')
            deadline = utc_time(day+'T10:12:00Z')
            if created < slot or started < slot:
                return 'VERIFIED_OFF_SLOT_SCHEDULE'
            return 'VERIFIED_PRIMARY' if started <= deadline else 'VERIFIED_LATE_PRIMARY'
        return 'VERIFIED_RECOVERY' if recovery_key(run, day) else 'VERIFIED_MANUAL'


TEAMS = set('ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LA LAC LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WAS'.split())

def validate_inventory(games, season):
    # Structural coverage only. Independent official fixture comparison remains with the auditor.
    if type(season) is not int or not 2021 <= season <= 2100 or not isinstance(games, list) or len(games) != 272:
        raise Unsafe('FIXTURE_STRUCTURE_INCOMPLETE')
    ids, appearances, weeks = set(), set(), set()
    counts = dict.fromkeys(TEAMS, 0)
    for g in games:
        week, away, home, gid = (g.get(k) for k in ('week','away','home','gameId'))
        if type(week) is not int or not 1 <= week <= 18 or away not in TEAMS or home not in TEAMS or away == home or gid != f'{season}_{week:02d}_{away}_{home}' or gid in ids or g.get('sourceGameType') != 'REG' or not re.fullmatch(r'(?:[01][0-9]|2[0-3]):[0-5][0-9]', g.get('sourceGameTime') or ''):
            raise Unsafe('FIXTURE_IDENTITY_INVALID')
        try:
            date = dt.date.fromisoformat(g['sourceGameDate'])
            if date.isoformat() != g['sourceGameDate']:
                raise ValueError('noncanonical date')
        except (KeyError, TypeError, ValueError) as exc:
            raise Unsafe('FIXTURE_IDENTITY_INVALID') from exc
        ids.add(gid); weeks.add(week)
        for team in (away, home):
            if (week, team) in appearances: raise Unsafe('DUPLICATE_TEAM_WEEK')
            appearances.add((week, team)); counts[team] += 1
    if len(weeks) != 18 or any(c != 17 for c in counts.values()):
        raise Unsafe('FIXTURE_STRUCTURE_INCOMPLETE')

def verify_archive(data, archive_digest, receipt, day):
    def sha(b): return hashlib.sha256(b).hexdigest()
    if archive_digest and archive_digest != 'sha256:' + sha(data):
        raise Unsafe('ZIP_HASH_MISMATCH')
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        required = {'schedule.json', 'SHA256SUMS.txt', 'receipt.json'}
        if len(z.infolist()) != 3 or set(z.namelist()) != required or any(x.file_size > 4_000_000 for x in z.infolist()):
            raise Unsafe('BAD_ARTIFACT_MEMBERS')
        snapshot = z.read('schedule.json')
        manifest = z.read('SHA256SUMS.txt')
        local = json.loads(z.read('receipt.json'))
    digest = sha(snapshot)
    obj = json.loads(snapshot)
    if manifest != (digest + '  schedule.json\n').encode() or receipt.get('snapshotSha256') != digest or local.get('snapshotSha256') != digest:
        raise Unsafe('SNAPSHOT_HASH_MISMATCH')
    if obj.get('kind') != 'BETQ_NFLVERSE_SCHEDULE_VINTAGE_V1' or obj.get('capturedAt') != receipt.get('observedAt') or local.get('sourceObservedAt') != obj.get('capturedAt') or obj.get('capturedAt', '')[:10] != day or local.get('utcDay') != day or local.get('qualifiedAsOfficial') is not False or obj.get('source', {}).get('url') != SOURCE or local.get('source') != 'nflverse' or obj.get('source', {}).get('bodySha256') != receipt.get('upstreamBodySha256') or local.get('upstreamBodySha256') != receipt.get('upstreamBodySha256') or len(obj.get('games', [])) != receipt.get('fixtureCount') or receipt.get('fixtureCount') != local.get('fixtureCount'):
        raise Unsafe('OBSERVATION_IDENTITY_MISMATCH')
    if type(obj.get('paidRequests')) is not int or obj['paidRequests'] != 0 or type(local.get('paidRequests')) is not int or local['paidRequests'] != 0:
        raise Unsafe('UNEXPECTED_PAID_REQUESTS')
    if obj.get('season') != receipt.get('season') or not re.fullmatch(r'[a-f0-9]{64}', receipt.get('upstreamBodySha256') or ''):
        raise Unsafe('OBSERVATION_IDENTITY_MISMATCH')
    observed = utc_time(obj.get('capturedAt'))
    if observed.date().isoformat() != day or obj.get('season') != expected_season(day):
        raise Unsafe('OBSERVATION_IDENTITY_MISMATCH')
    validate_inventory(obj.get('games'), obj.get('season'))


def decide(api, now, state):
    day = now.date().isoformat()
    if now.time() < dt.time(10, 12):
        return 'BEFORE_GRACE', False
    if now.time() >= dt.time(23, 0):
        return 'RECOVERY_CUTOFF', False
    api.verify_configuration()
    existing = api.receipt(day)
    if existing is not None:
        return api.verify_receipt(existing, day), False
    runs = [r for r in api.runs(day) if r.get('workflow_id') == WORKFLOW_ID and r.get('head_branch') == 'main']
    if any(r.get('status') != 'completed' for r in runs):
        return 'ACTIVE_RUN_WAIT', False
    today = [r for r in runs if r.get('created_at', '')[:10] == day]
    if any(r.get('conclusion') == 'success' for r in today):
        # A successful run with no receipt may indicate deleted/tampered evidence.
        raise Unsafe('SUCCESS_WITH_MISSING_RECEIPT')
    if any(r.get('conclusion') not in TERMINAL_FAILURES for r in today):
        raise Unsafe('UNKNOWN_TERMINAL_RUN_STATE')
    # Recover intent count and cooldown from GitHub history, including after journal loss.
    # New dispatches carry a unique ID; unmatched local intents count conservatively.
    recovery_runs = [(recovery_key(r, day), utc_time(r.get('created_at'))) for r in today if recovery_key(r, day)]
    intent_keys, times = set(), []
    for i, intent in enumerate(state.get(day, [])):
        if isinstance(intent, str):
            key, timestamp = 'local-legacy:' + str(i), intent
        else:
            key, timestamp = intent['id'], intent['createdAt']
            if not re.fullmatch(r'[a-f0-9]{32}', key):
                raise Unsafe('INVALID_RECOVERY_JOURNAL')
        if key in intent_keys:
            raise Unsafe('INVALID_RECOVERY_JOURNAL')
        intent_keys.add(key); times.append(utc_time(timestamp))
    seen = set()
    for key, timestamp in recovery_runs:
        if key in seen:
            raise Unsafe('DUPLICATE_RECOVERY_REQUEST_ID')
        seen.add(key); times.append(timestamp)
    if any(t > now for t in times):
        raise Unsafe('RECOVERY_TIME_IN_FUTURE')
    if len(intent_keys | seen) >= MAX_ATTEMPTS:
        return 'RECOVERY_EXHAUSTED', False
    if times and now - max(times) < COOLDOWN:
        return 'DISPATCH_COOLDOWN', False
    # No terminal label by itself proves that the failure was transient.
    for r in today:
        if not api.retryable_failure(r):
            raise Unsafe('FAILED_RUN_REQUIRES_INTEGRITY_CLASSIFICATION')
    return 'PRIMARY_MISSING' if not today else 'RETRY_INFRASTRUCTURE_FAILURE', True


def save_state(path, state):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as f:
        json.dump(state, f)
        f.flush()
        os.fsync(f.fileno())
        name = f.name
    os.replace(name, path)
    # Persist the rename as well as the file contents before dispatch.
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def recovery_cycle(api, now, state, path, *, apply=False, clock=lambda: dt.datetime.now(UTC)):
    reason, dispatch = decide(api, now, state)
    if not dispatch or not apply:
        return reason
    # Recheck immediately, and reserve a durable intent BEFORE the external write.
    again = clock()
    if again.date() != now.date():
        raise Unsafe('RECOVERY_WINDOW_CHANGED')
    reason, dispatch = decide(api, again, state)
    if not dispatch:
        return reason
    stamp = clock()
    if stamp.date() != now.date() or stamp.time() >= dt.time(23, 0) or stamp < again:
        raise Unsafe('RECOVERY_WINDOW_CHANGED')
    day = stamp.date().isoformat()
    request_id = uuid.uuid4().hex
    state.setdefault(day, []).append({'id': request_id, 'createdAt': stamp.isoformat()})
    save_state(path, state)
    api.dispatch(day, request_id)
    return 'RECOVERY_DISPATCH_ACCEPTED_NOT_YET_VERIFIED'


def load_state(path, *, apply=False):
    if not path.exists():
        if apply:
            raise Unsafe('RECOVERY_JOURNAL_MISSING_INITIALIZATION_REQUIRED')
        return {}
    state = json.loads(path.read_text())
    if not isinstance(state, dict) or any(not isinstance(v, list) for v in state.values()):
        raise Unsafe('INVALID_RECOVERY_JOURNAL')
    return state


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Retired: live dispatch is Cloudflare-only')
    parser.add_argument('--initialize-state', action='store_true', help='Explicitly create a new journal after operator review')
    parser.add_argument('--state', required=True, type=pathlib.Path, help='Persistent local journal, not repository')
    args = parser.parse_args()
    if args.apply:
        raise Unsafe('PYTHON_DISPATCH_DISABLED')
    args.state.parent.mkdir(parents=True, exist_ok=True)
    with open(str(args.state) + '.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.initialize_state:
            if args.apply or args.state.exists():
                raise Unsafe('JOURNAL_INITIALIZATION_REFUSED')
            save_state(args.state, {})
            print(json.dumps({'status': 'RECOVERY_JOURNAL_INITIALIZED', 'paidRequests': 0}))
            return 0
        state = load_state(args.state, apply=args.apply)
        now = dt.datetime.now(UTC)
        day = now.date().isoformat()
        api = GitHub(os.environ.get('P0_RECOVERY_GITHUB_TOKEN'))
        reason = recovery_cycle(api, now, state, args.state, apply=args.apply)
        print(json.dumps({'utcDay': day, 'status': reason, 'dryRun': not args.apply, 'workflowId': WORKFLOW_ID, 'paidRequests': 0}))
        return 2 if reason in {'RECOVERY_EXHAUSTED', 'RECOVERY_CUTOFF'} else 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Unsafe as e:
        print(json.dumps({'status': 'FAIL_CLOSED', 'error': str(e), 'paidRequests': 0}), file=sys.stderr)
        sys.exit(2)
    except Exception as e:
        # Do not print URLs (which may contain signed query parameters) or credentials.
        print(json.dumps({'status': 'FAIL_CLOSED', 'errorType': type(e).__name__, 'paidRequests': 0}), file=sys.stderr)
        sys.exit(2)
