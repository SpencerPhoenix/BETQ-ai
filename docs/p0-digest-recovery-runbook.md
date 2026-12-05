# P0 licensed daily digest recovery — operator runbook

Status: integration candidate. Keep the separate independent read-only watchdog and its 08:12–10:12 UTC scheduled-publication criterion unchanged. Never treat a recovery dispatch or skipped redundant primary as scheduled success.

## Install after CI and review
- Use an independently scheduled, persistent Linux host with Python 3.12 or newer. Do not use an ephemeral or sleeping web service. The current free Render BETQ.ai web service is not an always-on scheduler.
- Set P0_RECOVERY_GITHUB_TOKEN in the host's protected environment; use only a fine-grained token for SpencerPhoenix/BETQ-ai with Actions read/write, Contents read, Metadata read. Do not put tokens in code, logs, chat or Git. No odds, database or forecast credential belongs on the supervisor.
- Check out reviewed main. Run python3 -m unittest discover -s tests -p 'test_p0*.py' -v and node --test tests/p0-digest-recovery-guard.test.mjs.
- Create protected persistent state and initialize once after review: python3 scripts/p0_digest_recovery.py --state /var/lib/betq-p0-recovery/journal.json --initialize-state
- Dry run: python3 scripts/p0_digest_recovery.py --state /var/lib/betq-p0-recovery/journal.json
- Verify exact receipt, run/attempt, jobs and artifact byte access with host credentials. Before live activation use an approved isolated environment for a controlled missed-execution test; never fabricate production evidence or backdate a capture.
- Once authorized schedule the same command with --apply at minutes 15,30,45 of hour 10 UTC, and every 15 minutes of hours 11–22 UTC. Preserve journal and lock across restarts; reconcile journal loss before initializing again.
- The controller reserves and fsyncs a unique intent before dispatch, permits two recovery attempts per UTC date, requires 45-minute cooldown, skips when valid evidence exists or workflow is active, and stops at 23:00 UTC. Unknown integrity errors, missing evidence after success or incomplete authenticated visibility fail closed.
- Monitor supervisor health and terminal exit code 2 independently; verify scheduled host actually runs. No direct evidence writes by supervisor. Publication retains its read-only guard inside the concurrency group and append-only publisher authorization.
- Validate 14 consecutive days of verified publication, recording scheduled-on-time, late, recovery, no-op and unresolved separately. Recovery cannot remedy complete GitHub outage; structural fixture coverage is not independent official schedule verification. Do not retrieve unauthorized official sources or change official qualification gates.

## Rollback
Disable --apply scheduling first. Preserve journal and audit history. Revert only reviewed recovery integration if necessary; do not delete or overwrite evidence. Preserve the original licensed 08:12 UTC schedule and PR #75's NFL.com authorization gate.
