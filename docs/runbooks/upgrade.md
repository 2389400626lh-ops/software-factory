# Upgrade a team

Plan a maintenance window. The time to finish open work depends on the runs. Allow another 5–15 minutes to roll out prepared binaries and images *(est.)*.

## Drain before changing versions

1. Prepare the same target release of the factory and factory-net for all machines. Prepare any new gateway and runner images. Keep the current binaries and configuration for inspection.
2. Pause new work at its sources. Ask the team to stop applying intake labels, sending Slack work requests and assigning Linear work to the app. Pause optional alert deliveries at the provider. Remember that queued relay deliveries can still reach the coordinator.
3. Leave the workers up while work drains. In **Runs**, let queued and active runs finish or cancel them. Include runs awaiting approval, blocked runs you might otherwise resume and runs awaiting post-merge checks. Check **Timeline** and GitHub for in-flight actions, and check **Intake** again for late requests. Stop worker processes once their work is drained.
4. Stop the coordinator cleanly. Take a cold copy for inspection using the [backup runbook](backups.md).

Draining matters when upgrading from early, unpublished 0.2 development builds. Older live runs may retain a model token scope from before a policy fix, a lease without its reservation limit, or a run record missing the map that identifies which stage produced an artifact. Start the new version with those attempts finished or canceled.

## Start in order

1. **Coordinator first.** Update its factory binaries and restart its factory-net node with the same explicit `--git-port` value if it was upgraded. Validate in the repository clone, then start with the same store, installation, node and ports.

   ```sh
   factory validate --team-policy .factory-local/team-policy.yaml
   ```

   If you have no team policy file, use:

   ```sh
   factory validate
   ```

   Open the web app and check the directory, policy and run history.
2. **Workers next.** Update factory-net and the factory, make sure the required images are present, and start each worker's node, relay and worker in that order. Use the same node names and state directories. Check the granted pools.
3. **Replicas last.** Update and restart them with their existing replica state and owner. Confirm they catch up. If a replica stops with `ahead` or `fork`, follow [Backups](backups.md) before changing it.
4. Resume intake, then run one small issue end to end. Check that a worker claims it, gates run, an eligible person can approve, and the provider shows the expected result.

If the new coordinator cannot open its original store, keep intake paused. Save the startup error and ask the team owner to diagnose it. A cold copy is for inspection. Replacing the live store with that copy is unsupported.
