import type { MobilePlatform, MobilePushEnvironment } from "@agentrail/contracts";
import Constants from "expo-constants";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import type { MobileNavigationInput } from "../model/deep-link.ts";
import type { PushAdapter } from "./controller.ts";

export const serverOrigin = String(Constants.expoConfig?.extra?.serverOrigin ?? "");
export const platform: MobilePlatform = Platform.OS === "ios" ? "ios" : "android";
const developmentApns =
  platform === "ios" &&
  Constants.expoConfig?.ios?.entitlements?.["aps-environment"] === "development";
export const environment: MobilePushEnvironment =
  __DEV__ || developmentApns || Constants.expoConfig?.extra?.appEnvironment !== "production"
    ? "sandbox"
    : "production";

export const nativePush: PushAdapter = {
  async getPermission() {
    return (await Notifications.getPermissionsAsync()).status;
  },
  async requestPermission() {
    if (platform === "android") {
      await Notifications.setNotificationChannelAsync("default", {
        name: "Factory notifications",
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    return (await Notifications.requestPermissionsAsync()).status;
  },
  async getDevicePushToken() {
    const token = await Notifications.getDevicePushTokenAsync();
    if (token.type !== platform || typeof token.data !== "string")
      throw new Error("Missing device token.");
    return token.data;
  },
};

export function watchDeviceToken(update: (token: string) => void) {
  return Notifications.addPushTokenListener(({ type, data }) => {
    if (type === platform && typeof data === "string") update(data);
  });
}

export function watchNavigation(receive: (input: MobileNavigationInput, id?: string) => void) {
  let active = true;
  let liveDelivery = false;
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });
  function clearCachedResponse(identifier: string) {
    if (
      Notifications.getLastNotificationResponse()?.notification.request.identifier === identifier
    ) {
      Notifications.clearLastNotificationResponse();
    }
  }
  function tap(response: Notifications.NotificationResponse) {
    const { identifier, content } = response.notification.request;
    receive({ push: content.data?.payload }, identifier);
    clearCachedResponse(identifier);
  }
  const taps = Notifications.addNotificationResponseReceivedListener((response) => {
    liveDelivery = true;
    tap(response);
  });
  const links = Linking.addEventListener("url", ({ url }) => {
    liveDelivery = true;
    receive({ url });
  });
  // An explicit launch URL takes precedence over a cached notification response.
  void Promise.all([
    Linking.getInitialURL().catch(() => null),
    Notifications.getLastNotificationResponseAsync().catch(() => null),
  ]).then(([url, response]) => {
    if (!active) return;
    if (response && (liveDelivery || url))
      clearCachedResponse(response.notification.request.identifier);
    if (liveDelivery) return;
    if (url) receive({ url });
    else if (response) tap(response);
  });
  return () => {
    active = false;
    links.remove();
    taps.remove();
    Notifications.setNotificationHandler(null);
  };
}
