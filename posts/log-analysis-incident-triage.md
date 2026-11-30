---
title: "Log Analysis for Incident Triage: Find the First Failure"
date: "2026-04-20"
updated: "2026-11-30"
excerpt: "A lab-tested triage order for outages: per-minute error rates, why NGINX shows 502 instead of 504, the WARNING that held the cause, and journald's silent drops."
tags: ["logs", "debugging", "incident", "troubleshooting", "security-ops"]
featured: false
category: "linux"
lab: true
---

The alert fires at 14:24. The error rate is at 12%, Slack is filling up, and you have NGINX logs, application logs, database logs and the journal on four different hosts. Reading them top to bottom is how you lose the first 30 minutes.

Triage is a different job from log analysis after the fact. You aren't trying to understand everything. You're trying to answer three questions fast: **what is failing, since when, and which component failed first.** This post is the order to do it in. The key commands below were run against real logs from a lab incident (NGINX 1.24, PostgreSQL 16, four app instances, a bad deploy), and the [lab section](#lab-a-bad-deploy-that-broke-on-rollback) at the end walks through it. The 28 Oct samples in the main text are illustrations; the lab output is in the lab section. Several of the results were not what the textbook version predicts.

For the Linux system side (journald, kernel, OOM, disk errors), see the [Linux log analysis guide](/blog/linux-log-analysis-guide). For suspected attacks, see [security log analysis](/blog/log-analysis-security-windows-webserver).

---

## The triage order

```
1. Scope      when did it start? what changed? who is affected?
2. Edge       the load balancer / NGINX access log: what are users getting?
3. Proxy      the NGINX error log: why is the proxy failing?
4. App        application log: what does the backend say at that second?
5. Dependency DB, cache, queue, DNS, disk: is the app the victim?
6. Timeline   write it down; find the first abnormal event
```

Work from the user inward. Each layer tells you which layer to open next, so you don't read logs that don't matter.

---

## 1. Scope before you open a log (2 minutes)

- **Start time.** Take it from the monitoring graph, not from "about half two". You'll filter every log by it.
- **What changed.** Deploys, config pushes, certificate renewals, cron jobs, autoscaling events, a dependency's maintenance window. A change 1 to 5 minutes before the start time is your first hypothesis.
- **Blast radius.** All endpoints or one? All hosts or one? One customer? A single host points to that host (disk, memory, bad deploy). Everything at once points to a shared dependency.

Also check the clocks. If hosts disagree by a few seconds, your timeline lies.

```bash
timedatectl | grep -E "Time zone|synchronized"
chronyc tracking | grep "System time"     # offset from NTP, on chrony systems
```

---

## 2. The access log: what users are actually getting

An NGINX or Apache line in the default `combined` format:

```
198.51.100.7 - - [28/Oct/2026:14:23:11 +0000] "GET /v1/orders HTTP/1.1" 504 167 "-" "okhttp/4.12.0"
 $1 client IP     $4 + $5 time + tz           $6-$8 request        $9 status, $10 bytes, referer, user agent
```

If your `log_format` is custom (many add `$request_time` and `$upstream_response_time` at the end), check it in `nginx.conf` first, or the awk column numbers below will be wrong.

**Error rate per minute.** This shows the exact minute it started, and whether it's still going:

```bash
awk '{m=substr($4,2,17); t[m]++; if ($9 ~ /^5/) e[m]++}
     END {for (m in t) printf "%s  total=%-6d 5xx=%-5d %5.1f%%\n", m, t[m], e[m], 100*e[m]/t[m]}' \
  /var/log/nginx/access.log | sort | tail -30
```

```
28/Oct/2026:14:21  total=4821   5xx=3     0.1%
28/Oct/2026:14:22  total=4790   5xx=2     0.0%
28/Oct/2026:14:23  total=4655   5xx=412   8.9%
28/Oct/2026:14:24  total=4702   5xx=571  12.1%
```

It started at 14:23. Now everything you read is anchored to that minute.

Read the `total` column too, not just the percentage. Failed requests are often fast: a 502 from NGINX takes microseconds, so clients and retry loops send many more of them. In one lab run, the minute the backends went down showed `total=729137` against 24,500–29,400 in a normal minute, 96.8% of it 5xx. The spike in volume is a symptom, not a traffic surge, and a raw "number of 5xx" alert will overstate the incident.

`sort` works here because all the lines are from one day. Across a month boundary, `01/Nov` sorts before `31/Oct`; convert to ISO dates if your window crosses one.

**Which status, which endpoints:**

```bash
# Status breakdown in the incident window
awk '$4 >= "[28/Oct/2026:14:23" && $4 < "[28/Oct/2026:14:40"' /var/log/nginx/access.log \
  | awk '{print $9}' | sort | uniq -c | sort -rn

# Which endpoints are failing
awk '$9 ~ /^5/ {print $7}' /var/log/nginx/access.log | sed 's/?.*//' | sort | uniq -c | sort -rn | head
```

The status code is your first real clue:

| Status | Usually means |
|---|---|
| `502` | NGINX reached the backend but the connection was refused, reset or closed early. Backend down, crashing or restarting. **Also** every server in the upstream group marked failed (`no live upstreams`), which is often what slow backends turn into. |
| `504` | NGINX connected but the backend didn't answer within `proxy_read_timeout`. Backend alive but slow, often waiting on its own dependency. |
| `503` | Often deliberate: rate limiting (`limit_req`), maintenance, or no healthy upstream in a load balancer. |
| `500` | The backend answered, and its answer was an error. The cause is in the application log. |
| `499` | The client gave up before NGINX responded. Lots of these = slowness that users notice. |

(The string comparison on `$4` works because the timestamps share the same day and month. It's a quick filter, not a parser.)

Don't read "no 504s" as "nothing was slow". With more than one server in the `upstream` block, NGINX's defaults (`proxy_next_upstream error timeout`, `max_fails=1`, `fail_timeout=10s`) retry a timed-out GET on the next server and take the slow one out of rotation. In the lab, slow backends produced 234 `(110: Connection timed out)` errors in the error log and **zero 504s** in the access log. Users got 6,722 502s instead, matching the 6,722 `no live upstreams` lines. The status code told the wrong story; the error log told the right one.

---

## 3. The proxy error log: why NGINX is failing

```
2026/10/28 14:23:11 [error] 1187#1187: *48213 upstream timed out (110: Connection timed out) while reading response header from upstream, client: 198.51.100.7, server: api.example.com, request: "GET /v1/orders HTTP/1.1", upstream: "http://10.0.2.15:8080/v1/orders", host: "api.example.com"
```

| Field | Meaning |
|---|---|
| `2026/10/28 14:23:11` | Local server time (note: different format from the access log) |
| `[error]` | Severity |
| `1187#1187` | Worker PID and thread ID |
| `*48213` | Connection number. Grep for it to see every line about the same request. |
| `(110: Connection timed out)` | The errno. This is the most useful part. |
| `upstream: "http://10.0.2.15:8080/..."` | Exactly which backend failed |

Group the errors by message and by backend:

```bash
grep -E "^2026/10/28 14:2" /var/log/nginx/error.log \
  | grep -oE "\([0-9]+: [^)]*\)|no live upstreams|prematurely closed" | sort | uniq -c | sort -rn

grep -E "^2026/10/28 14:2" /var/log/nginx/error.log \
  | grep -oE 'upstream: "[^"]*"' | cut -d/ -f3 | sort | uniq -c | sort -rn
```

| Error log message | What it tells you |
|---|---|
| `(111: Connection refused) while connecting to upstream` | Nothing listening on that port. Backend crashed, is restarting, or listens on a different port/address. |
| `(110: Connection timed out) while connecting to upstream` | No answer at all to the TCP SYN: host down, firewall dropping, or backend's accept queue full. |
| `upstream timed out (110...) while reading response header` | Connected fine, response too slow. Look at what the backend was waiting for. |
| `(104: Connection reset by peer)` | Backend killed the connection mid-request (crash, OOM kill, worker recycled). |
| `upstream prematurely closed connection` | Backend closed without a full response. Same family as 104. |
| `no live upstreams while connecting to upstream` | Every server in the upstream block is marked failed. It's a consequence, not a cause. Look at the earlier errors. |

`no live upstreams` floods the count once it starts. In the lab it was 6,722 of 7,088 matched error messages, and on a heavier run, between 22:00 and 22:09 alone, 154,857 lines against 645 timeouts. Those lines also carry the upstream *group* name (`upstream: "http://orders_api/..."`), not a server address, so they swamp the per-backend count too. Filter them out to see what happened before every server was marked down:

```bash
grep -E "^2026/10/28 14:2" /var/log/nginx/error.log | grep -v "no live upstreams" \
  | grep -oE "\([0-9]+: [^)]*\)|prematurely closed" | sort | uniq -c | sort -rn
```

Group by minute as well, because the errno that comes *first* matters more than the one that's most common. In the heavy lab run, every `no live upstreams` burst was preceded by `(110: Connection timed out)` lines, in the same minute or the one before.

If one backend IP dominates, go to that host. If all of them fail equally, suspect a shared dependency. The [NGINX 502 guide](/blog/nginx-502-under-load) goes deeper on each of these.

---

## 4. The application log at the same second

Jump straight to the first minute of the incident on the backend you identified:

```bash
grep -n "2026-10-28 14:2[2-3]" /var/log/myapp/app.log | grep -E "ERROR|WARN|FATAL" | head -20
journalctl -u myapp --since "14:22" --until "14:25" --no-pager | head -50
```

Then group the messages, so 4,000 lines become 5 patterns. Include warnings:

```bash
grep -E "WARN|ERROR|FATAL" /var/log/myapp/app.log \
  | sed -E 's/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/<id>/g; s/([0-9]{1,3}\.){3}[0-9]{1,3}/<ip>/g; s/[0-9]+/<n>/g' \
  | sort | uniq -c | sort -rn | head
```

```
   3912 <n>-<n>-<n> <n>:<n>:<n> ERROR [pool-<n>] OrderRepo: could not acquire connection within <n>ms
     41 <n>-<n>-<n> <n>:<n>:<n> ERROR [http-<n>] RequestHandler: upstream payment timeout
      3 <n>-<n>-<n> <n>:<n>:<n> WARN  [main] Config: deprecated property ...
```

The top line is the story: the app can't get a database connection. The app is the victim; the database (or the pool) is the next place to look.

Why include `WARN`: in the lab, the cause was logged as a warning. The app retried failed database connections and logged each failure at WARNING (`remaining connection slots are reserved...`, 15,429 lines). It logged an ERROR (`could not acquire connection`, 72 lines) only when a request gave up after 5 seconds. `grep "ERROR"` showed the symptom and hid the cause. Many libraries do the same with retries, so count warnings during triage.

For a stack trace, show what follows the first occurrence:

```bash
grep -m1 -A 25 "could not acquire connection" /var/log/myapp/app.log
```

### Follow one request end to end

If NGINX sets a request ID and passes it on, one grep follows a request across every layer:

```nginx
log_format main_rid '$remote_addr [$time_local] "$request" $status $request_time rid=$request_id';
proxy_set_header X-Request-ID $request_id;
```

```bash
grep "rid=4f8a2c19e0b7" /var/log/nginx/access.log
grep "4f8a2c19e0b7" /var/log/myapp/app.log
```

That only works if the application logs the header. It's worth setting up before the next incident.

---

## 5. Dependencies: is the app the victim?

When the app log says "timeout" or "could not connect", the cause is one hop further. Typical lines:

```
# PostgreSQL
FATAL:  sorry, too many clients already
FATAL:  remaining connection slots are reserved for roles with the SUPERUSER attribute   (PostgreSQL 16+)
FATAL:  remaining connection slots are reserved for non-replication superuser connections   (15 and older)
LOG:  duration: 18342.117 ms  statement: SELECT ... FROM orders ...   (needs log_min_duration_statement)

# Kernel on the DB host
Out of memory: Killed process 2211 (postgres) ...

# Disk
No space left on device
```

Also check the boring layers on the affected host, because they cause a lot of incidents:

```bash
df -h; df -i                                          # full disk or out of inodes
journalctl -k --since "14:15" | grep -iE "oom|i/o error|blocked for more"
journalctl -t systemd-journald --since "14:15" | grep Suppressed   # journald dropped messages
```

That last one matters: journald rate-limits each service (`RateLimitBurst=10000` per `RateLimitIntervalSec=30s` by default, and the burst is scaled up with free disk space). A line like `Suppressed 2500 messages from myapp.service` means part of your evidence is missing for that window.

Two things the lab showed about it on systemd 255:

- The limit wasn't 10,000. A service that printed 30,000 lines at once and exited kept 27,501 of them in the journal, because of the disk-space scaling. Don't assume a fixed number.
- The `Suppressed` line is written when the service logs again *after* the 30-second window. A service that logged 30,000 lines and then went quiet (or crashed) lost 2,499 lines with **no** `Suppressed` message at all. A second service that printed the same 30,000 lines, slept 32 seconds and logged one more line got `Suppressed 2500 messages from chatty2.service` at that moment (27,500 of its burst lines kept). If a service went silent right at the interesting point, compare its line count with its expected rate before trusting the journal.

Grep with `-t systemd-journald` rather than the whole journal: a plain `journalctl | grep -i suppressed` also matches unrelated lines, such as a logged `sudo` command that happens to contain the word.

---

## 6. Build the timeline

Write each finding down with its source as soon as you find it, all in the same timezone:

```
14:21:40  deploy   orders-api v2.4.1 rolled out (CI log)
14:22:55  app      first "could not acquire connection within 5000ms" (app.log, host api-2)
14:23:02  postgres first "remaining connection slots are reserved..." (postgresql.log)
14:23:11  nginx    first upstream timed out to 10.0.2.15:8080 (error.log)
14:23:45  alert    5xx rate > 5% (monitoring)
14:31:22  action   rollback started
14:35:44  nginx    5xx back to baseline
```

Read it bottom-up: the alert was caused by NGINX timeouts, caused by the app waiting for DB connections, caused by the DB refusing new clients, and that started a minute after the deploy. The new version most likely opens more connections per instance (pool size × instances > `max_connections`).

Two cautions:

- **The first error in the window isn't automatically the cause.** Noisy services log errors all day. The cause is the first event that is *new*. Compare with the same window yesterday.
- **Symptoms can be logged before the cause.** A connection pool can log timeouts seconds before the DB logs the refusal, depending on timeouts and buffering. Use the timeline to form a hypothesis, then confirm it (here: count DB connections against `max_connections`).

---

## Lab: a bad deploy that broke on rollback

> **Lab environment:** Ubuntu 24.04.4 LTS test VM `lab01`, NGINX 1.24.0 (`proxy_read_timeout 4s`, four servers in one `upstream`, otherwise defaults), PostgreSQL 16.15 with `max_connections = 30`, systemd 255. The app is a small Python stand-in: each of four instances keeps a connection pool, retries failed DB connections for up to 5 seconds (logging each failure at WARNING), then logs an ERROR and returns 500. Load came from `ab -c 40` plus a `curl --max-time 3` client in a loop. Version v2.4.0 uses a pool of 6 per instance (24 connections), v2.4.1 a pool of 20 (80). Captured 30 Nov 2026; output copied from the terminal. Two earlier runs are quoted in the sections above where noted: one restarted all four instances at once (the 729,137-request minute), and one used heavier load that broke even v2.4.0 (the 154,857 `no live upstreams` lines up to 22:09), so its baseline was not clean enough for the timeline below.

The edge view first. A rolling deploy of v2.4.1 finished at 22:14:42 and nothing happened at the edge: zero 5xx for four minutes. Errors started at 22:18, the minute the **rollback** began:

![Terminal on lab01: deploy log shows v2.4.1 rollout started 22:14:22 and rollback started 22:18:02; the per-minute awk shows 0 5xx from 22:12 to 22:17, then 38.1% at 22:18, 26.6% at 22:19 and 8.9% at 22:20](/images/lab-triage-error-rate-per-minute.jpg)

Read naively, the rollback caused the outage. The NGINX logs say users saw 502s from `no live upstreams`, and no 504s at all:

![Terminal on lab01: error log grouping shows 6722 no live upstreams, 234 connection timed out, 89 prematurely closed, 41 connection refused and 2 connection reset; the access log status breakdown shows 88227 200, 6722 502 and 48 499, with no 504](/images/lab-triage-nginx-errno-status.jpg)

The app log has the real start. Grouping only `ERROR` lines shows 72 "could not acquire connection" errors. Grouping everything except `INFO` shows 15,429 PostgreSQL refusals at WARNING, starting at 22:14:34, twelve seconds after the deploy began, at about 4,270 a minute until the rollback:

![Terminal on lab01: app.log per-minute counts show WARNING lines from 22:14 to 22:18 and ERROR lines mainly at 22:18 and 22:19; grouping all non-INFO lines shows 15429 WARNING connect failed remaining connection slots are reserved for roles with the SUPERUSER attribute and 72 ERROR could not acquire connection; grep ERROR alone shows only the 72; the first warning, the first PostgreSQL FATAL and the first ERROR are all at 22:14:34](/images/lab-triage-app-log-warning-vs-error.jpg)

The timeline, built the way section 6 describes:

```
22:14:22  deploy   v2.4.1 rollout started (pool 6 -> 20 per instance)
22:14:22  nginx    first error: upstream prematurely closed (instance restarting; retried, no 5xx)
22:14:34  app      first ERROR could not acquire connection (request waiting since ~22:14:29)
22:14:34  postgres first FATAL "remaining connection slots are reserved..." (postgresql log)
22:14:34  app      first WARNING connect failed (app.log)
22:14-22:17        ~4,270 DB refusals a minute; 0 5xx at the edge (retries hid it)
22:18:02  deploy   rollback to v2.4.0 started
22:18:12  nginx    first 502 to users (access.log)
22:18-22:20        38.1%, 26.6%, 8.9% 5xx per minute
```

The NGINX error at 22:14:22 and the first app ERROR are what a rolling restart normally causes: a restarting instance drops its in-flight requests and the others queue for a moment. The first event that the restart doesn't explain is the PostgreSQL refusal at 22:14:34, and it belongs to the deploy, not the rollback. The four v2.4.1 instances wanted up to 80 connections from a database that allows 27 for normal roles. The app's retries and NGINX's next-upstream retries kept that invisible at the edge until the rollback restarted instances one by one. Each restarted instance came back with an empty pool while the v2.4.1 instances still running held the database's slots, and it couldn't get a connection. That last step is our reading of the logs: the app log doesn't record which instance logged each line, so the lab doesn't prove it per instance. Either way the fix is the same: size `pool × instances` below `max_connections` minus the reserved slots, and alert on the WARNING rate, not only on 5xx.

Finally, the journald rate limit from section 5:

![Terminal on lab01: systemd 255; a service that printed a 30000-line burst plus one later line has 27501 lines in the journal; the journald message Suppressed 2500 messages from chatty2.service appears at 22:21:25 only after the service logged again](/images/lab-journald-suppressed-messages.jpg)

---

## Traps that waste triage time

- **Rotated logs.** If the incident spans midnight or a rotation, part of it is in `access.log.1` or `.gz`. Use `zgrep`, which reads plain and compressed files: `zgrep " 502 " /var/log/nginx/access.log*`.
- **Timezones.** NGINX writes local time with an offset, many apps write UTC, journald shows local. Convert everything to one zone (`journalctl --utc` helps).
- **Sampling only one host.** Check that the pattern is the same on every backend before blaming code. One bad host is a different incident from all hosts.
- **Fixing before writing down.** A restart destroys state: open connections, in-memory queues, the process that was stuck. Capture `ss -s`, `top -bn1` and the relevant log tail first, then act.

---

## Quick checklist

1. Start time from monitoring, last change, blast radius, clocks in sync.
2. Access log: error rate per minute, status code mix, failing endpoints.
3. Error log: errno and upstream address, with `no live upstreams` filtered out. A 502 can still mean "slow".
4. App log at the same second, grouped into patterns. Include WARN, not just ERROR.
5. Dependencies and the host: DB, disk, OOM, journald suppression.
6. Timeline in one timezone. The cause is the first *new* abnormal event.

---

*Related: [Monitor Linux logs](/blog/monitor-real-time-logs-linux) to watch the fix take effect and filter journalctl to exact windows, and [NGINX 502 under load](/blog/nginx-502-under-load) when the errors only appear at peak traffic.*
