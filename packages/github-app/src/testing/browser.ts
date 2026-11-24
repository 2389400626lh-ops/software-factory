import type { AppManifest } from "../manifest.ts";

/** What a scripted browser saw while acting as the app's owner. */
export interface OwnerVisit {
  readonly startStatus: number;
  readonly startHeaders: Headers;
  readonly startPage: string;
  readonly formAction: string;
  readonly manifest: AppManifest;
  /** The response after GitHub's redirect: the callback page. */
  readonly callback: Response;
  readonly callbackPage: string;
}

/**
 * Plays the person at the browser: loads the start page, submits its form to
 * (fake) GitHub as the auto-submit script would, and follows GitHub's redirect
 * back to the local callback.
 */
export async function visitAsOwner(startUrl: string): Promise<OwnerVisit> {
  const start = await fetch(startUrl);
  const startPage = await start.text();
  const action = /<form[^>]*\saction="([^"]*)"/.exec(startPage)?.[1];
  const value = /<input type="hidden" name="manifest" value="([^"]*)">/.exec(startPage)?.[1];
  if (action === undefined || value === undefined) {
    throw new Error(`the start page has no manifest form (HTTP ${start.status})`);
  }
  const formAction = unescapeHtml(action);
  const manifestJson = unescapeHtml(value);
  const callback = await fetch(formAction, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ manifest: manifestJson }).toString(),
    redirect: "follow",
  });
  const callbackPage = await callback.text();
  return {
    startStatus: start.status,
    startHeaders: start.headers,
    startPage,
    formAction,
    manifest: JSON.parse(manifestJson) as AppManifest,
    callback,
    callbackPage,
  };
}

export function unescapeHtml(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
