import { createContext, type PropsWithChildren, useContext, useMemo } from "react";
import { Linking } from "react-native";
import type { ReviewScope } from "./controller.ts";

export interface MobileReviewRuntime extends ReviewScope {
  openWebUrl(url: string): Promise<unknown>;
}

type ProviderValue = ReviewScope & { openWebUrl?: MobileReviewRuntime["openWebUrl"] };

const ReviewContext = createContext<MobileReviewRuntime | null>(null);
const openInSystemBrowser = (url: string) => Linking.openURL(url);

export function MobileReviewRuntimeProvider({
  value,
  children,
}: PropsWithChildren<{ value: ProviderValue }>) {
  const runtime = useMemo(
    () => ({ ...value, openWebUrl: value.openWebUrl ?? openInSystemBrowser }),
    [value],
  );
  return <ReviewContext.Provider value={runtime}>{children}</ReviewContext.Provider>;
}

export function useMobileReviewRuntime() {
  return useContext(ReviewContext);
}
