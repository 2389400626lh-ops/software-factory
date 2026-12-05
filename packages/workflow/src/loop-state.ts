import type {
  Binding,
  FactoryEvent,
  LoopIterationCompletedPayload,
  StageInstance,
} from "@agentrail/contracts";
import type { Candidate } from "./fanout.ts";
import { branchResources } from "./loop.ts";
import { type ArtifactRecord, RESUME_TYPE, type RunView, TRANSCRIPT_TYPE } from "./state.ts";

export type ActiveLoop = {
  stage: StageInstance;
  iteration: number;
  completed: number;
  startedAt: number;
  iterationAt: number;
  usageFrom: number;
  loopUsageFrom: number;
  inputHashes: string[];
  outputs: LoopIterationCompletedPayload["outputs"];
  best?: Binding;
  bestCandidate?: Candidate;
  withoutGain: number;
  retained: string[];
  keptArtifacts: Record<string, ArtifactRecord>;
  outerBoard?: NonNullable<RunView["blackboard"]>;
};

export function foldLoop(view: RunView, event: FactoryEvent) {
  const loop = view.loop;
  switch (event.type) {
    case "loop.iteration_started": {
      const p = event.payload;
      const now = Date.parse(event.occurredAt);
      view.loop = {
        ...(loop ?? {
          completed: 0,
          startedAt: now,
          loopUsageFrom: view.usage.length,
          retained: [],
          keptArtifacts: {},
          withoutGain: 0,
          ...(view.blackboard && { outerBoard: view.blackboard }),
        }),
        stage: p.stage,
        iteration: p.iteration,
        iterationAt: now,
        usageFrom: view.usage.length,
        inputHashes: p.inputHashes ?? [],
        outputs: [],
      };
      const prefix = p.stage.id + ".";
      view.skipped = view.skipped.filter((id) => !id.startsWith(prefix));
      view.detour = view.detour.filter((id) => !id.startsWith(prefix));
      for (const table of [view.sessions, view.pending, view.gateRetries]) {
        for (const id of Object.keys(table)) if (id.startsWith(prefix)) delete table[id];
      }
      delete view.blackboard;
      break;
    }
    case "artifact.recorded": {
      if (!("manifest" in event.payload)) break;
      const m = event.payload.manifest;
      if (
        loop &&
        m.type !== TRANSCRIPT_TYPE &&
        m.type !== RESUME_TYPE &&
        m.producedBy.stage.iteration === loop.iteration
      )
        loop.outputs.push({
          stage: m.producedBy.stage,
          binding: { name: m.name, hash: m.hash },
          parentHashes: [...new Set([...loop.inputHashes, ...(m.derivedFrom ?? [])])],
        });
      break;
    }
    case "stage.submitted": {
      const { stage, artifacts } = event.payload;
      if (!loop || stage.iteration !== loop.iteration) break;
      for (const binding of artifacts) {
        if (
          !loop.outputs.some(
            (o) =>
              o.binding.hash === binding.hash &&
              o.binding.name === binding.name &&
              o.stage.id === stage.id &&
              o.stage.branch === stage.branch &&
              o.stage.attempt === stage.attempt,
          )
        ) {
          loop.outputs.push({ stage, binding, parentHashes: loop.inputHashes });
        }
      }
      break;
    }
    case "fanout.selected": {
      if (!loop || !view.fanout || event.payload.stage.iteration !== loop.iteration) break;
      for (const k of event.payload.kept) {
        const branch = view.fanout.branches.find((b) => b.branch === k.branch);
        if (branch)
          for (const artifact of Object.values(branch.artifacts))
            loop.keptArtifacts[artifact.hash] = artifact;
        if (branch && !loop.retained.includes(branch.gitBranch))
          loop.retained.push(branch.gitBranch);
      }
      break;
    }
    case "blackboard.note_appended": {
      const keys = branchResources(view.runId, event.payload.stage);
      if (keys && view.blackboard) {
        view.iterationBoards ??= {};
        view.iterationBoards[keys.blackboard] = view.blackboard;
      }
      break;
    }
    case "loop.iteration_completed": {
      if (!loop) break;
      loop.completed = event.payload.iteration;
      const best = event.payload.best;
      const previous = loop.bestCandidate;
      const selection = view.fanout?.selected;
      const b =
        view.fanout?.stage.iteration === loop.iteration && best
          ? view.fanout.branches.find((b) => b.kept && b.artifactHash === best.hash)
          : undefined;
      let improved = best?.hash !== loop.best?.hash;
      if (b && best) {
        const judge = selection?.strategy === "judge" ? selection.objectives?.[0] : undefined;
        const verdict = judge && b.passId ? view.passes[b.passId]?.results[judge] : undefined;
        const candidate: Candidate = {
          branch: b.branch,
          artifactHash: best.hash,
          metrics: b.metrics ?? {},
          ...(verdict && {
            judge: {
              result: verdict.result,
              ...(verdict.confidence !== undefined && { confidence: verdict.confidence }),
            },
          }),
        };
        if (previous && improved && selection && selection.strategy !== "human") {
          improved =
            selection.strategy === "judge"
              ? previous.judge?.result !== candidate.judge?.result ||
                previous.judge?.confidence !== candidate.judge?.confidence
              : (selection.objectives ?? []).some(
                  (o) =>
                    previous.metrics[o.replace(/^-/, "")] !==
                    candidate.metrics[o.replace(/^-/, "")],
                );
        }
        loop.bestCandidate = candidate;
      }
      if (best) loop.best = best;
      loop.withoutGain = improved ? 0 : loop.withoutGain + 1;
      break;
    }
    case "loop.completed": {
      if (!loop) break;
      if (loop.outerBoard) view.blackboard = loop.outerBoard;
      else delete view.blackboard;
      const best = event.payload.best;
      const winner =
        best &&
        (loop.keptArtifacts[best.hash] ??
          view.versions.find((v) => v.hash === best.hash && v.name === best.name));
      if (best && winner) view.artifacts[best.name] = { ...winner, name: best.name };
      view.loopResults ??= {};
      view.loopResults[event.payload.stage.id] = event.payload;
      delete view.loop;
      break;
    }
  }
}
