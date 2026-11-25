/**
 * Launch at login through SMAppService (macOS 13+) over bun:ffi: `mainAppService`, `status`,
 * `registerAndReturnError:` and `unregisterAndReturnError:`. Electrobun 2.0.7 has no API for it.
 *
 * UNTESTED: macOS registers only a signed app, so none of this has run against a real login
 * item. Off unless settings.json has `"launchAtLogin": true` (ADR-0010, condition 3). The policy
 * is in apps/mac/src/login-item.ts, tested there.
 */
import { CString, dlopen, type Pointer, ptr } from "bun:ffi";
import { type LoginItemApi, loginItemStatus } from "../../../src/login-item.ts";

const LIBOBJC = "/usr/lib/libobjc.A.dylib";
const SERVICE_MANAGEMENT =
  "/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement";
const keep: unknown[] = [];

/**
 * Loads ServiceManagement, which registers its Objective-C classes. Through libSystem's own
 * dlopen: bun:ffi's needs a symbol to bind, and SMAppService is a class, not a C symbol.
 */
function loadServiceManagement(): boolean {
  const libc = dlopen("/usr/lib/libSystem.B.dylib", {
    dlopen: { args: ["cstring", "i32"], returns: "ptr" },
  });
  keep.push(libc);
  const RTLD_NOW = 2;
  return libc.symbols.dlopen(Buffer.from(`${SERVICE_MANAGEMENT}\0`, "utf8"), RTLD_NOW) !== null;
}

/** Whether ServiceManagement loads and has SMAppService. Calls nothing on it (for tests). */
export function smAppServiceClassFound(): boolean {
  if (!loadServiceManagement()) return false;
  const rt = dlopen(LIBOBJC, { objc_getClass: { args: ["cstring"], returns: "ptr" } }).symbols;
  keep.push(rt);
  return rt.objc_getClass(Buffer.from("SMAppService\0", "utf8")) !== null;
}

/** The login item API, or undefined when SMAppService isn't there (macOS before 13). */
export function loginItem(): LoginItemApi | undefined {
  try {
    if (!loadServiceManagement()) return undefined;
    const rt = dlopen(LIBOBJC, {
      objc_getClass: { args: ["cstring"], returns: "ptr" },
      sel_registerName: { args: ["cstring"], returns: "ptr" },
    }).symbols;
    const sendPtr = dlopen(LIBOBJC, { objc_msgSend: { args: ["ptr", "ptr"], returns: "ptr" } })
      .symbols.objc_msgSend;
    const sendInt = dlopen(LIBOBJC, { objc_msgSend: { args: ["ptr", "ptr"], returns: "i64" } })
      .symbols.objc_msgSend;
    const sendBool = dlopen(LIBOBJC, {
      objc_msgSend: { args: ["ptr", "ptr", "ptr"], returns: "bool" },
    }).symbols.objc_msgSend;
    keep.push(rt, sendPtr, sendInt, sendBool);
    const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");
    const sel = (name: string) => rt.sel_registerName(cstr(name)) as Pointer;
    const cls = rt.objc_getClass(cstr("SMAppService")) as Pointer | null;
    if (!cls) return undefined;
    const service = sendPtr(cls, sel("mainAppService")) as Pointer | null;
    if (!service) return undefined;

    /** Calls a `…AndReturnError:` method; on failure, the NSError's description. */
    const call = (selector: string): string | undefined => {
      const errorOut = new BigUint64Array(1);
      if (sendBool(service, sel(selector), ptr(errorOut))) return undefined;
      const error = Number(errorOut[0]) as unknown as Pointer;
      if (!error) return `${selector} failed`;
      const description = sendPtr(error, sel("localizedDescription")) as Pointer | null;
      const utf8 = description ? (sendPtr(description, sel("UTF8String")) as Pointer | null) : null;
      return utf8 ? new CString(utf8).toString() : `${selector} failed`;
    };

    return {
      status: () => loginItemStatus(Number(sendInt(service, sel("status")))),
      register: () => call("registerAndReturnError:"),
      unregister: () => call("unregisterAndReturnError:"),
    };
  } catch (error) {
    console.error("login item API not available:", error);
    return undefined;
  }
}
