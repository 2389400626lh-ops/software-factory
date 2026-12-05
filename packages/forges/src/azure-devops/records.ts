import type { ForgeComment, ForgeFile, ForgeIdentity } from "../contract.ts";
import { array, type JsonObject, normalizedTime, object, positiveId, str, text } from "../http.ts";
import { azureId } from "./http.ts";

export function azureDevOpsIdentity(
  origin: string,
  input: unknown,
): Extract<ForgeIdentity, { kind: "azure_devops" }> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const item = object(input);
  if (item.isContainer || item.isDeletedInOrigin) return;
  let id: string;
  try {
    id = azureId(item.id);
  } catch {
    return;
  }
  if (id === "00000000-0000-0000-0000-000000000000") return;
  const uniqueName = text(item.uniqueName);
  return {
    kind: "azure_devops",
    origin,
    userId: id,
    login: text(item.displayName) || uniqueName || id,
    ...(uniqueName && { uniqueName }),
  };
}

export function azureRef(value: string): string {
  const ref = str(value.replace(/^refs\/heads\//, ""));
  if (ref.startsWith("refs/") || ref.startsWith("/") || ref.endsWith("/"))
    throw Error("Azure DevOps requires a branch ref");
  return ref;
}

export function azureFile(change: JsonObject): ForgeFile {
  const path = str(object(change.item).path).replace(/^\//, "");
  const flags = str(change.changeType)
    .toLowerCase()
    .split(/\s*,\s*/);
  if (flags.includes("rename") || flags.includes("sourcerename") || flags.includes("targetrename"))
    return {
      path,
      status: "renamed",
      ...(change.originalPath != null && {
        previousPath: str(change.originalPath).replace(/^\//, ""),
      }),
    };
  return {
    path,
    status: flags.includes("delete") ? "removed" : flags.includes("add") ? "added" : "modified",
  };
}

export function azureThread(origin: string, thread: JsonObject): ForgeComment[] {
  if (thread.isDeleted) return [];
  const id = positiveId(thread.id);
  // The first comment is the thread body. Replies and system notes cannot recover a write.
  const first = array(thread.comments)
    .map(object)
    .find((comment) => comment.id === 1);
  if (!first || first.isDeleted || first.commentType !== "text" || first.parentCommentId !== 0)
    return [];
  const author = azureDevOpsIdentity(origin, first.author);
  const revision = normalizedTime(first.lastContentUpdatedDate ?? first.publishedDate);
  return [
    {
      id,
      body: text(first.content),
      ...(author && { author }),
      ...(revision && { revision }),
    },
  ];
}
