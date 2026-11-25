/**
 * Electrobun 2.0.7 can post a notification (`Utils.showNotification`) but reports nothing when
 * one is clicked, and sets no UNUserNotificationCenter delegate. This installs one through
 * bun:ffi and the Objective-C runtime, so a click reaches `onClick`.
 *
 * The limit that shapes it: Bun runs a thread-safe FFI callback later, on the JS thread, after
 * the native call has returned. By then the response object and the completion block macOS
 * passed may be gone, so the callback must not touch either (reading the block crashed the app
 * in testing). It only learns *that* a notification was clicked, not which one. So the app keeps
 * one notification at a time (apps/mac/src/notifications.ts: the delivered ones are removed
 * before each new one, and a summary covers several items), and a click opens whatever that one
 * notification is about. Electrobun posts without a category, so macOS calls this only for a
 * click, never for a dismissal.
 *
 * Not implemented: `willPresentNotification:withCompletionHandler:` (banners while the app is
 * frontmost). It must call its completion block before returning, which a thread-safe callback
 * can't. So while the app is frontmost, macOS shows no banner (the notification still lands in
 * Notification Center).
 *
 * ADR-0010 lists this as a condition: before release it should become an Electrobun API
 * (upstream) or a small native module. Everything here fails soft: `install` returns false.
 *
 * This file needs Bun (bun:ffi) and the Objective-C runtime; apps/mac/test/notification-click.test.ts
 * loads it only there.
 */
import { dlopen, JSCallback, type Pointer } from "bun:ffi";

const LIBOBJC = "/usr/lib/libobjc.A.dylib";
const CLASS_NAME = "AgentrailNotificationDelegate";
export const DID_RECEIVE =
  "userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:";

// Kept for the life of the process: the runtime holds raw pointers to these.
const keep: unknown[] = [];
/** What a click calls: the latest `onClick` given (the class's method is registered once). */
let handler: () => void = () => {};

type Runtime = ReturnType<typeof loadRuntime>;
let runtime: Runtime | undefined;
let delegateClass: Pointer | undefined;
let installed: { clearDelivered: () => void } | undefined;

function loadRuntime() {
  const rt = dlopen(LIBOBJC, {
    objc_getClass: { args: ["cstring"], returns: "ptr" },
    objc_getProtocol: { args: ["cstring"], returns: "ptr" },
    sel_registerName: { args: ["cstring"], returns: "ptr" },
    objc_allocateClassPair: { args: ["ptr", "cstring", "u64"], returns: "ptr" },
    objc_registerClassPair: { args: ["ptr"], returns: "void" },
    class_addMethod: { args: ["ptr", "ptr", "ptr", "cstring"], returns: "bool" },
    class_addProtocol: { args: ["ptr", "ptr"], returns: "bool" },
    class_respondsToSelector: { args: ["ptr", "ptr"], returns: "bool" },
  }).symbols;
  // objc_msgSend has one symbol and many signatures: one binding per signature.
  const send0 = dlopen(LIBOBJC, { objc_msgSend: { args: ["ptr", "ptr"], returns: "ptr" } }).symbols
    .objc_msgSend;
  const send1 = dlopen(LIBOBJC, {
    objc_msgSend: { args: ["ptr", "ptr", "ptr"], returns: "ptr" },
  }).symbols.objc_msgSend;
  const send3 = dlopen(LIBOBJC, {
    objc_msgSend: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "void" },
  }).symbols.objc_msgSend;
  const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");
  const sel = (name: string) => rt.sel_registerName(cstr(name)) as Pointer;
  const cls = (name: string) => rt.objc_getClass(cstr(name)) as Pointer | null;
  keep.push(rt, send0, send1, send3);
  return { rt, send0, send1, send3, cstr, sel, cls };
}

/**
 * Creates an instance of our delegate class (registering the class the first time). A click,
 * that is macOS sending it DID_RECEIVE, calls `onClick` soon after on the JS thread.
 */
export function createClickDelegate(onClick: () => void): Pointer | undefined {
  handler = onClick;
  runtime ??= loadRuntime();
  const { rt, send0, cstr, sel, cls } = runtime;
  if (!delegateClass) {
    const nsObject = cls("NSObject");
    if (!nsObject) return undefined;
    const made = rt.objc_allocateClassPair(nsObject, cstr(CLASS_NAME), 0) as Pointer | null;
    if (!made) return undefined;
    // Arguments: self, _cmd, center, response, completionHandler. None of them is read (above).
    const didReceive = new JSCallback(() => handler(), {
      args: ["ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "void",
      threadsafe: true,
    });
    keep.push(didReceive);
    rt.class_addMethod(made, sel(DID_RECEIVE), didReceive.ptr as Pointer, cstr("v@:@@@?"));
    const protocol = rt.objc_getProtocol(
      cstr("UNUserNotificationCenterDelegate"),
    ) as Pointer | null;
    if (protocol) rt.class_addProtocol(made, protocol);
    rt.objc_registerClassPair(made);
    delegateClass = made;
  }
  const delegate = send0(send0(delegateClass, sel("alloc")) as Pointer, sel("init")) as Pointer;
  // Never released: the delegate property is weak, so it must live as long as we do.
  keep.push(delegate);
  return delegate;
}

/** Whether `delegate` answers DID_RECEIVE, as macOS checks before calling it. */
export function respondsToClick(delegate: Pointer): boolean {
  if (!runtime || !delegateClass) return false;
  return (
    runtime.rt.class_respondsToSelector(delegateClass, runtime.sel(DID_RECEIVE)) === true &&
    delegate !== null
  );
}

/**
 * Sends DID_RECEIVE to `delegate` the way macOS does on a click, with nil for the center, the
 * response and the completion handler (which the method never reads). For tests: it needs no
 * notification, no app bundle and no GUI.
 */
export function sendClick(delegate: Pointer): void {
  if (!runtime) throw new Error("no delegate created");
  runtime.send3(delegate, runtime.sel(DID_RECEIVE), null, null, null);
}

export function installNotificationClick(onClick: () => void): boolean {
  if (installed) {
    handler = onClick;
    return true;
  }
  try {
    const delegate = createClickDelegate(onClick);
    if (!delegate || !runtime) return false;
    const { send0, send1, sel, cls } = runtime;
    const center = cls("UNUserNotificationCenter");
    if (!center) return false;
    // Outside an app bundle this raises an Objective-C exception, which bun:ffi can't catch:
    // only call it from the app.
    const shared = send0(center, sel("currentNotificationCenter")) as Pointer;
    send1(shared, sel("setDelegate:"), delegate);
    installed = {
      clearDelivered: () => {
        send0(shared, sel("removeAllDeliveredNotifications"));
      },
    };
    return true;
  } catch (error) {
    console.error("notification click handler not installed:", error);
    return false;
  }
}

/** Removes this app's notifications from Notification Center (no-op if not installed). */
export function clearDeliveredNotifications() {
  try {
    installed?.clearDelivered();
  } catch {}
}
