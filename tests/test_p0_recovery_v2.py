"""Additional fault-injection coverage. No network or real dispatch."""
import datetime as dt
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch
from test_p0_digest_recovery import m, DAY, NOW, FakeAPI, run, archive
from test_p0_recovery_adversarial import rewrite_archive

A='a'*32
B='b'*32

def recovery(created='10:14:00', request=A, **kw):
    r=run(conclusion='cancelled',event='workflow_dispatch',title=f'P0 recovery {DAY} #{request}')
    r.update(created_at=f'{DAY}T{created}Z',**kw)
    return r

class NewDecisions(unittest.TestCase):
    def test_matching_journal_and_history_count_once(self):
        a=FakeAPI(runs=[recovery()],transient=True)
        state={DAY:[{'id':A,'createdAt':DAY+'T10:13:00Z'}]}
        self.assertEqual(m.decide(a,NOW.replace(hour=11),state),('RETRY_INFRASTRUCTURE_FAILURE',True))
    def test_distinct_ambiguous_intents_count_separately(self):
        state={DAY:[{'id':B,'createdAt':DAY+'T10:13:00Z'}]}
        self.assertEqual(m.decide(FakeAPI(runs=[recovery()],transient=True),NOW.replace(hour=11),state),('RECOVERY_EXHAUSTED',False))
    def test_history_created_time_extends_cooldown(self):
        state={DAY:[{'id':A,'createdAt':DAY+'T10:12:00Z'}]}
        self.assertEqual(m.decide(FakeAPI(runs=[recovery('10:50:00')],transient=True),NOW.replace(hour=11),state),('DISPATCH_COOLDOWN',False))
    def test_duplicate_recovery_identity_rejected(self):
        with self.assertRaisesRegex(m.Unsafe,'DUPLICATE_RECOVERY_REQUEST_ID'):
            m.decide(FakeAPI(runs=[recovery(),recovery(id=8)]),NOW,{})
    def test_future_journal_timestamp_rejected(self):
        with self.assertRaisesRegex(m.Unsafe,'RECOVERY_TIME_IN_FUTURE'):
            m.decide(FakeAPI(),NOW,{DAY:[NOW.replace(hour=11).isoformat()]})
    def test_canonical_utc_time_required(self):
        for value in ('2026-12-04T10:15:00','2026-12-04T10:15:00-05:00','2026-02-30T10:15:00Z'):
            with self.subTest(value=value),self.assertRaises(m.Unsafe):m.utc_time(value)
    def test_season_rollover(self):
        self.assertEqual(m.expected_season('2027-02-28'),2026)
        self.assertEqual(m.expected_season('2027-03-01'),2027)

class RetryClassification(unittest.TestCase):
    class API(m.GitHub):
        def __init__(self,jobs,logs):self.jobs=jobs;self.logs=logs
        def pages(self,path,key):return self.jobs
        def download_resource(self,path):return self.logs[int(path.split('/')[3])].encode()
    def case(self,conclusion,log,run_conclusion='failure'):
        api=self.API([dict(name='snapshot',id=1,status='completed',conclusion=conclusion)],{1:log})
        return api.retryable_failure(run(conclusion=run_conclusion))
    def test_explicit_http_503(self):self.assertTrue(self.case('failure','P0_VINTAGE_SOURCE_HTTP_503'))
    def test_cancelled_with_integrity_error(self):self.assertFalse(self.case('cancelled','P0_VINTAGE_SOURCE_HTTP_503\nP0_VINTAGE_SOURCE_IDENTITY_INVALID','cancelled'))
    def test_cancelled_without_positive_evidence(self):self.assertFalse(self.case('cancelled','Operation cancelled','cancelled'))
    def test_cancelled_before_job_started(self):self.assertTrue(self.API([],{}).retryable_failure(run(conclusion='cancelled')))
    def test_unknown_error_marker(self):self.assertFalse(self.case('failure','P0_VINTAGE_SOURCE_HTTP_503\nP0_DIGEST_UNKNOWN_FAILURE'))
    def test_http_403_not_retried(self):self.assertFalse(self.case('failure','P0_DIGEST_GITHUB_WRITE_403'))
    def test_publish_transient_after_successful_snapshot(self):
        api=self.API([dict(name='snapshot',id=1,conclusion='success'),dict(name='publish',id=2,conclusion='failure')],{1:'P0_RECOVERY_MISSING_RECEIPT',2:'P0_DIGEST_GITHUB_WRITE_503'})
        self.assertTrue(api.retryable_failure(run()))

