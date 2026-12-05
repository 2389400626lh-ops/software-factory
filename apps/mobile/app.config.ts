import { MOBILE_URL_SCHEME } from "@agentrail/contracts";
import type { ExpoConfig } from "expo/config";

const appEnvironment = process.env.APP_ENV ?? "production";
if (
  appEnvironment !== "staging" &&
  appEnvironment !== "preview" &&
  appEnvironment !== "production"
) {
  throw new Error("APP_ENV must be staging, preview, or production.");
}

const apnsEnvironment =
  process.env.APP_APNS_ENVIRONMENT ??
  (appEnvironment === "production" ? "production" : "development");
if (apnsEnvironment !== "development" && apnsEnvironment !== "production") {
  throw new Error("APP_APNS_ENVIRONMENT must be development or production.");
}

const applicationId =
  appEnvironment === "production" ? MOBILE_URL_SCHEME : `${MOBILE_URL_SCHEME}.${appEnvironment}`;

// The owner supplies a verified HTTPS origin for each deployed environment.
const serverOrigin = new URL(process.env.APP_SERVER_ORIGIN ?? "https://factory.example.invalid");
if (
  serverOrigin.protocol !== "https:" ||
  serverOrigin.href !== `${serverOrigin.origin}/` ||
  serverOrigin.port
) {
  throw new Error("APP_SERVER_ORIGIN must be a bare HTTPS origin on the default port.");
}

const config: ExpoConfig = {
  name: "AgentRail Factory",
  slug: "agentrail-factory",
  version: "0.0.0",
  platforms: ["ios", "android"],
  scheme: MOBILE_URL_SCHEME,
  userInterfaceStyle: "automatic",
  ios: {
    bundleIdentifier: applicationId,
    associatedDomains: [`applinks:${serverOrigin.hostname}`],
    entitlements: { "aps-environment": apnsEnvironment },
    privacyManifests: {
      NSPrivacyAccessedAPITypes: [
        {
          NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp",
          NSPrivacyAccessedAPITypeReasons: ["C617.1"],
        },
        {
          NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
          NSPrivacyAccessedAPITypeReasons: ["CA92.1"],
        },
      ],
    },
  },
  android: {
    package: applicationId,
    intentFilters: [
      {
        action: "VIEW",
        autoVerify: true,
        category: ["BROWSABLE", "DEFAULT"],
        data: [
          {
            scheme: "https",
            host: serverOrigin.hostname,
            pathPattern: "/workspaces/..*/runs/r_..*",
          },
          { scheme: "https", host: serverOrigin.hostname, pathPattern: "/runs/r_..*" },
        ],
      },
    ],
  },
  plugins: ["expo-router", "expo-secure-store", "expo-notifications"],
  extra: { appEnvironment, serverOrigin: serverOrigin.origin },
};

export default config;
