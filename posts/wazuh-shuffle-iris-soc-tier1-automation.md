---
title: "Automating SOC Tier 1 With Wazuh, Shuffle and DFIR-IRIS"
seoTitle: "SOC Tier 1 Automation: Wazuh + Shuffle + DFIR-IRIS Lab Build"
date: "2026-12-12"
updated: "2026-12-12"
excerpt: "I built a bot that does tier-1 SOC work: it triages every Wazuh alert, groups it into one incident, emails SOC 2, and contains a compromised host after a human approves. Real run: 36 alerts in, 3 IRIS items out."
tags: ["security", "security-ops", "blueteam", "monitoring", "incident"]
featured: false
category: "security"
lab: true
---

A tier-1 SOC analyst spends most of the shift doing the same four things: read an alert, decide whether it matters, group it with the other alerts about the same thing, and hand the real ones to tier 2 with enough context that tier 2 doesn't have to start over. None of that needs creativity. It needs consistency, speed, and a memory of what happened in the last hour.

So I tried to replace that job with open-source tools. **Wazuh** produces the alerts, **Shuffle** (a SOAR) runs the logic, and **DFIR-IRIS** is where the incidents land for the humans. The goal was narrow and testable: *detect abnormal activity, escalate it to SOC 2 with evidence, and never let an alert silently fall through.* This post is the full build, the scoring model, the parts that broke, and the numbers from a real attack run.

> **Lab environment:** one Colima VM, **Ubuntu 24.04.4 LTS**, kernel `6.8.0-117-generic` (aarch64), 8 vCPU / 16 GB RAM, Docker 29.5. Inside it: **Wazuh 4.14.11** single-node (manager, indexer, dashboard), **Shuffle** (backend, frontend, Orborus, OpenSearch), **DFIR-IRIS v2.4.29**, and **Mailpit** as the SOC 2 inbox. Two endpoints, `web01` (internet-facing web server, high criticality) and `dev01` (developer box, medium), are Ubuntu 24.04 containers running sshd and the Wazuh agent 4.14.11. The attacker is a third container at `10.66.10.66`. Every number and screenshot below comes from a run on 2026-12-12.

---

## What "tier 1" means here

I wrote the requirements down before touching any tool, because "automate the SOC" is too vague to test:

1. **Every Wazuh alert at level 5 or above gets a decision.** Not most of them — every one, including the ones the webhook dropped.
2. **The decision is explainable.** A score, and a line for each point of that score.
3. **One incident per attack, not one per alert.** A brute force produces dozens of alerts; SOC 2 should get one ticket.
4. **SOC 2 hears about urgent things by email**, and hears again only when the incident gets *worse*.
5. **The bot never takes destructive action on its own.** Containment runs only after a human adds an approval tag, and every step is verified afterwards.
6. **Once a day, a report of what changed** on each host — new users, new packages, new SSH keys, modified system files — with a reason why each change is or isn't expected.

If you're new to this kind of work, my [log analysis and incident triage walkthrough](/blog/log-analysis-incident-triage) covers what a human does by hand. This post is about making a machine do it.

## Architecture

![Architecture of the SOC tier-1 lab: Wazuh agents on web01 and dev01 send events to the Wazuh manager; alerts at level 5 or above go by webhook to a Shuffle workflow that triages, groups and creates DFIR-IRIS alerts, emails SOC 2 through Mailpit, and calls the Wazuh API for active response containment](/images/soc-l1-architecture.jpg)

The flow, left to right:

