// MobileNotificationsProvider consumes the original URL after session restoration.
export function redirectSystemPath({ initial }: { initial: boolean; path: string }) {
  return initial ? "/" : null;
}