class DispatchCycle(unittest.TestCase):
    class API(FakeAPI):
        def __init__(self,path,*,crash=False):super().__init__();self.path=path;self.crash=crash;self.dispatches=[]
        def dispatch(self,day,request_id):
            self.dispatches.append((day,request_id))
            assert json.loads(self.path.read_text())[day][-1]['id']==request_id
            if self.crash:raise m.Unsafe('SIMULATED_AMBIGUOUS_RESPONSE')
    def test_dry_run_cannot_dispatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=pathlib.Path(tmp)/'state.json';api=self.API(p)
            self.assertEqual(m.recovery_cycle(api,NOW,{},p,clock=lambda:NOW),'PRIMARY_MISSING')
            self.assertFalse(p.exists());self.assertEqual(api.dispatches,[])
    def test_durable_intent_before_dispatch_and_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=pathlib.Path(tmp)/'state.json';api=self.API(p,crash=True)
            with self.assertRaisesRegex(m.Unsafe,'AMBIGUOUS_RESPONSE'):
                m.recovery_cycle(api,NOW,{},p,apply=True,clock=lambda:NOW)
            loaded=m.load_state(p,apply=True)
            self.assertEqual(m.recovery_cycle(api,NOW,loaded,p,apply=True,clock=lambda:NOW),'DISPATCH_COOLDOWN')
            self.assertEqual(len(api.dispatches),1)
    def test_receipt_arrives_between_checks(self):
        class Race(self.API):
            def receipt(self,day):
                return {} if self.calls.count('configuration')>1 else None
        with tempfile.TemporaryDirectory() as tmp:
            p=pathlib.Path(tmp)/'state.json';api=Race(p)
            self.assertEqual(m.recovery_cycle(api,NOW,{},p,apply=True,clock=lambda:NOW),'VERIFIED_PRIMARY')
            self.assertFalse(p.exists());self.assertEqual(api.dispatches,[])
    def test_day_rollover_cannot_dispatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=pathlib.Path(tmp)/'state.json';api=self.API(p)
            with self.assertRaisesRegex(m.Unsafe,'RECOVERY_WINDOW_CHANGED'):
                m.recovery_cycle(api,NOW,{},p,apply=True,clock=lambda:NOW+dt.timedelta(days=1))
            self.assertFalse(p.exists());self.assertEqual(api.dispatches,[])
    def test_missing_journal_requires_explicit_initialization(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=pathlib.Path(tmp)/'state.json'
            with self.assertRaisesRegex(m.Unsafe,'INITIALIZATION_REQUIRED'):m.load_state(p,apply=True)
            m.save_state(p,{});self.assertEqual(m.load_state(p,apply=True),{})
    def test_cutoff_crossed_after_second_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=pathlib.Path(tmp)/'state.json';api=self.API(p);start=NOW.replace(hour=22,minute=59)
            times=iter([start,start.replace(hour=23,minute=0)])
            with self.assertRaisesRegex(m.Unsafe,'RECOVERY_WINDOW_CHANGED'):
                m.recovery_cycle(api,start,{},p,apply=True,clock=lambda:next(times))
            self.assertEqual(api.dispatches,[])

class AdditionalIntegrity(unittest.TestCase):
    def test_false_is_not_zero_paid_requests(self):
        def change(s,l,r):l['paidRequests']=False
        with self.assertRaisesRegex(m.Unsafe,'UNEXPECTED_PAID_REQUESTS'):m.verify_archive(*rewrite_archive(change),DAY)
    def test_invalid_fixture_calendar_date(self):
        def change(s,l,r):s['games'][0]['sourceGameDate']='2026-02-30'
        with self.assertRaisesRegex(m.Unsafe,'FIXTURE_IDENTITY_INVALID'):m.verify_archive(*rewrite_archive(change),DAY)