- **Wazuh agents** on the endpoints ship auth logs, syslog and File Integrity Monitoring (FIM) events to the manager. The manager runs the rules and writes alerts to the indexer.
- **The Wazuh `shuffle` integration** pushes every alert at level ≥ 5 to a Shuffle webhook in real time.
- **The triage workflow in Shuffle** is a handful of Python steps (Shuffle's `execute_python` action): triage, grouping, notification. It reads the Wazuh indexer for context and writes to IRIS through its API.
- **DFIR-IRIS** holds the alerts. SOC 2 works there: reads the evidence, sets the status, and adds tags like `contain:approved`.
- **A containment workflow** polls IRIS for that tag and calls the Wazuh API to run an active-response command on the affected host. The host reports back through a custom Wazuh rule, so the result travels through the same pipeline as everything else.
- **Two scheduled workflows** run beside them: a reconciler every few minutes that catches alerts the webhook missed, and a daily change report.

Nothing in this design is exotic. The work was all in the details.

## Step 1: triage — a score you can read

Each alert gets a score. I deliberately kept it as additive weights rather than anything clever, because the first question SOC 2 asks is "why did the bot think this was bad?", and a sum of named reasons answers that directly.

| Signal | Points |
|---|---|
| Wazuh rule level | level × 5 |
| Asset is high criticality (from an asset list) | +15 |
| Source IP on the threat-intel list (local feed, optional AbuseIPDB ≥ 50%) | +30 |
| File hash on disk matches a known-bad hash | +40 (+10 if it was already removed) |
| Wazuh correlation rule for compromise (`40112` brute force then success, `40501` attack then new account) | +40 |
| Own correlation: ≥ 5 failed logins then a success from the same IP within 60 min | +40 |
| Privileged account involved | +10 |
| Alert has MITRE ATT&CK tactics | +10 |
| ≥ 10 related alerts on the host in the last hour | +10 |

The verdict comes from the score, with one important rule: **critical requires proof of compromise**, not just a high number.

| Verdict | Condition | What happens |
|---|---|---|
| Critical | score ≥ 90 **and** a compromise signal | escalate, email SOC 2 |
| High | score ≥ 70 | escalate, email SOC 2 |
| Medium | score ≥ 50 | escalate, IRIS only |
| Low | below 50 | kept in IRIS as *Pending* for the daily review |
| Informational | allowlisted source (the internal vulnerability scanner) and no TI hit | auto-closed with a reason |

That "proof of compromise" gate matters more than the weights. Without it, a noisy brute force from a known-bad IP against an important server easily scores 90+ with zero evidence that anyone got in, and SOC 2 learns to ignore "critical". With it, critical means *something succeeded*.

Every alert, whatever its verdict, also gets a document in a `soc-l1-processed` index in the Wazuh indexer: alert ID, verdict, score, which IRIS alert it went to. That index is what makes reconciliation possible later.

## Step 2: grouping — one incident per attack

An SSH brute force produces two Wazuh alerts per attempt (a PAM failure and an sshd failure), plus the frequency rules on top. In the run below, a five-minute attack produced 36 alerts at level 5 or above. Creating 40 IRIS alerts would be worse than useless.

The grouping rule I ended up with: **for escalations, there is at most one open incident per host in the time window.** When a new escalating alert arrives for a host that already has an open IRIS alert, the bot doesn't create another. It updates the existing one:

- if the new verdict is more severe, the incident is **upgraded** (high → critical) and the new evidence goes on top, with the old evidence kept below under "Earlier evidence";
- if it brings a new rule or a new IOC, the tags and the evidence are added;
- otherwise it's just appended to the timeline.

There's a race here that I only found by running the attack. Two alerts from the same brute force arrive within milliseconds, both see "no open incident for web01", and both create one. A second step (`merge_race`) runs right after creation, looks for duplicates created in the same window, keeps the oldest and merges the rest into it with status *Merged*. In the run below, that's IRIS alert #106.

## Step 3: notification — tell SOC 2 once, then only when it gets worse

The worst thing a bot can do to an on-call engineer is send 40 emails about one event. The rules:

- a **new high or critical** incident sends one email;
- an existing incident sends another email only when it **gets worse**: a severity upgrade, or new proof of compromise (a successful login, a new account, malware on disk);
- medium and below never email. They wait in IRIS.

Here's the first email of the run. The bot saw failed logins on `web01` from an IP on the threat-intel list, scored it 80, and escalated it as **high**, before any login had succeeded:

![First escalation email in the SOC 2 inbox: HIGH incident on web01, score 80, with the score breakdown +25 for Wazuh rule 5503, +15 for the high-criticality asset, +30 for the threat-intel hit on 10.66.10.66 and +10 for the MITRE tactic, plus entities and a link to the IRIS alert](/images/soc-l1-mailpit-escalation-email.jpg)

Then the attacker guessed the password. Wazuh fired rule `40112` (*multiple authentication failures followed by a success*), and the same IRIS alert was upgraded to critical. This is the actual summary the bot wrote into IRIS alert #107:

```text
## Summary
Multiple authentication failures followed by a success. on web01 from 10.66.10.66 (user deploy).
Score 165 -> ESCALATE to SOC 2 (critical).

## Why this verdict (score breakdown)
- +60 Wazuh rule 40112 level 12: Multiple authentication failures followed by a success.
- +15 Asset web01 is high criticality (Internet-facing web server)
- +30 Threat intel hit on source IP 10.66.10.66
- +40 Wazuh correlated brute force followed by a successful login
- +10 MITRE tactic: Defense Evasion, Persistence, Privilege Escalation, Initial Access, Credential Access
- +10 23 related alerts in the last hour
```

Below that the report lists the entities (host, source IP, user, TI match), the MITRE techniques (T1078, T1110), a timeline of the 23 related alerts in the last hour, and the raw log line that triggered it:

```text
web01 sshd[900]: Accepted password for deploy from 10.66.10.66 port 51498 ssh2
```

SOC 2 doesn't need to open Wazuh to understand what happened. That was the bar.

## Step 4: containment — only after a human says yes

I went back and forth on whether the bot should contain automatically. I settled on **no**: containment locks accounts and drops traffic on a production host, and a false positive there causes an outage. The bot prepares everything; a human flips the switch.

The switch is a tag. When SOC 2 adds `contain:approved` to an IRIS alert, the containment workflow:

1. collects the entities from every alert grouped into that incident — users that logged in from the attacker IP, **accounts created during the incident** (backdoors), source IPs, malicious files;
2. checks them against guard rails — never lock `root` or the break-glass admin accounts, never block the gateway or the internal scanner;
3. calls the Wazuh API to run a custom active-response command, `soc-contain`, on the affected agent;
4. waits for the result. The script on the host reports back through a log line that a custom Wazuh rule (`100650`) turns into an alert. That's how the workflow knows the step actually happened, not just that the API call returned 200.

On the host, `soc-contain` does:

- **lock the account**: `usermod -L` *and* `chage -E 0`. Locking only the password isn't enough, because SSH key logins ignore it. An expired account is refused by PAM for every login method;
- **kill every process** of that user;
- **move `authorized_keys` into quarantine**, because the attacker's first move after logging in is usually to plant a key;
- **block the source IP** with `iptables -I INPUT 1 -s <ip> -j DROP` (and the same in FORWARD);
- **move known-bad files** into `/var/ossec/quarantine/<alert id>/`.

Then it **verifies each step** and reports the observed state, not the intended one:

![CONTAIN DONE email for IRIS alert 107: accounts deploy and svc-backup locked with expiry 1970-01-01 and zero processes left, authorized_keys quarantined, IP 10.66.10.66 blocked, EICAR test file quarantined, each step marked verified](/images/soc-l1-mailpit-containment-email.jpg)

I didn't trust the email either, so I tested from outside. After containment, the attacker container's SSH attempt to `web01` timed out (IP dropped), and the same stolen key used from `dev01` got `Permission denied` (account expired, key gone).

**Release** is the same mechanism with the tag `contain:release`. It unlocks only the *pre-existing* compromised accounts and removes the IP block. It deliberately does **not** restore `authorized_keys`, which may contain the attacker's key, and keeps the backdoor account locked. From the release log of this run:

```text
- RELEASE 2026-12-12 03:35 UTC (161 incident events) -> contain:released:
    kept locked: svc-backup was created during the incident (delete it after the investigation)
    verified: unlock_user deploy on web01 (status=['P'] keys_left_in_quarantine=True)
    verified: unblock_ip 10.66.10.66 on web01
```

If you want the manual version of the IP block and how to make it persistent, see [blocking an IP with iptables](/blog/iptables-block-ip-example).

## Step 5: reconciliation — no alert left behind

Webhooks drop things. Shuffle restarts, the integration times out, the network blips. If a level-12 alert is never delivered, the bot never saw it, and nobody knows.

So a scheduled workflow compares two sets every 5 minutes:

- every alert at level ≥ 5 in `wazuh-alerts-*` since the last checkpoint;
- every alert ID in `soc-l1-processed`.

Anything in the first and not the second gets replayed into the triage webhook. This turned "the bot probably saw everything" into something I can check with one query. To test it, I stopped the Shuffle backend during an attack and started it again: 19 alerts had been lost, and the next reconciler run replayed all 19.

A detail that cost me an hour: Wazuh's own `shuffle` integration silently skips a short list of rule IDs (it's hard-coded in `/var/ossec/integrations/shuffle.py`), including `5710` (*attempt to log in using a non-existent user*). Those alerts are never sent, so to the reconciler they look "missing" forever. The reconciler mirrors that skip list. In this run, 6 of the 36 alerts were `5710`, which is why 30 reached triage.

