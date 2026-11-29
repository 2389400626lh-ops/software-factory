# Restart the coordinator

Use this runbook when the coordinator process needs a restart on the same machine with its original state. Allow about a minute for a process restart *(est.)*. A reboot can outlast a worker lease. If the machine or its original store is gone, the team stops. See [Backups](backups.md).

## Planned restart

1. Tell the team the web app and approvals will pause. Keep a note of any running attempts and PRs or comments in flight. For a software update or host reboot, [drain work first](upgrade.md).
2. Stop the coordinator with Ctrl+C, or ask its supervisor for a graceful stop. Wait for it to exit. Leave its factory-net node running for a process-only restart. Leave the workers, their relays and the replicas running.
3. Start the coordinator from the same repository clone, as the same OS user, with its original command, state directory, ports and model key in the environment. The [team setup command](../team-quickstart.md#3-start-the-coordinator-and-add-people-about-5-minutes-est) is an example.

## Unplanned restart

1. Check if the machine, Docker and the coordinator's factory-net node are up. Check that the original state directory and [installation ID](backups.md#back-up-the-installation-id) are available. If the node is down, start it with its existing state, name and explicit `--git-port` value (7353 in the quickstart).
2. Make sure the old coordinator is stopped. Start the coordinator exactly as before. If it refuses the store, read the startup error before trying again. Keep the original state and logs for diagnosis.
3. If the machine rebooted, note which attempts were active. Restarting factory-net loses its in-memory Git sessions. The coordinator will re-offer attempts whose lease or required access is gone.

## During the outage

- The coordinator takes no actions. Workers retry the connection. An attempt can keep running to its local lease deadline, though calls through the coordinator can fail. The default lease is 60 seconds, renewed while connected. Reports that could not be delivered can wait in the worker's outbox.
- A lease that still has its grants can renew when the coordinator returns. At startup the coordinator clears expired access before it takes worker traffic. An expired attempt becomes eligible for another claim. Old MCP access ends on coordinator restart. A new attempt gets fresh access.
- Replicas keep serving the history they already copied and show their sync state. They catch up from their last verified commit after the coordinator is back.
- The new process waits two minutes from startup before retrying a lookup that was in flight, such as opening a PR or posting a comment. Merges and mark-ready operations check their earlier result. Notifications may be delivered again.

## Check recovery

1. Open the coordinator's web app over the tailnet. On the host itself, use a fresh owner login link if needed.

   ```sh
   factory login --state-dir .factory-local
   ```

2. Check **Runs** and each affected run's **Timeline**. Look for a continuing or newly claimed attempt, or a run waiting for a person. Check the worker terminal for the named run and stage. On a replica, look for the up-to-date status and the same latest run events.
3. After the lookup wait, compare the run's timeline with the provider. Check that the expected PR or comment is present and matches the run's branch or change hash. Investigate missing or duplicate actions before submitting the work again.

**If a run needs a person:** answer an open question or review a pending approval from **Needs you** as usual. If the factory could not read changed paths that a team policy uses to allow automatic approval, the review waits for a person. Open the current artifact and check its hash. If you cannot load the diff, check the repository connection before approving. A block labelled **outcome unknown** is different. The factory could not establish whether an external action landed. An issue comment or another action outside the current stage can also raise an Inbox item.

For **outcome unknown**, check the specific PR, comment or message on the provider first. Record any confirmed result or duplicate for the run owner. Once access is working and you can account for the action, use the run's **Check, then retry** action if offered. It retries that effect under the same key and looks for the earlier result before writing. If you still cannot establish what happened, keep the run blocked and ask the team owner to reconcile it with the provider.
