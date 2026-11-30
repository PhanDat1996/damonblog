---
title: "Linux High CPU Usage: How to Find the Real Cause"
date: "2026-04-21"
updated: "2026-11-30"
excerpt: "Lab-tested: why ps under-reports a process that just started spinning, how a box at 75% idle can still be stuck on one core, and why load 6 can mean zero CPU use."
tags: ["linux", "troubleshooting", "debugging", "monitoring", "infrastructure"]
featured: false
category: "linux"
lab: true
---

The alert says CPU is at 95%. Response times are climbing. You open `top`, see a Java process at the head of the list, and your hand is already moving toward `kill`.

Wait. "High CPU" covers at least four different problems: an application doing too much work, the kernel doing work on its behalf, a hypervisor taking your CPU away, and a storage problem that only *looks* like CPU because the load average went up. Each has a different fix, and killing the top process only fixes one of them.

This is the order to work through it. The core steps below were checked on a 4-vCPU Ubuntu 24.04 test VM, and where the lab disagreed with the usual advice, the post says so. The lab section at the end has the output of the main tests. (The Java, py-spy and steal-time parts were not part of the lab.) If you just need the numbers, [How to Check CPU Usage in Linux](/blog/top-command-linux-guide) is the short version.

---

## TL;DR

```bash
uptime; nproc                         # load vs CPU count (load includes D-state tasks!)
top                                   # read us / sy / wa / st, press 1 for per-core
vmstat 1 5                            # r (run queue) and b (blocked) columns
pidstat -u 5 1                        # current per-process CPU (ps shows a lifetime average)
top -H -p <PID>                       # which thread inside the process
perf top -p <PID>                     # which functions are burning the CPU
```

Don't `kill -9` before you know what the process is doing. If it's a legitimate job, you'll lose its work. If it's a bug, it will come back: in the lab, systemd had the service running again in under a second.

---

## Step 1: Is it actually CPU?

```bash
uptime
nproc
vmstat 1 5
```

A load of 6 on 4 CPUs looks like CPU saturation. It might not be. On Linux the load average counts tasks that are running, waiting for a CPU, **and** stuck in uninterruptible sleep (`D` state, usually waiting on disk or NFS).

(The first line of vmstat output is the average since boot. Skip it.)

- `r` above `nproc`, `id` near 0: real CPU saturation. Continue.
- `b` high, `wa` high: tasks are blocked on I/O. That's a storage problem; go to [Linux Performance Troubleshooting](/blog/linux-performance-troubleshooting-guide).
- Neither high but load is high: look for D-state tasks with `ps -eo stat,pid,wchan:32,args | awk '$1 ~ /^D/'`. See [Linux Process States](/blog/linux-process-states-guide).

The third case is not rare, and it's the one dashboards miss. In the lab, six writers stuck on a frozen filesystem pushed the 1-minute load to 4.99 on 4 CPUs while the CPU was **100% idle, `wa` was 0 and vmstat's `b` column was 0**. Only `ps` showed them, in state `D` waiting in `percpu_rwsem_wait`. Even `/proc/pressure/io` stayed at zero. When writers hit a slow disk instead, the picture flipped: `b` 6, `wa` 80–90%, I/O pressure 93%. Same load, two different causes, and only one of them shows up in the CPU line.

---

## Step 2: What kind of CPU usage?

Open `top` and read the CPU line:

```
%Cpu(s): 78.2 us,  8.1 sy,  0.0 ni, 10.4 id,  2.8 wa,  0.0 hi,  0.5 si,  0.0 st
```

| Dominant field | What's happening | Where to look next |
|---|---|---|
| `us` | Application code running in user space | The process and thread (Step 3) |
| `sy` | Kernel work: syscalls, locking, networking, page faults | Syscall pattern, context switches |
| `si` | Softirq: packet processing | Network traffic level, NIC queues/IRQ balance |
| `wa` | CPU idle while I/O is outstanding | Storage, not CPU |
| `st` | Hypervisor ran someone else on your vCPU | The VM host or instance type |

Two traps here:

- **`wa` is idle time.** On the slow-disk run, top showed `99.4 wa` and `0.5 id`. A dashboard that charts CPU as "100 minus idle" would show that box as fully busy, while nothing was running.
- **The total hides a single hot core.** With one thread pegged on 4 vCPUs, top's summary read `25.1 us, 74.9 id`. That doesn't look like an incident. Press `1` in top (or run `mpstat -P ALL 2 1`) and one core is at 100% while the others idle. A single-threaded bottleneck won't get better with more cores.

---

## Step 3: Which process, which thread?

In `top`, the list is sorted by `%CPU` by default (press `P` if it isn't). That number is per-core: a process using two full cores shows ~200%.

Don't rely on `ps aux --sort=-%cpu` here. `ps` reports CPU time divided by the **whole lifetime** of the process. In the lab, a service ran idle for 150 seconds and then one thread started spinning. 25 seconds later:

| Tool | %CPU for the same PID |
|---|---|
| `ps aux --sort=-%cpu` | 14.6 |
| `pidstat -u -p <PID> 5 1` | 100.20 |
| `top` | 100.5 |

On a service that has been up for a week, the `ps` number would barely move. For a current, scriptable view use `pidstat` from sysstat:

```bash
pidstat -u 5 1                            # per-process %usr, %system, %CPU over 5 seconds
```

Like top, pidstat's `%CPU` can exceed 100% for multithreaded processes.

Once you have a PID, look inside it:

```bash
top -H -p 8823                                          # one line per thread
ps -L -p 8823 -o tid,pcpu,stat,comm | sort -k2 -nr | head   # same, scriptable
```

Pipe through `sort` rather than using `--sort=-pcpu`. On Ubuntu 24.04 (procps-ng 4.0.4), `ps -L -p <PID> ... --sort=-pcpu` printed **a single line** for the main thread instead of one line per thread, so the hot thread never showed up. The same command without `--sort` lists every thread.

The two patterns that matter:

- **One thread at ~100%, the rest idle.** A tight loop, a saturated single-threaded event loop, or one thread doing all the work. In the lab, `top -H` and `ps -L` showed a thread named `reindex` at 99.9% and the eight `worker-N` threads at 0.0.
- **Many threads each moderately busy.** Genuine parallel load, or lock contention (look at `sy` and context switches).

Name your threads if you write the code (`prctl(PR_SET_NAME)`, `Thread.setName`, `threading.Thread(name=...)`). A thread called `reindex` tells you more than `java` or `TID 3740`.

Also check how long the process has been running and what exactly it is:

```bash
ps -p 8823 -o pid,ppid,user,etime,stat,args
```

---

## Step 4: What is it actually doing?

### perf: where the CPU time goes

`perf` samples the stack with low overhead and is the right first tool for user-space CPU:

```bash
perf top -p 8823                          # live view of hottest functions
perf record -F 99 -g -p 8823 -- sleep 30  # 30-second profile with call graphs
perf report
```

On Ubuntu, perf comes from `linux-tools-$(uname -r)`. In the lab, a 10-second `perf record` on the spinning service attributed 100% of samples to one function, `spin`, in the `reindex` thread. That's the level of answer you want before restarting anything.

For interpreted or JIT runtimes you'll mostly see interpreter frames. Profiling a busy Python 3.12 script, perf's top symbols were `PyObject_Free`, `_PyEval_EvalFrameDefault` and `PyObject_Malloc`, which says "Python is running" and nothing more. Two ways to get readable stacks:

```bash
python3 -X perf app.py                    # Python 3.12+: perf then shows py::function frames
jstack 8823 > /tmp/jstack.txt             # Java: then match thread IDs
printf '%x\n' 8841                        # top -H thread ID -> hex nid in jstack
py-spy top --pid 8823                     # Python, attaches to a running process (if installed)
```

Started with `-X perf`, the same script's profile showed `py::score_order:/root/lab/scorer.py`, the function doing the work. The catch is that it has to be enabled when the process starts (the flag, or `PYTHONPERFSUPPORT=1`), or from inside the process with `sys.activate_stack_trampoline("perf")`. You can't switch it on from outside a running process, so put it in the unit file before the incident.

### strace: syscall pattern (use with care)

```bash
timeout 15 strace -c -f -p 8823
```

`strace -c` prints a per-syscall summary when it stops; without `timeout` it runs until you press Ctrl+C. strace uses ptrace and can slow a busy process down a lot, so keep the window short on production. [strace Tutorial](/blog/strace-tutorial-linux) covers the overhead in detail.

How to read it:

- Dominated by `futex`: threads waiting on locks.
- Dominated by `read`/`write`/`sendto`/`recvfrom` with huge call counts: many tiny I/O operations.
- Dominated by `clone`/`execve`: something keeps spawning processes.
- Almost no syscalls while the process is at 100%: pure computation in user space. perf is the tool for that.

The last case is what the lab service looked like: 10 seconds of `strace -c -f` on a process at 100% CPU recorded 400 calls in total: 392 `clock_nanosleep` and 8 `restart_syscall`, all of them sleeps. The thread at 100% made no syscalls worth counting.

### Logs around the start time

```bash
journalctl -u myapp --since "15:30" --until "15:45" --no-pager | grep -iE "warn|error|gc|timeout"
```

A batch job starting at 15:31 that matches the CPU graph is not an incident. A retry storm against a failing dependency is.

---

## Typical scenarios

### Java process at 200% with two hot threads

`top -H -p` shows two threads near 100%. Convert their TIDs to hex and find them in `jstack`. If they're named like `GC Thread#0` or `G1 Conc#0`, the JVM is collecting garbage nonstop, usually because the heap is nearly full. Check with:

```bash
jstat -gcutil 8823 1000 5                 # O column near 100 with FGC climbing = heap pressure
```

That's a memory problem showing up as CPU. See [Linux Memory Leak Troubleshooting](/blog/linux-memory-leak-troubleshooting).

### CPU at 20%, no process above 2%

Many short-lived processes: CGI, shell loops in cron, a health check that forks every few milliseconds. Each process exits before top's next refresh, so top only shows the parents.

The lab ran three copies of a health-check loop that called `pgrep` and `sleep 0.01`. top's summary showed `6.0 us, 14.3 sy` (about 0.8 of a core), but the busiest processes in the list were the three loops and journald, each at 1.7–2.0%. perf counted what top couldn't see:

```bash
perf stat -e sched:sched_process_exec,sched:sched_process_fork -a -- sleep 5
```

That gave 3,169 `exec`s in 5 seconds, about 630 new processes a second. `execsnoop` (from bcc-tools or bpftrace) lists them by name if you need to know who's spawning them. `vmstat 1` gives a cheaper hint: `cs` and `in` jump (here to ~5,000 context switches a second) with no process to match.

There's no universal "too many context switches" threshold; a busy server can do tens of thousands per second without trouble. What matters is a big change from your baseline, especially a rise in **involuntary** switches (`nvcswch/s` in `pidstat -w`), which often means tasks are being preempted because there are more runnable tasks than CPUs.

### High `%sy`

The kernel is doing most of the work. Common causes: lock contention (`futex`), very high syscall rates from small reads/writes, heavy page-fault activity under memory pressure, or a lot of process creation.

The lab's version was `dd if=/dev/zero of=/dev/null bs=1`, one-byte reads and writes (76,484 of each in 5 seconds, even slowed down under strace). pidstat split the process as 29% user and 71% system. `perf top` (system-wide, no `-p`) shows the hot kernel functions live, which is usually faster than guessing. In the lab, `perf top --stdio` in a non-interactive session printed no samples, so a 5-second system-wide `perf record -a -g` was used instead; after idle time (`cpuidle_idle_call`, the three quiet cores), the top kernel symbols were the syscall entry path (`el0_svc` on this arm64 VM; you'll see `entry_SYSCALL_64` or `do_syscall_64` on x86) and `__fget_light`, file descriptor lookup on every call. The fix for that pattern is in the application: bigger buffers, fewer syscalls.