## Step 6: the daily change report

Alerts are about events. A lot of what an attacker leaves behind isn't an event you'd alert on: a new package, a new group, an extra line in `sudoers`, an SSH key added by a user who "always" logs in with a password. Tier 1 is supposed to notice those too.

The daily report pulls from two Wazuh sources:

- **FIM alerts** for the watched paths: `/etc`, `/usr/bin`, `/usr/sbin`, `/bin`, `/sbin`, `/boot`, home directories and `.ssh`;
- **system inventory** (Wazuh Syscollector: users, groups, packages, listening ports), which it snapshots every day and diffs against the previous snapshot.

Each change gets a verdict: **expected** (it matches an approved change ticket, or it was done by the containment step itself), **review**, or **abnormal** (for example a new `authorized_keys` entry, a change to `sudoers` or `shadow`, or a new binary under `/usr/bin` with no ticket). And because the bot already knows the incident timeline, any change that falls inside an incident window is flagged abnormal and linked to that incident.

![Daily change report header: 12 abnormal changes in the last 24 hours, with per-host cards for web01 and dev01 showing counts of abnormal, review and expected changes](/images/soc-l1-change-report-summary.jpg)

The rows for the attack in this run: the attacker's SSH key at 10:29, files written by the new `svc-backup` account at 10:30, a new group, and the EICAR test file, each with a reason:

