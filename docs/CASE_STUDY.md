# BrowserGrid: engineering case study

## Problem and user

A team that runs Playwright tests wants them executed on its own infrastructure, across Chromium, Firefox and WebKit and several viewport sizes, without giving the test code access to the host, the control plane or other teams' results. When a test fails, a developer needs the real evidence: the failing browser and viewport, screenshot, trace, console output and network log. BrowserGrid runs every browser × viewport job in a disposable Docker sandbox and saves those results per workspace.

## Decision 1: PostgreSQL is the job queue

Jobs, quotas, cancellation and leases all live in PostgreSQL. Creating a run locks the workspace row, checks the daily quota and inserts one job per browser × viewport. A worker claims work by locking one eligible workspace with `FOR UPDATE SKIP LOCKED`, rechecking its concurrency limit and taking its oldest queued job. Redis only carries best-effort wake-ups; a missed wake-up delays a job, it does not lose it, because workers recheck the queue after a bounded wait.

**Alternative considered:** Celery or another Redis-backed queue. It would give retries and routing for free, but quota checks, cancellation and job state would then live in two stores that can disagree, and "at most two active jobs per workspace" becomes a distributed problem. The cost of PostgreSQL is writing the claim and lease logic, and a queue whose throughput is bounded by the database, which suits a job that takes seconds to minutes.

## Decision 2: a trusted worker drives untrusted sandboxes

The API never runs user code. A trusted worker owns the Docker socket and starts one sandbox per job: UID 1000, read-only root filesystem, PID, memory and CPU limits, no Docker socket, no host mounts and no control-plane credentials. Sandboxes sit on a dedicated internal network whose only way out is an egress proxy that refuses private, loopback and metadata addresses; a separate host firewall guard drops traffic from that network to the host and to other networks.

**Alternative considered:** run Playwright directly in the worker process or in a long-lived browser pool. That is much faster to start, but user code would then share a process or filesystem with the credentials that read the database and storage, and with other tenants' runs. The cost of a container per job is start-up time and a dependency on a rootful Docker Engine with `NET_ADMIN`, which is why the stack needs a dedicated host.

## An actual failure: the worker dies mid-run

`infra/scripts/recovery_e2e.py` runs in every CI build against a disposable stack. It starts a real job, waits until its sandbox exists, then sends `SIGKILL` to the worker and keeps it stopped.

What the system does:

1. The job's lease token stops receiving heartbeats (sent every 3 s). After 45 s the scheduler expires the lease and marks the job `infrastructure_failed` with error code `WORKER_LOST`. Any late write from the old worker is refused, because result writes recheck the lease (`test_recovery_fences_an_old_session_before_it_can_write`).
2. When the worker restarts, its reaper finds the labelled sandbox whose lease is no longer valid and removes it.
3. In a second scenario the worker is killed again and left down while a job passes its wall-clock deadline. The independent engine watchdog, which has no database, network or storage access, removes the sandbox on its own, and the scheduler records `timed_out` with `RUN_TIMEOUT`.

The run is reported as an infrastructure failure, not as a failed test, so a developer can tell "my test broke" from "the platform lost my job". Limits: lost jobs are not retried automatically yet; users rerun them. The isolation checks are limited acceptance on the CI host, not a full escape test suite (see [security](SECURITY.md)).

For a failing test rather than a failing platform, the [portfolio roadmap](../PORTFOLIO_ROADMAP.md) records the responsive-defect walkthrough: a fixture that fails only at a mobile viewport in Chromium, with its screenshot, trace, console and network evidence, and a 404 for a member of another workspace.
