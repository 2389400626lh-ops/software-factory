import { createDockerProvider } from "@agentrail/sandbox/docker";
import { expect, it } from "vitest";
import { previewBytes } from "./preview-fixture.ts";

const image = process.env.SF_P2_41_PREVIEW_IMAGE;
(image ? it : it.skip)(
  "opens a Docker preview without adding a sandbox network",
  async () => {
    if (!image) throw new Error("missing cached runner image");
    const box = await createDockerProvider({
      image,
      containerNamePrefix: "sf-p2-41-preview",
      untrusted: true,
      previewGatewayImage: image,
    }).create({ ttlMs: 60_000, ports: [38101], network: { mode: "deny-all" } });
    try {
      await previewBytes(box, 38101);
      await expect(box.expose(38102)).rejects.toMatchObject({ code: "invalid" });
    } finally {
      await box.destroy();
    }
  },
  90_000,
);
