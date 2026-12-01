/**
 * Phase 1 UnityDriver Registry (UniCliDriver, BatchExecuteMethodDriver, MockUnityDriver).
 */
import { assertValidDriver } from "./driver-interface.mjs";
import { UniCliDriver } from "./unicli-driver.mjs";
import { BatchExecuteMethodDriver } from "./batch-execute-driver.mjs";
import { MockUnityDriver } from "./mock-driver.mjs";

export function createDriverByName(name, opts = {}) {
  const key = String(name || "unicli").toLowerCase();
  switch (key) {
    case "unicli":
      return assertValidDriver(new UniCliDriver(opts));
    case "batch":
    case "batch-execute":
    case "batch-execute-method":
      return assertValidDriver(new BatchExecuteMethodDriver(opts));
    case "mock":
      return assertValidDriver(new MockUnityDriver(opts));
    default:
      throw new Error(`Unknown UnityDriver '${name}'. Supported Phase 1 drivers: unicli, batch-execute, mock.`);
  }
}

export { UniCliDriver, BatchExecuteMethodDriver, MockUnityDriver, assertValidDriver };
