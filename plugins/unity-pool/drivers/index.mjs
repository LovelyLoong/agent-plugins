/**
 * UnityDriver Registry (UnityCliDriver, UniCliDriver, BatchExecuteMethodDriver, MockUnityDriver).
 */
import { assertValidDriver } from "./driver-interface.mjs";
import { UniCliDriver, discoverRealUnicliExe } from "./unicli-driver.mjs";
import { BatchExecuteMethodDriver } from "./batch-execute-driver.mjs";
import { MockUnityDriver } from "./mock-driver.mjs";
import { UnityCliDriver, discoverUnityCliExe } from "./unity-cli-driver.mjs";

/**
 * "auto" picks Unity's official CLI when it is installed, then UniCLI, then plain batchmode
 * (which needs nothing but the Editor itself).
 */
export function resolveAutoDriverName(opts = {}) {
  if (discoverUnityCliExe(opts.unityCliExe || null)) return "unity-cli";
  if (discoverRealUnicliExe(opts.unicliExe || null)) return "unicli";
  return "batch-execute";
}

export function createDriverByName(name, opts = {}) {
  let key = String(name || "auto").toLowerCase();
  if (key === "auto") key = resolveAutoDriverName(opts);
  switch (key) {
    case "unity-cli":
    case "unity":
    case "official":
      return assertValidDriver(new UnityCliDriver(opts));
    case "unicli":
      return assertValidDriver(new UniCliDriver(opts));
    case "batch":
    case "batch-execute":
    case "batch-execute-method":
      return assertValidDriver(new BatchExecuteMethodDriver(opts));
    case "mock":
      return assertValidDriver(new MockUnityDriver(opts));
    default:
      throw new Error(`Unknown UnityDriver '${name}'. Supported drivers: auto, unity-cli, unicli, batch-execute, mock.`);
  }
}

export { UnityCliDriver, UniCliDriver, BatchExecuteMethodDriver, MockUnityDriver, assertValidDriver };
