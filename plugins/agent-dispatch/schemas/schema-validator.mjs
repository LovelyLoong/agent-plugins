import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function getJsonType(val) {
  if (val === null) return "null";
  if (Array.isArray(val)) return "array";
  const t = typeof val;
  if (t === "number") return Number.isInteger(val) ? "integer" : "number";
  return t;
}

function matchesType(val, expectedType) {
  const actual = getJsonType(val);
  if (expectedType === "number") return actual === "number" || actual === "integer";
  return actual === expectedType;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] !== kb[i]) return false;
      if (!deepEqual(a[ka[i]], b[kb[i]])) return false;
    }
    return true;
  }
  return false;
}

function resolveRef(rootSchema, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`Unsupported $ref '${ref}'; only internal '#/' JSON pointers are supported.`);
  }
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur = rootSchema;
  for (const part of parts) {
    if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      throw new Error(`Unresolvable $ref '${ref}' at segment '${part}'.`);
    }
  }
  return cur;
}

function validateNode(schema, data, rootSchema, instancePath, errors) {
  if (!schema || typeof schema !== "object") return;

  if (schema.$ref) {
    const target = resolveRef(rootSchema, schema.$ref);
    validateNode(target, data, rootSchema, instancePath, errors);
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (!deepEqual(data, schema.const)) {
      errors.push({
        path: instancePath || "/",
        keyword: "const",
        message: `Expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(data)}.`,
      });
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((opt) => deepEqual(data, opt))) {
      errors.push({
        path: instancePath || "/",
        keyword: "enum",
        message: `Value ${JSON.stringify(data)} is not in allowed enum ${JSON.stringify(schema.enum)}.`,
      });
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesType(data, t))) {
      errors.push({
        path: instancePath || "/",
        keyword: "type",
        message: `Expected type ${allowed.join("|")}, got ${getJsonType(data)}.`,
      });
      return;
    }
  }

  if (typeof data === "string") {
    if (schema.minLength !== undefined && data.length < schema.minLength) {
      errors.push({
        path: instancePath || "/",
        keyword: "minLength",
        message: `String length ${data.length} is less than minLength ${schema.minLength}.`,
      });
    }
    if (schema.maxLength !== undefined && data.length > schema.maxLength) {
      errors.push({
        path: instancePath || "/",
        keyword: "maxLength",
        message: `String length ${data.length} exceeds maxLength ${schema.maxLength}.`,
      });
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(data)) {
        errors.push({
          path: instancePath || "/",
          keyword: "pattern",
          message: `String ${JSON.stringify(data)} does not match pattern ${schema.pattern}.`,
        });
      }
    }
    if (schema.format === "date-time") {
      if (!ISO_DATE_TIME_RE.test(data) || Number.isNaN(Date.parse(data))) {
        errors.push({
          path: instancePath || "/",
          keyword: "format",
          message: `String ${JSON.stringify(data)} is not a valid ISO-8601 date-time.`,
        });
      }
    }
  }

  if (typeof data === "number") {
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push({
        path: instancePath || "/",
        keyword: "minimum",
        message: `Number ${data} is less than minimum ${schema.minimum}.`,
      });
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push({
        path: instancePath || "/",
        keyword: "maximum",
        message: `Number ${data} exceeds maximum ${schema.maximum}.`,
      });
    }
  }

  if (Array.isArray(data)) {
    if (schema.minItems !== undefined && data.length < schema.minItems) {
      errors.push({
        path: instancePath || "/",
        keyword: "minItems",
        message: `Array has ${data.length} item(s), fewer than minItems ${schema.minItems}.`,
      });
    }
    if (schema.maxItems !== undefined && data.length > schema.maxItems) {
      errors.push({
        path: instancePath || "/",
        keyword: "maxItems",
        message: `Array has ${data.length} item(s), exceeding maxItems ${schema.maxItems}.`,
      });
    }
    if (schema.uniqueItems) {
      for (let i = 0; i < data.length; i++) {
        for (let j = i + 1; j < data.length; j++) {
          if (deepEqual(data[i], data[j])) {
            errors.push({
              path: `${instancePath}/${j}`,
              keyword: "uniqueItems",
              message: `Duplicate array item at index ${j} matching index ${i}: ${JSON.stringify(data[j])}.`,
            });
            break;
          }
        }
      }
    }
    if (schema.items && typeof schema.items === "object") {
      for (let i = 0; i < data.length; i++) {
        validateNode(schema.items, data[i], rootSchema, `${instancePath}/${i}`, errors);
      }
    }
  }

  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const keys = Object.keys(data);

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(data, reqKey)) {
          errors.push({
            path: `${instancePath}/${reqKey}`,
            keyword: "required",
            message: `Missing required property '${reqKey}'.`,
          });
        }
      }
    }

    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const patProps =
      schema.patternProperties && typeof schema.patternProperties === "object" ? schema.patternProperties : {};
    const patEntries = Object.entries(patProps).map(([pat, sub]) => [new RegExp(pat), sub]);

    for (const key of keys) {
      const val = data[key];
      const childPath = `${instancePath}/${key}`;
      let matched = false;

      if (Object.prototype.hasOwnProperty.call(props, key)) {
        matched = true;
        validateNode(props[key], val, rootSchema, childPath, errors);
      }
      for (const [re, subSchema] of patEntries) {
        if (re.test(key)) {
          matched = true;
          validateNode(subSchema, val, rootSchema, childPath, errors);
        }
      }
      if (!matched && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) {
          errors.push({
            path: childPath,
            keyword: "additionalProperties",
            message: `Unexpected additional property '${key}'.`,
          });
        } else if (typeof schema.additionalProperties === "object") {
          validateNode(schema.additionalProperties, val, rootSchema, childPath, errors);
        }
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      validateNode(sub, data, rootSchema, instancePath, errors);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const passed = schema.anyOf.some((sub) => {
      const subErrs = [];
      validateNode(sub, data, rootSchema, instancePath, subErrs);
      return subErrs.length === 0;
    });
    if (!passed) {
      errors.push({
        path: instancePath || "/",
        keyword: "anyOf",
        message: `Value did not match any schema in anyOf.`,
      });
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let passCount = 0;
    for (const sub of schema.oneOf) {
      const subErrs = [];
      validateNode(sub, data, rootSchema, instancePath, subErrs);
      if (subErrs.length === 0) passCount++;
    }
    if (passCount !== 1) {
      errors.push({
        path: instancePath || "/",
        keyword: "oneOf",
        message: `Expected value to match exactly 1 schema in oneOf, matched ${passCount}.`,
      });
    }
  }

  if (schema.if && typeof schema.if === "object") {
    const condErrs = [];
    validateNode(schema.if, data, rootSchema, instancePath, condErrs);
    if (condErrs.length === 0) {
      if (schema.then && typeof schema.then === "object") {
        validateNode(schema.then, data, rootSchema, instancePath, errors);
      }
    } else if (schema.else && typeof schema.else === "object") {
      validateNode(schema.else, data, rootSchema, instancePath, errors);
    }
  }
}

