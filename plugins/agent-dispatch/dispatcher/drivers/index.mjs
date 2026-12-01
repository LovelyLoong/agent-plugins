/**
 * Provider Driver Registry for Generic Multi-Provider Agent Dispatch Middleware.
 *
 * Exports built-in CLI drivers and createDriverRegistry() with strict boolean
 * fail-closed protection for test-only drivers (mock-cli) unless
 * `allowMockDriver === true` (or `allowTestDrivers === true`).
 */
import { validateDriverContract } from "../driver-interface.mjs";
import { AgyCliDriver } from "./agy-cli.mjs";
import { ClaudeCliDriver } from "./claude-cli.mjs";
import { CodexCliDriver } from "./codex-cli.mjs";
import { GeminiCliDriver } from "./gemini-cli.mjs";
import { MockCliDriver, createMockCliDriver } from "./mock-cli.mjs";

export { AgyCliDriver, ClaudeCliDriver, CodexCliDriver, GeminiCliDriver, MockCliDriver };

const MOCK_PROVIDER_SET = new Set(MockCliDriver.supportsProviders.map((p) => p.toLowerCase()));

function makeMockForbiddenError(detail) {
  const err = new Error(
    `[MOCK_DRIVER_FORBIDDEN] ${detail} (enable allowMockDriver: true only in tests).`
  );
  err.code = "MOCK_DRIVER_FORBIDDEN";
  err.isTestOnly = true;
  err.isTestDriverForbidden = true;
  return err;
}

function makeDriverNotFoundError(detail) {
  const err = new Error(`[DRIVER_NOT_FOUND] ${detail}`);
  err.code = "DRIVER_NOT_FOUND";
  return err;
}

export function createDriverRegistry({
  allowMockDriver = false,
  allowTestDrivers = false,
  providerDriverMap = {},
  extraDrivers = [],
} = {}) {
  const allowTest = allowMockDriver === true || allowTestDrivers === true;
  const builtIns = [CodexCliDriver, AgyCliDriver, ClaudeCliDriver, GeminiCliDriver];
  if (allowTest) {
    builtIns.push(createMockCliDriver({ allowMockDriver: true }));
  }

  const driversById = new Map();
  const orderedDrivers = [];
  const customDrivers = [];

  for (const drv of builtIns) {
    validateDriverContract(drv);
    driversById.set(drv.id, drv);
    orderedDrivers.push(drv);
  }

  for (const extra of Array.isArray(extraDrivers) ? extraDrivers : []) {
    validateDriverContract(extra);
    if (!allowTest && (extra.isTestOnly === true || extra.id === MockCliDriver.id)) {
      throw makeMockForbiddenError(
        `Cannot register test-only driver '${extra.id}' when allowMockDriver is not strictly true`
      );
    }
    const existingIdx = orderedDrivers.findIndex((d) => d.id === extra.id);
    if (existingIdx >= 0) {
      orderedDrivers[existingIdx] = extra;
    } else {
      orderedDrivers.push(extra);
    }
    driversById.set(extra.id, extra);
    customDrivers.push(extra);
  }

  const normalizedMap = {};
  if (providerDriverMap && typeof providerDriverMap === "object") {
    for (const [k, v] of Object.entries(providerDriverMap)) {
      if (k && v) {
        normalizedMap[String(k).trim().toLowerCase()] = String(v).trim();
      }
    }
  }

  function assertAllowed(drv, contextLabel) {
    if (!allowTest && (drv.isTestOnly === true || drv.id === MockCliDriver.id)) {
      throw makeMockForbiddenError(contextLabel);
    }
    return drv;
  }

  function resolve(provider, explicitDriverId = null) {
    const rawProv = String(provider || "").trim();
    const normProv = rawProv.toLowerCase();
    const expId = explicitDriverId ? String(explicitDriverId).trim() : null;

    // 1. Explicit driver ID takes precedence
    if (expId) {
      if (!allowTest && expId === MockCliDriver.id) {
        throw makeMockForbiddenError(`Explicit driver '${expId}' is forbidden`);
      }
      const found = driversById.get(expId);
      if (!found) {
        throw makeDriverNotFoundError(`Unknown explicit driver '${expId}'.`);
      }
      return assertAllowed(found, `Explicit test-only driver '${expId}' is forbidden`);
    }

    // 2. Explicit provider -> driverId map
    const mappedId =
      (providerDriverMap && providerDriverMap[rawProv]) || normalizedMap[normProv] || null;
    if (mappedId) {
      if (!allowTest && mappedId === MockCliDriver.id) {
        throw makeMockForbiddenError(
          `Mapped driver '${mappedId}' for provider '${rawProv}' is forbidden`
        );
      }
      const found = driversById.get(mappedId);
      if (!found) {
        throw makeDriverNotFoundError(
          `Provider '${rawProv}' mapped to unknown driver '${mappedId}'.`
        );
      }
      return assertAllowed(
        found,
        `Mapped test-only driver '${mappedId}' for provider '${rawProv}' is forbidden`
      );
    }

    // 3. Custom extraDrivers checked before built-ins for provider match
    for (const drv of customDrivers) {
      if (drv.supportsProviders.some((p) => p.toLowerCase() === normProv)) {
        return assertAllowed(drv, `Provider '${rawProv}' resolves to test-only driver '${drv.id}'`);
      }
    }

    // 4. Built-in drivers' supportsProviders
    for (const drv of orderedDrivers) {
      if (drv.supportsProviders.some((p) => p.toLowerCase() === normProv)) {
        return assertAllowed(drv, `Provider '${rawProv}' resolves to test-only driver '${drv.id}'`);
      }
    }

    // 5. Explicitly reject mock provider aliases when !allowTest
    if (!allowTest && MOCK_PROVIDER_SET.has(normProv)) {
      throw makeMockForbiddenError(`Provider '${rawProv}' resolves to mock-cli which is forbidden`);
    }

    throw makeDriverNotFoundError(
      `No driver registered for provider '${rawProv || "(empty)"}'.`
    );
  }

  function listDrivers() {
    return orderedDrivers.filter((d) => allowTest || (!d.isTestOnly && d.id !== MockCliDriver.id));
  }

  function probeAll(env = process.env) {
    return listDrivers().map((d) => ({
      driverId: d.id,
      supportsProviders: [...d.supportsProviders],
      isTestOnly: Boolean(d.isTestOnly),
      ...d.probe(env),
    }));
  }

  return Object.freeze({
    resolve,
    listDrivers,
    probeAll,
  });
}