![Change report rows during the incident: new authorized_keys entry for deploy, files created by svc-backup, a new group and the EICAR file, all marked abnormal with the reason that they happened inside the incident window on web01](/images/soc-l1-change-report-attack-rows.jpg)

The report labels are in Vietnamese; the reasons come from templates, so translating them is trivial. In the 24 hours covering this run it found 17 changes: 12 abnormal, 1 to review, 4 expected.

One bug worth sharing. The inventory snapshot never saved, silently. Package names like `python3.12` contain dots, and OpenSearch's dynamic mapping turns dotted keys into nested objects, so `python3` became an object and the next document with a different shape failed with a mapping conflict. The fix was to store the snapshot as an opaque JSON string in a non-indexed keyword field. I also started checking the status code of the write — the real bug was that I hadn't.

## The real run, by the numbers

The scenario script runs five stages against the two endpoints: an allowlisted scanner probing `web01`, an SSH brute force from `10.66.10.66` that succeeds as `deploy`, persistence (a new user `svc-backup` and an SSH key), the EICAR test file dropped on `web01`, and a suspicious file on `dev01`.

| Stage | Count |
|---|---|
| Wazuh alerts at level ≥ 5 on web01/dev01 (03:27–03:32 UTC) | **36** (level 5: 29, 8: 1, 10: 2, 12: 3, 15: 1) |
| Triaged by the bot | **30** (6 non-existent-user alerts, rule 5710, are never sent by the Wazuh integration) |
| IRIS alerts created | **4**, of which one merged by the race fix → **3** live items |
| Emails to SOC 2 | **5**: 1 HIGH, 3 "got worse" CRITICAL updates, 1 CONTAIN DONE |

The IRIS side after the run:

| IRIS alert | Severity / status | What it is |
|---|---|---|
| #105 | Informational, Closed | the allowlisted scanner, auto-closed with a reason |
| #106 | Merged | duplicate from the creation race, folded into #107 |
| #107 | Critical, In progress | brute force → login → persistence → malware on web01 |
| #108 | Low, Pending | the file on dev01, waiting for the daily review |

36 alerts became one incident that needed a human, one that needed a glance, and one that needed nothing. That's the job.

Three "got worse" emails for one incident is about the upper limit of what I'd accept. Each one was a genuinely new stage — successful login, new account, malware — so I left it. If your on-call team disagrees, the knob is the "new proof of compromise" check in the notification step.

