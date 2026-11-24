import type { AppManifest } from "./manifest.ts";

/** Escapes text for an HTML text node or a double- or single-quoted attribute. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#1f2328}" +
  "button,a.button{font:inherit;padding:.5rem 1rem;border-radius:6px;border:1px solid #1f883d;background:#1f883d;color:#fff;text-decoration:none;cursor:pointer}" +
  "code{background:#f6f8fa;padding:0 .25rem;border-radius:4px}";

function headers(csp: string): Headers {
  return new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": csp,
  });
}

function document(title: string, body: string, extraHead = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style>${extraHead}</head><body>${body}</body></html>`;
}

const STATIC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The page the browser opens first. It holds the manifest in a hidden field and
 * submits itself to GitHub; without JavaScript the person presses the button.
 * The CSP allows only this page's own script (by nonce) and only a form post to
 * GitHub's origin.
 */
export function startPage(formAction: string, manifest: AppManifest, nonce: string): Response {
  const target = new URL(formAction).origin;
  const body =
    `<h1>Create the factory's GitHub App</h1>` +
    `<p>Sending you to GitHub to create <code>${escapeHtml(manifest.name)}</code>. GitHub will ask you to confirm; nothing is created until you do.</p>` +
    `<form id="manifest-form" method="post" action="${escapeHtml(formAction)}">` +
    `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">` +
    `<button type="submit">Continue to GitHub</button></form>` +
    `<script nonce="${escapeHtml(nonce)}">document.getElementById("manifest-form").submit();</script>`;
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; form-action ${target}; base-uri 'none'; frame-ancestors 'none'`;
  return new Response(document("Create GitHub App", body), { status: 200, headers: headers(csp) });
}

export function successPage(appName: string, installUrl: string): Response {
  const body =
    `<h1>GitHub App created</h1>` +
    `<p><code>${escapeHtml(appName)}</code> exists and its credentials are back with the factory.</p>` +
    `<p>Next, install it on the repositories the factory should verify:</p>` +
    `<p><a class="button" href="${escapeHtml(installUrl)}">Install the app</a></p>` +
    `<p>You can close this tab after installing.</p>`;
  return new Response(document("GitHub App created", body), {
    status: 200,
    headers: headers(STATIC_CSP),
  });
}

/** `detail` must be safe to show: no codes, no state, no secrets. */
export function errorPage(status: number, detail: string): Response {
  const body =
    `<h1>GitHub App setup stopped</h1><p>${escapeHtml(detail)}</p>` +
    `<p>Go back to the terminal for details. Run the setup again to retry.</p>`;
  return new Response(document("GitHub App setup stopped", body), {
    status,
    headers: headers(STATIC_CSP),
  });
}

export function plainPage(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
