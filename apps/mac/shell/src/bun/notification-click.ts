/**
 * Electrobun 2.0.7 can post a notification (`Utils.showNotification`) but reports nothing when
 * one is clicked, and sets no UNUserNotificationCenter delegate. This installs one through
 * bun:ffi and the Objective-C runtime, so a click reaches `onClick`.
 *
 * The limit that shapes it: Bun runs a thread-safe FFI callback later, on the JS thread, after
 * the native call has returned. By then the response object and the completion block macOS
 * passed may be gone, so the callback must not touch either (reading the block crashed the app
 * in testing). It only learns *that* a notification was clicked, not which one. So the app keeps
 * one notification at a time (`clearDelivered` before each new one, and a summary when several
 * items arrive together), and a click opens whatever that one notification is about. Electrobun
 * posts without a category, so macOS calls this only for a click, never for a dismissal.
 *
 * ADR-0010 lists this as a condition: before release it should become an Electrobun API
 * (upstream) or a small native module. Everything here fails soft: `install` returns false.
 */
import { dlopen, JSCallback, type Pointer } from "bun:ffi";

const LIBOBJC = "/usr/lib/libobjc.A.dylib";

let installed: { clearDelivered: () => void } | undefined;
// Kept for the life of the process: the runtime holds raw pointers to these.
const keep: unknown[] = [];

export function installNotificationClick(onClick: () => void): boolean {
  if (installed) return true;
  try {
    const rt = dlopen(LIBOBJC, {
      objc_getClass: { args: ["cstring"], returns: "ptr" },
      objc_getProtocol: { args: ["cstring"], returns: "ptr" },
      sel_registerName: { args: ["cstring"], returns: "ptr" },
      objc_allocateClassPair: { args: ["ptr", "cstring", "u64"], returns: "ptr" },
      objc_registerClassPair: { args: ["ptr"], returns: "void" },
      class_addMethod: { args: ["ptr", "ptr", "ptr", "cstring"], returns: "bool" },
      class_addProtocol: { args: ["ptr", "ptr"], returns: "bool" },
    }).symbols;
    // objc_msgSend has one symbol and many signatures: one binding per signature.
    const send0 = dlopen(LIBOBJC, { objc_msgSend: { args: ["ptr", "ptr"], returns: "ptr" } })
      .symbols.objc_msgSend;
    const send1 = dlopen(LIBOBJC, {
      objc_msgSend: { args: ["ptr", "ptr", "ptr"], returns: "ptr" },
    }).symbols.objc_msgSend;
    keep.push(rt, send0, send1);

    const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");
    const sel = (name: string) => rt.sel_registerName(cstr(name)) as Pointer;
    const cls = (name: string) => rt.objc_getClass(cstr(name)) as Pointer | null;

    const center = cls("UNUserNotificationCenter");
    const nsObject = cls("NSObject");
    if (!center || !nsObject) return false;
    const delegateClass = rt.objc_allocateClassPair(
      nsObject,
      cstr("AgentrailNotificationDelegate"),
      0,
    ) as Pointer | null;
    if (!delegateClass) return false;

    // Arguments: self, _cmd, center, response, completionHandler. None of them is read (above).
    const didReceive = new JSCallback(() => onClick(), {
      args: ["ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "void",
      threadsafe: true,
    });
    keep.push(didReceive);
    rt.class_addMethod(
      delegateClass,
      sel("userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:"),
      didReceive.ptr as Pointer,
      cstr("v@:@@@?"),
    );
    const protocol = rt.objc_getProtocol(
      cstr("UNUserNotificationCenterDelegate"),
    ) as Pointer | null;
    if (protocol) rt.class_addProtocol(delegateClass, protocol);
    rt.objc_registerClassPair(delegateClass);

    const delegate = send0(send0(delegateClass, sel("alloc")) as Pointer, sel("init")) as Pointer;
    const shared = send0(center, sel("currentNotificationCenter")) as Pointer;
    // The delegate property is weak; `delegate` is never released, so it lives as long as we do.
    send1(shared, sel("setDelegate:"), delegate);
    keep.push(delegate);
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