export function validateAgainstSchema(schema, data, { rootSchema = null } = {}) {
  const errors = [];
  validateNode(schema, data, rootSchema || schema, "", errors);
  return { valid: errors.length === 0, errors };
}

const SCHEMA_FILES = {
  "role-spec": "role-spec.schema.json",
  "dispatch-action": "dispatch-action.schema.json",
  "attestation-receipt": "attestation-receipt.schema.json",
  "gate-verdict": "gate-verdict.schema.json",
  "verification-matrix": "verification-matrix.schema.json",
};

let cachedSchemas = null;

export function loadSchemas(schemasDir = __dirname) {
  if (schemasDir === __dirname && cachedSchemas) return cachedSchemas;
  const map = {};
  for (const [key, filename] of Object.entries(SCHEMA_FILES)) {
    const full = path.join(schemasDir, filename);
    map[key] = JSON.parse(fs.readFileSync(full, "utf8"));
  }
  const result = {
    ...map,
    roleSpec: map["role-spec"],
    dispatchAction: map["dispatch-action"],
    attestationReceipt: map["attestation-receipt"],
    gateVerdict: map["gate-verdict"],
    verificationMatrix: map["verification-matrix"],
  };
  if (schemasDir === __dirname) cachedSchemas = result;
  return result;
}

export function validateByName(schemaName, data, schemasDir = __dirname) {
  const schemas = loadSchemas(schemasDir);
  const schema = schemas[schemaName];
  if (!schema) {
    throw new Error(`Unknown schema '${schemaName}'. Available: ${Object.keys(SCHEMA_FILES).join(", ")}`);
  }
  return validateAgainstSchema(schema, data);
}
