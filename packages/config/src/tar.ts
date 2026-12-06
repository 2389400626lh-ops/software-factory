/// <reference path="./tar-stream.d.ts" />
import { extract } from "tar-stream";

/** Read members in memory. An archive can never create filesystem links or special files. */
export async function tarFiles(bytes: Buffer): Promise<Map<string, Buffer>> {
  const archive = extract();
  const files = new Map<string, Buffer>();
  const complete = new Promise<void>((resolve, reject) => {
    archive.on("error", reject);
    archive.on("finish", resolve);
    archive.on("entry", (header, stream, next) => {
      const consume = async () => {
        const name = header.name.replace(/^\.\//, "").replace(/\/$/, "");
        // Archive metadata (including macOS dot files) is never published. Only
        // paths allowed by the manifest can be installed.
        if (/^(?:\/|[a-z]:)/i.test(name) || name.includes("\\") || name.split("/").includes(".."))
          throw new Error(`Unsafe archive path: ${header.name}`);
        if (header.type === "directory") {
          stream.resume();
          stream.on("end", next);
          return;
        }
        if (!name || name === "." || header.type !== "file" || files.has(name))
          throw new Error(`Unsupported archive member: ${name}`);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk);
        files.set(name, Buffer.concat(chunks));
        next();
      };
      void consume().catch((error) => archive.destroy(error));
    });
  });
  archive.end(bytes);
  await complete;
  return files;
}
