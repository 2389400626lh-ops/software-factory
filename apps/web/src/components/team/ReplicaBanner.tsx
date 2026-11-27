/**
 * The replica banner (ADR-0013): on a read replica, how stale this copy is (when it last heard
 * from the coordinator, how many commits behind), and "still copying history" while it doesn't
 * hold the coordinator's whole baseline. Pure: the shell polls the node and passes `replicaBanner`.
 */
import type { ReplicaBanner } from "../../model/access.ts";
import { Badge } from "../ui/badge.tsx";

export function ReplicaBannerView({ banner }: { banner: ReplicaBanner }) {
  return (
    <div className="sf-replica" role="status" data-replica={banner.state}>
      <Badge tone={banner.state === "fresh" ? "info" : "warning"} dot>
        {banner.state === "copying" ? "copying" : "replica"}
      </Badge>
      <strong>{banner.headline}</strong>
      <span className="sf-muted">{banner.detail}</span>
      {banner.coordinator?.url && (
        <a className="sf-link" href={banner.coordinator.url}>
          Open the coordinator
        </a>
      )}
    </div>
  );
}
