# A worker went offline

A worker laptop can close or lose its network mid-run. Keep the coordinator and another worker in the same pool running.

1. Open the run's **Timeline** on the coordinator. Note the stage, attempt and worker. The lease may still be live. Wait for it to expire, about a minute from its last renewal at the default setting *(est.)*.
2. At expiry the coordinator reclaims the lease and records the attempt as **stalled**. The next eligible worker with room can claim it. The status may be brief if a second laptop is already waiting. If it stays stalled, check the new worker's granted pools, capacity, Docker and relay. [Start another worker](../team-quickstart.md#4-start-a-worker-on-each-laptop-about-5-minutes-each-est) if needed.
3. Look for the same run and stage in the second worker's terminal and the new lease in **Timeline**. The worker can pick up from the last resume data the coordinator kept. Work that was only on the first laptop may have to be done again. The coordinator handles PRs, comments and merges.
4. When the first laptop comes back, let its worker reconnect. If the processes exited, restart factory-net, the relay and then the worker with their original settings and state directories. A worker can renew a still-live lease. A stale lease cannot submit a new result, and the timeline can show a lease conflict if the attempt was also granted elsewhere. The worker can claim fresh work when it is back.

Before intentionally taking a laptop offline, stop its worker with Ctrl+C while it can still reach the coordinator. It tries to hand back its running attempts so another worker can take them without waiting for the lease to expire.
