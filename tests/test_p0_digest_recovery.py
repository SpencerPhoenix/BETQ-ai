import datetime as dt
import hashlib
import importlib.util
import io
import json
import pathlib
import unittest
import zipfile

spec=importlib.util.spec_from_file_location('recovery',pathlib.Path(__file__).parents[1]/'scripts/p0_digest_recovery.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
DAY='2026-12-04'
NOW=dt.datetime.fromisoformat(DAY+'T10:15:00+00:00')
class FakeAPI:
    def __init__(self,receipt=None,runs=(),status='VERIFIED_PRIMARY',transient=False):
        self.existing=receipt;self.history=list(runs);self.status=status;self.transient=transient;self.calls=[]
    def verify_configuration(self): self.calls.append('configuration')
    def receipt(self,day): self.calls.append(('receipt',day));return self.existing
    def verify_receipt(self,receipt,day): self.calls.append('verify');return self.status
    def runs(self,day): self.calls.append('runs');return self.history
    def retryable_failure(self,run):return self.transient

def run(status='completed',conclusion='failure',event='schedule',title='',day=DAY):
    return dict(id=7,run_attempt=1,workflow_id=m.WORKFLOW_ID,head_branch='main',status=status,conclusion=conclusion,event=event,display_title=title,created_at=day+'T08:12:00Z')

class Decisions(unittest.TestCase):
    def test_before_grace_no_network(self):
        a=FakeAPI();self.assertEqual(m.decide(a,NOW.replace(hour=10,minute=11),{}),('BEFORE_GRACE',False));self.assertFalse(a.calls)
    def test_missing_primary(self):self.assertEqual(m.decide(FakeAPI(),NOW,{}),('PRIMARY_MISSING',True))
    def test_valid_primary_no_dispatch(self):self.assertEqual(m.decide(FakeAPI(receipt={}),NOW,{}),('VERIFIED_PRIMARY',False))
    def test_manual_not_primary(self):self.assertEqual(m.decide(FakeAPI(receipt={},status='VERIFIED_MANUAL'),NOW,{}),('VERIFIED_MANUAL',False))
    def test_active_job(self):self.assertEqual(m.decide(FakeAPI(runs=[run('in_progress',None)]),NOW,{}),('ACTIVE_RUN_WAIT',False))
    def test_previous_day_active(self):self.assertEqual(m.decide(FakeAPI(runs=[run('queued',None,day='2026-12-03')]),NOW,{}),('ACTIVE_RUN_WAIT',False))
    def test_success_without_receipt(self):
        with self.assertRaisesRegex(m.Unsafe,'SUCCESS_WITH_MISSING_RECEIPT'):m.decide(FakeAPI(runs=[run(conclusion='success')]),NOW,{})
    def test_failed_source_not_retried(self):
        with self.assertRaisesRegex(m.Unsafe,'FAILED_RUN_REQUIRES_INTEGRITY_CLASSIFICATION'):m.decide(FakeAPI(runs=[run()]),NOW,{})
    def test_transient_retry(self):self.assertEqual(m.decide(FakeAPI(runs=[run()],transient=True),NOW,{}),('RETRY_INFRASTRUCTURE_FAILURE',True))
    def test_uncertain_dispatch_cooldown(self):self.assertEqual(m.decide(FakeAPI(),NOW,{DAY:[NOW.isoformat()]}),('DISPATCH_COOLDOWN',False))
    def test_cap(self):self.assertEqual(m.decide(FakeAPI(),NOW,{DAY:[NOW.isoformat(),NOW.isoformat()]}),('RECOVERY_EXHAUSTED',False))
    def test_history_cap_after_state_loss(self):
        r=run(conclusion='cancelled',event='workflow_dispatch',title='P0 recovery '+DAY)
        self.assertEqual(m.decide(FakeAPI(runs=[r,dict(r,id=8)]),NOW,{}),('RECOVERY_EXHAUSTED',False))
    def test_cutoff(self):self.assertEqual(m.decide(FakeAPI(),NOW.replace(hour=23),{}),('RECOVERY_CUTOFF',False))
    def test_read_failure_no_dispatch(self):
        class Broken(FakeAPI):
            def receipt(self,day):raise m.Unsafe('GITHUB_HTTP_403')
        with self.assertRaisesRegex(m.Unsafe,'403'):m.decide(Broken(),NOW,{})

def synthetic_games():
    # Synthetic round-robin, not actual NFL fixture truth.
    teams=sorted(m.TEAMS);games=[]
    for w in range(1,18):
        for i in range(16):
            away,home=teams[i],teams[31-i];week=18 if w==17 and i<8 else w
            games.append(dict(gameId=f'2026_{week:02d}_{away}_{home}',week=week,away=away,home=home,sourceGameType='REG',sourceGameDate='2026-09-01',sourceGameTime='13:00'))
        teams=[teams[0],teams[-1],*teams[1:-1]]
    return games

def archive(tamper=False,day=DAY):
    observed=day+'T10:15:02.000Z'; upstream='a'*64
    s=json.dumps(dict(kind='BETQ_NFLVERSE_SCHEDULE_VINTAGE_V1',capturedAt=observed,source=dict(url=m.SOURCE,bodySha256=upstream),games=synthetic_games(),season=2026,paidRequests=0)).encode()
    sha=hashlib.sha256(s).hexdigest()
    receipt=dict(snapshotSha256=sha,observedAt=observed,upstreamBodySha256=upstream,fixtureCount=272,season=2026)
    local=dict(snapshotSha256=sha,sourceObservedAt=observed,utcDay=day,qualifiedAsOfficial=False,source='nflverse',upstreamBodySha256=upstream,fixtureCount=272,paidRequests=0)
    b=io.BytesIO()
    with zipfile.ZipFile(b,'w') as z:
        z.writestr('schedule.json',s+b' ' if tamper else s);z.writestr('SHA256SUMS.txt',sha+'  schedule.json\n');z.writestr('receipt.json',json.dumps(local))
    data=b.getvalue();return data,'sha256:'+hashlib.sha256(data).hexdigest(),receipt

class Integrity(unittest.TestCase):
    def test_duplicate_id(self):
        games=synthetic_games();games[-1]=games[0]
        with self.assertRaisesRegex(m.Unsafe,'FIXTURE_IDENTITY_INVALID'):m.validate_inventory(games,2026)
    def test_exact_bytes(self):m.verify_archive(*archive(),DAY)
    def test_tamper(self):
        with self.assertRaisesRegex(m.Unsafe,'SNAPSHOT_HASH_MISMATCH'):m.verify_archive(*archive(True),DAY)
    def test_wrong_day(self):
        with self.assertRaisesRegex(m.Unsafe,'OBSERVATION_IDENTITY_MISMATCH'):m.verify_archive(*archive(day='2026-12-03'),DAY)
    def test_zip_hash(self):
        d,_,r=archive()
        with self.assertRaisesRegex(m.Unsafe,'ZIP_HASH_MISMATCH'):m.verify_archive(d,'sha256:'+'0'*64,r,DAY)

if __name__=='__main__':unittest.main()
