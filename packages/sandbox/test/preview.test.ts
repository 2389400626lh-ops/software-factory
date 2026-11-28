import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
      containerNamePrefix: "sf-p2-f73-preview",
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

(image ? it : it.skip)(
  "creates a usable sandbox when its Docker Desktop preview image is unavailable",
  async () => {
    if (!image) throw new Error("missing cached runner image");
    const docker = promisify(execFile);
    const { stdout } = await docker("docker", ["info", "--format", "{{.OperatingSystem}}"]);
    if (!stdout.includes("Docker Desktop") && process.platform === "linux") return;
    const box = await createDockerProvider({
      image,
      containerNamePrefix: "sf-p2-f73-missing-preview",
      untrusted: true,
      previewGatewayImage: "sf-p2-f73-missing-preview:fixture",
    }).create({ ttlMs: 60_000, ports: [38101], network: { mode: "deny-all" } });
    try {
      await expect(box.expose(38101)).rejects.toThrow(/no preview/i);
      const proc = await box.exec([
        "python3",
        "-c",
        "import os; assert not os.path.exists('/preview')",
      ]);
      expect(await proc.exit).toMatchObject({ code: 0 });
    } finally {
      await box.destroy();
    }
  },
  90_000,
);