## Deploying it next to an existing Wazuh

The lab has its own Wazuh, but the point was to drop the triage layer into an environment that already runs one. So the project ships as a kit: an `install.sh` that brings up Shuffle, IRIS and (optionally) Mailpit on a separate server, plus the workflows, rules and a deploy script.

Things I'd insist on if you do the same:

- **Least-privilege bot users.** The indexer user reads `wazuh-alerts-*` and `wazuh-states-inventory-*` and writes only to `soc-l1-*`. The Wazuh API user can run active-response commands and read agents, nothing else. A script in the kit creates both; don't give the bot `admin`.
- **The bot never edits your manager.** In external mode the deploy script *generates* the integration block, the custom rule and the active-response script into a folder, and a Wazuh admin applies them. Changing `ossec.conf` on someone else's manager from a SOAR is a bad habit.
- **A read-only pre-flight check.** Before deploying, a script verifies that the indexer has alerts in the last 24 hours, that FIM and inventory data exist, that the bot can write its index, that the API authenticates, and that the asset list matches real agent names. Most of my failed deploys would have been caught by that last check.

I tested the kit on a second, clean VM pointed at the lab's Wazuh across machines, and ran the full scenario end to end: triage, grouping, all emails, contain and release, change report.

## Limitations and risks

This is a lab build. Before anyone points it at production:

- **The Shuffle webhook has no authentication.** Anyone who can reach it can submit a fake alert. Put it on a private network or behind a reverse proxy with a shared secret, and note that the triage step now ignores payloads that don't look like Wazuh alerts — which I added after sending an empty body and watching it travel all the way to IRIS.
- **IRIS ships with a self-signed certificate** and prints the initial admin password to its log on first start. Replace the cert and rotate that password.
- **The threat intel and asset lists are hard-coded** in the triage step. Fine for a lab, painful at scale; they belong in a lookup the SOC can edit.
- **The scoring weights are mine.** They're tuned for this scenario. Expect to tune them against your own false positives for a few weeks before trusting the critical tier.
- **Containment on containers is easier than on real hosts.** `iptables` rules in a container don't fight with a host firewall, `nftables` or a cloud security group. Test `soc-contain` on a representative machine.
- **The bot doesn't investigate.** It doesn't look at process trees, memory or network flows. It decides *whether* SOC 2 should look, and hands them the timeline. For the analysis frameworks tier 2 uses after that, see the [Cyber Kill Chain](/blog/cyber-kill-chain) and the [Diamond Model](/blog/diamond-model-intrusion-analysis).

## FAQ

### Why Shuffle and not just Wazuh's built-in integrations?

Wazuh can send alerts to Slack or email and run active responses on rules, but it has no memory across alerts: it can't ask "is there already an open incident for this host?" or "did the last containment step actually work?". That state is what a SOAR adds. Shuffle is open source and runs Python steps, which kept the logic readable.

### Why DFIR-IRIS instead of TheHive?

IRIS is open source, actively maintained, has a clean alert API with tags and merge support, and is built for exactly this handover between detection and investigation. TheHive would work too; the triage code only touches a few endpoints.

### Can the bot contain automatically for the most obvious cases?

Technically, yes — the containment workflow only checks a tag, and the bot could set it itself for, say, a known-bad hash on disk. I chose not to. A human approval costs a few minutes; an automated lockout of the wrong account in production costs much more trust than that.

### How do you know the bot didn't miss anything?

The reconciler. Every alert at level ≥ 5 either has a processed document or gets replayed. The comparison is a query you can run yourself at any time, which is a much better answer than "the webhook usually works".

### Does this replace a tier-1 analyst?

It replaces the repetitive part of the shift: reading, scoring, grouping, writing the summary, and the daily diff. It doesn't replace judgement about new attack patterns, tuning, or talking to the people who own the hosts. In practice it moves tier 1 up to reviewing the bot's decisions, especially the *Low* and *Review* piles.

---

If you want to practice the manual side first, start with [Linux log analysis](/blog/linux-log-analysis-guide). For another experiment with automated triage — this time an LLM over a compliance report — see [triaging an OpenSCAP CIS report with an LLM](/blog/llm-triage-openscap-cis-report).
