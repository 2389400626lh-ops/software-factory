# Backups and a lost coordinator

A backup lets you inspect what happened and carry configuration into a fresh setup. **Restoring a live coordinator from a backup is unsupported in Phase 2.** If the original machine is gone, the team waits for it to return with its original store. A replica can show the last history it copied. Nothing promotes it.

## Back up the installation ID

Keep a private copy of the original coordinator’s `installation-id` file outside the state directory and its archives. Losing this file locks the coordinator out of its store. The factory has no command to rebind the store. Keep the copy accessible only to the operator and keep it on its own, so a copy of the store does not carry the identity that can open it.

| Platform | Installation ID path |
|---|---|
| macOS | `~/Library/Application Support/agentrail/installation-id` |
| Linux | `~/.config/agentrail/installation-id` |
| Either, with an absolute `XDG_CONFIG_HOME` | `$XDG_CONFIG_HOME/agentrail/installation-id` |

## Take a cold copy

1. For a scheduled copy, follow the [drain steps](upgrade.md#drain-before-changing-versions) and stop the coordinator cleanly.
2. Copy the whole coordinator state directory, by default `.factory-local/` beside `.factory/`. It holds the SQLite store, evidence blobs and other local state. Keep the repository revision and the factory version with the copy so you know what produced it.
3. Protect the copy as restricted team data. Keep enrollment state and credentials out of the archive. [Back up the installation ID separately](#back-up-the-installation-id).
4. Restart from the original files. Keep the copy for offline inspection. Inspect the log, evidence and intake decisions when you need to reconcile activity with the forge or another provider.

## If someone already started a coordinator from a copy

1. Pause intake and stop the restored process. Pending actions may include ones that already completed after the copy was made. Compare their history with GitHub, Slack and other connected providers before allowing new work.
2. Replicas that see a rewind or a different history stop syncing and report `ahead` or `fork`. Preserve their local state as evidence. Rebuilding a replica only copies the history that the coordinator is serving. It cannot repair the coordinator's history.
3. Bring back the original machine and store if they are intact. If the team owner decides to start over, use a **fresh** coordinator state directory and follow the [team quickstart](../team-quickstart.md) to initialize a new directory, policy and peer setup. Review old issues and provider state before enabling intake. Use new replica state directories for the new history.
4. If the owner has confirmed the history to follow and wants to replace a stopped replica's local log, stop that replica and start it once with its usual arguments plus the rebuild flag. This exports the old log for inspection and copies from the beginning, keeping its blob cache. For the maintainer in the quickstart:

   ```sh
   factory replica --coordinator mini --tailnet-socket .factory-net/person/factory-net.sock --owner priya.shah --state-dir .factory-local/replica --rebuild
   ```

   Wait for the replica to catch up. On subsequent starts, leave out the rebuild flag.
