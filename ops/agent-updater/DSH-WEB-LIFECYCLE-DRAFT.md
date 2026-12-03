# Web DSH lifecycle: design draft, not deployable

The updater currently has no production lifecycle lease. `dsh-web-updater.cjs`
deliberately defers mutations. `dsh-web-lifecycle.cjs` exercises a proposed
contract using fake providers only; its test booleans are not evidence that a
real exclusive lease or recovery service exists.

## Candidate architecture

1. An independently managed, persistent systemd recovery service must share a
   single OS lock with the update worker. Before any stop request, it must
   persist and fsync a transaction journal (including its containing
   directory): transaction ID, boot ID, exact unit identity, original
   active/inactive state, validated plan, backup paths, phase, and desired
   recovery state. It must survive parent death and run on boot before DSH.
2. A persistent `ExecStartPre` guard on the normal gateway unit must refuse
   starts while the root-owned transaction marker exists. The recovery service
   must be ordered before this unit at boot. Direct manually launched `dsh web`
   is outside that service guard: detect it before installation and treat any
   detected concurrent process as a conflict. A `/proc` scan cannot rule out a
   new direct launch after the scan, and must not be described as an OS lock.
3. Only after an official, fully resolved dependency graph is verified,
   sufficient disk is confirmed and the guard and recovery service are known
   active, ask systemd to stop the unit if and only if it was active. Observe
   the unit's job, active state, and entire cgroup until inactive. A timed-out
   `systemctl stop` client does not establish that the PID 1 job is finished.
4. Run the official installer in a separately supervised cgroup with bounded
   execution. Parent exit, timeout, SIGTERM and SIGKILL must terminate all
   installer descendants before any restore begins. Retain journal and backup
   whenever termination or package state is uncertain.
5. On every outcome, independently resolve the systemd job and restore the
   recorded original state. If package state is split, it must first be
   recovered or its safety established. For an originally active unit, verify
   the actual new service process, its health and its loaded plugin state;
   originally inactive units must remain inactive. Clear the restart marker
   and release the guard only after the corresponding evidence is durable.
6. At boot, recovery must run before DSH can start and reconcile incomplete
   journals and the original-state intent. A transient unit alone does not
   survive reboot, and Node `finally` does not survive SIGKILL or power loss.
   Recovery attempts and unresolved failures remain observable in the normal
   updater report and existing unified notification.

## Known blockers

- The real service unit lives in `/etc/systemd/system`. `systemctl mask
  --runtime` creates a symlink in `/run/systemd/system`, which is lower
  priority than `/etc`; it cannot be assumed to mask this unit. See the
  official [systemctl manual](https://www.freedesktop.org/software/systemd/man/262/systemctl.html)
  and [systemd unit load path](https://www.freedesktop.org/software/systemd/man/247/systemd.unit.html).
- No real start guard or independent recovery unit has been implemented or
  tested. A direct `dsh web` can race after a process scan; the service guard
  only protects the normal systemd-managed gateway.
- A package installation can execute scripts before a resulting lockfile is
  checked. Complete transitive source and integrity assurance requires an
  isolated, script-disabled pre-resolution plus enforced official download
  origin and redirect constraints. The offline lock graph checker is not that
  enforcement and does not cover GitHub dependency graphs.
- At the latest read-only check, free disk was 2,801,971,200 bytes and `du`
  reported 710,860,800 bytes for the profile. Keeping 2 GiB free *after* a
  full independent snapshot would require at least 2,858,344,448 bytes using
  this reported size, about 56 MB more than available; a real copy may need
  more. The `du` figure is not proof of a safe upper bound. Recheck and
  calculate the actual snapshot budget before stopping; no cleanup was done.
- The existing pending-restart marker cannot currently be cleared by proven
  service and plugin health; it must remain an explicit unresolved condition.

No automatic stops, restarts, installation, deployment, or timer changes are
authorized by the existence of this draft. Before production, exercise the
real provider on an isolated Linux system with stop-job delay, concurrent
starts, process descendants, timeout, SIGTERM, SIGKILL, machine restart,
installer failure, invalid source, no space, and failed health verification.

## Isolated systemd observations, 2026-11-12

With explicit authorization, two uniquely named transient mock units were
created on vpshk. Their only workloads were shell/sleep processes and the
only recovery action was touching a marker in a unique temporary directory
under the user's home. No real DSH or timer configuration was changed.

- Killing the mock unit's main process with SIGKILL produced `Result=signal`;
  `ExecStopPost` created its marker and neither original cgroup process
  survived.
- A second unit exceeded `RuntimeMaxSec`, with its shell ignoring SIGTERM and
  a sleep child in a separate session. Its result was `timeout`, its
  `ExecStopPost` marker appeared, and neither original cgroup process survived.
- A third mock unit used the mock-only Node gate as `ExecStartPre`. The unit
  failed to start while a test lease existed, then became active after the
  test lease was removed. This does not test crash recovery of a real service.
- Both temporary directories were removed and both mock units stopped and
  reset. For each test, the real DSH service's ActiveState, SubState, MainPID,
  and ActiveEnterTimestampMonotonic matched their values before the test.

These observations show systemd cgroup cleanup and `ExecStopPost` for these
specific cases. They do not validate a production recovery worker, DSH health,
service start exclusion, power loss, boot ordering, timed-out systemctl jobs,
package safety or restoration of a stopped real service. Those remain open.
