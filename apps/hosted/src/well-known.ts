import { MOBILE_WEB_HANDOFF_PREFIX } from "@agentrail/contracts";

export interface MobileLinks {
  iosAppId?: string;
  androidPackageName?: string;
  androidSha256CertFingerprints?: readonly string[];
}

export function wellKnown(path: string, options: MobileLinks = {}) {
  const headers = { "cache-control": "public, max-age=300" };
  if (path === "/.well-known/apple-app-site-association") {
    const id = options.iosAppId ?? process.env.HOSTED_IOS_APP_ID;
    if (!id) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    return Response.json(
      {
        applinks: {
          details: [
            {
              appIDs: [id],
              components: [
                { "/": `${MOBILE_WEB_HANDOFF_PREFIX}/*`, exclude: true },
                { "/": "/workspaces/*/runs/*" },
                { "/": "/runs/*" },
              ],
            },
          ],
        },
      },
      { headers },
    );
  }
  if (path === "/.well-known/assetlinks.json") {
    const name = options.androidPackageName ?? process.env.HOSTED_ANDROID_PACKAGE_NAME;
    const fingerprints = (
      options.androidSha256CertFingerprints ??
      process.env.HOSTED_ANDROID_SHA256_CERT_FINGERPRINTS?.split(",") ??
      []
    ).map((s) => s.trim());
    if (
      !name ||
      !fingerprints.length ||
      fingerprints.some((f) => !/^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(f))
    )
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    return Response.json(
      [
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: {
            namespace: "android_app",
            package_name: name,
            sha256_cert_fingerprints: fingerprints,
          },
        },
      ],
      { headers },
    );
  }
}