### High steal time on a VM

```
%Cpu(s): 15.2 us,  3.1 sy,  0.0 ni, 42.3 id,  0.4 wa,  0.0 hi,  0.2 si, 38.8 st
```

Nearly 40% of the time, your vCPU was ready to run but the hypervisor ran something else. Nothing inside the guest fixes that. Common causes are a noisy neighbor on an oversubscribed host, or a burstable instance type (for example AWS T-series) that has used up its CPU credits. Options: move or resize the instance, switch to a non-burstable type, or raise it with the provider. (The lab VM had no contention, so this one is not reproduced below.)

---

## Before you kill or restart

- **Find out what it is.** A backup, reindex or batch job at 100% may be working as designed.
- **Capture evidence first.** A `jstack`, a 30-second `perf record`, or at least `top -H -b -n 1 -p <PID>` output. After a restart, it's gone.
- **Prefer `kill` (SIGTERM) to `kill -9`.** SIGKILL gives the process no chance to flush data or release locks.
- **Expect the supervisor to bring it back.** In the lab, `kill -9` on a unit with `Restart=always` (`Restart=on-failure` behaves the same after SIGKILL) was followed by `Scheduled restart job, restart counter is at 1` and a new PID in under a second. The journal also recorded `Consumed 1min 19.882s CPU time`, a useful number for the incident note. If the bug is in the code, the restarted process hits it again.
- **Don't scale out before diagnosing.** An infinite loop or a retry storm runs on every new server too.

