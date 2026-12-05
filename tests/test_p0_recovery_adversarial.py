"""Offline adversarial probes, expected behavior, against the unmodified prototype."""
import datetime as dt
import hashlib, io, json, zipfile, unittest
from test_p0_digest_recovery import m, DAY, NOW, FakeAPI, run, archive

def rewrite_archive(change):
    data, _, r = archive()
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        obj = json.loads(z.read('schedule.json')); local=json.loads(z.read('receipt.json'))
    change(obj,local,r)
    s=json.dumps(obj).encode(); digest=hashlib.sha256(s).hexdigest()
    r['snapshotSha256']=local['snapshotSha256']=digest
    b=io.BytesIO()
    with zipfile.ZipFile(b,'w') as z:
        z.writestr('schedule.json',s);z.writestr('SHA256SUMS.txt',digest+'  schedule.json\n');z.writestr('receipt.json',json.dumps(local))
    data=b.getvalue()
    return data,'sha256:'+hashlib.sha256(data).hexdigest(),r

class Adversarial(unittest.TestCase):
    def test_recovery_cooldown_survives_journal_loss(self):
        r=run(conclusion='cancelled',event='workflow_dispatch',title='P0 recovery '+DAY)
        r['created_at']=DAY+'T10:14:00Z'
        self.assertEqual(m.decide(FakeAPI(runs=[r]),NOW,{}),('DISPATCH_COOLDOWN',False))
    def test_invalid_observation_timestamp_rejected(self):
        def change(s,l,r):s['capturedAt']=l['sourceObservedAt']=r['observedAt']=DAY+'T99:99:99.000Z'
        with self.assertRaises(m.Unsafe):m.verify_archive(*rewrite_archive(change),DAY)
    def test_wrong_season_rejected_for_current_date(self):
        def change(s,l,r):
            s['season']=r['season']=2025
            for g in s['games']:g['gameId']=g['gameId'].replace('2026_','2025_',1)
        with self.assertRaises(m.Unsafe):m.verify_archive(*rewrite_archive(change),DAY)
    def test_recovery_does_not_accept_official_source_claim(self):
        def change(s,l,r):l['qualifiedAsOfficial']=True
        with self.assertRaises(m.Unsafe):m.verify_archive(*rewrite_archive(change),DAY)
    def test_unexpected_paid_requests_rejected(self):
        def change(s,l,r):s['paidRequests']=1
        with self.assertRaises(m.Unsafe):m.verify_archive(*rewrite_archive(change),DAY)
    def test_additional_zip_member_rejected(self):
        data,_,r=archive();b=io.BytesIO(data)
        with zipfile.ZipFile(b,'a') as z:z.writestr('unexpected.txt','extra')
        with self.assertRaises(m.Unsafe):m.verify_archive(b.getvalue(),None,r,DAY)
    def test_cancelled_run_with_integrity_failure_not_retried(self):
        class Invalid(FakeAPI):
            def retryable_failure(self,run):return False
        with self.assertRaises(m.Unsafe):m.decide(Invalid(runs=[run(conclusion='cancelled')]),NOW,{})
    def test_late_primary_does_not_repeat_source_after_recovery(self):
        from pathlib import Path
        workflow=(Path(__file__).parents[1]/'.github/workflows/p0-licensed-schedule-digest.yml').read_text()
        guard=workflow.split('id: recovery_guard',1)[1].split('env:',1)[0]
        self.assertNotIn("github.event_name == 'workflow_dispatch'",guard,'Primary scheduled run bypasses existing-receipt guard')
    def test_pre_slot_run_not_primary_success(self):
        data,digest,receipt=archive()
        receipt.update(kind='P0_LICENSED_SCHEDULE_DIGEST_V1',utcDay=DAY,sourceUrl=m.SOURCE,evidenceBranch=m.BRANCH,paidOddsRequests=0,forecastLedgerModified=False,githubRunId=7,runAttempt=1)
        class FakeGit(m.GitHub):
            def __init__(self):pass
            def get(self,path,allow_missing=False):return dict(run(conclusion='success'),run_started_at=DAY+'T07:00:00Z',created_at=DAY+'T07:00:00Z')
            def pages(self,path,key):return [{'name':n,'conclusion':'success'} for n in ('snapshot','publish')] if key=='jobs' else [{'id':1,'name':'betq-p0-licensed-schedule-7-1','digest':digest,'expired':False}]
            def download(self,id):return data
        self.assertNotEqual(FakeGit().verify_receipt(receipt,DAY),'VERIFIED_PRIMARY')
    def test_archive_manifest_mismatch(self):
        data,_,r=archive();b=io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(data)) as z,zipfile.ZipFile(b,'w') as out:
            for n in z.namelist():out.writestr(n,b'bad\n' if n=='SHA256SUMS.txt' else z.read(n))
        with self.assertRaises(m.Unsafe):m.verify_archive(b.getvalue(),None,r,DAY)