---

## Lab: six CPU problems on one Ubuntu 24.04 box

> **Lab environment:** Ubuntu 24.04.4 LTS test VM `lab01`, 4 vCPU (aarch64), kernel 6.8.0-117-generic, procps-ng 4.0.4, sysstat from the Ubuntu archive, perf from `linux-tools-6.8.0-117-generic`, sysstat 12.6.1, Python 3.12.3. Captured 30 Nov 2026. The test service `orders-api` is a small C program with eight idle worker threads and one `reindex` thread that starts a tight loop 150 seconds after launch. The hung and slow disks are a device-mapper volume, suspended for the first test and switched to the `delay` target (400 ms per I/O) for the second. Output is copied from the terminal; long commands were cut with `head`/`tail` as shown in each prompt.

### ps vs pidstat, and a box that looks 75% idle

![Terminal on lab01: ps aux shows orders-api at 14.6% CPU after 2 minutes 55 seconds with 25 seconds of CPU time, pidstat shows the same PID at 100.20%, and mpstat shows all CPUs at 25% user while CPU 2 is at 100% and the other three are idle](/images/lab-cpu-ps-vs-pidstat.jpg)

### The hot thread, and the ps --sort trap

![Terminal on lab01: top -H shows thread reindex at 99.9% and worker threads at 0.0, ps -L with --sort=-pcpu prints only the main thread line, and ps -L piped to sort -k2 -nr puts reindex at 99.9% on top](/images/lab-cpu-hot-thread-ps-sort.jpg)

### Load 5 with the CPU 100% idle: a frozen filesystem

![Terminal on lab01: load average 4.99 on 4 CPUs, vmstat shows r 0 b 0 and 100% idle, top shows 0.0 wa, ps lists six dd processes in D state waiting in percpu_rwsem_wait, and /proc/pressure/io is all zero](/images/lab-load-dstate-frozen-fs.jpg)

### Load 6 on a slow disk: this time it's iowait

![Terminal on lab01: load average 5.82, vmstat shows b 6 with 80 to 90% wa, top shows 99.4 wa and 0.5 id, ps shows dd in D state in blk_io_schedule, and /proc/pressure/io some avg10 is 93.07](/images/lab-load-iowait-slow-disk.jpg)

### 20% CPU that top can't attribute

![Terminal on lab01: top shows 6.0 us and 14.3 sy but the busiest processes are three healthcheck loops at 1.7 to 2.0%, vmstat shows about 5,000 context switches per second, and perf stat counts 3,169 exec and 3,168 fork events in 5 seconds](/images/lab-cpu-short-lived-processes.jpg)

---

## Quick checklist

1. `uptime` + `vmstat 1 5`: is it CPU (`r` high) or I/O (`b`/`wa` high)? Neither? Look for `D` state with `ps`.
2. `top`, press `1`: which field dominates, and is it one core or all?
3. Find the process (`top`, `pidstat`, not `ps`) and the thread (`top -H -p`).
4. See what it's doing: `perf top`, runtime stack dump, short `strace -c`.
5. Check logs for what started at that moment.
6. Capture evidence, then fix or restart.

---

*Related: [Linux Performance Troubleshooting](/blog/linux-performance-troubleshooting-guide) for the whole-system triage. [strace Tutorial](/blog/strace-tutorial-linux) for reading syscall output in depth. [Linux Process States](/blog/linux-process-states-guide) for what `D`, `R` and `S` mean.*
