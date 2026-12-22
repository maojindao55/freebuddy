import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

const METHOD_SCHEMA_PATH = {
  "conversation.create": "methods/conversation.schema.json",
  "conversation.setModel": "methods/conversation.schema.json",
  "conversation.send": "methods/conversation.schema.json",
  "conversation.markRead": "methods/conversation.schema.json",
  "run.stop": "methods/run.schema.json",
  "permission.respond": "methods/decision.schema.json",
  "authentication.respond": "methods/decision.schema.json",
  "brief.generate": "methods/brief.schema.json",
  "butler.session.ensure": "methods/butler.schema.json",
  "butler.inbox.resolve": "methods/butler.schema.json",
  "butler.dispatch.cancel": "methods/butler.schema.json",
  "butler.worktree.apply": "methods/butler.schema.json",
  "butler.worktree.cleanup": "methods/butler.schema.json",
  "butler.memory.upsert": "methods/butler.schema.json",
  "butler.memory.delete": "methods/butler.schema.json",
  "butler.settings.set": "methods/butler.schema.json",
  "scheduledSend.set": "methods/scheduledSend.schema.json",
  "scheduledSend.cancel": "methods/scheduledSend.schema.json",
  "scheduledSend.sendNow": "methods/scheduledSend.schema.json"
} as const;

export const TURN_WRITE_METHODS = Object.keys(METHOD_SCHEMA_PATH) as TurnWriteMethod[];

export type TurnWriteMethod = keyof typeof METHOD_SCHEMA_PATH;

export const TURN_WRITE_SCHEMA_PATHS: readonly string[] = [
  "common.schema.json",
  ...new Set(Object.values(METHOD_SCHEMA_PATH))
];

const TURN_WRITE_METHOD_SET = new Set<string>(TURN_WRITE_METHODS);

export function isTurnWriteMethod(method: unknown): method is TurnWriteMethod {
  return typeof method === "string" && TURN_WRITE_METHOD_SET.has(method);
}

type ValidateFn = ReturnType<Ajv2020["compile"]>;

let ajvInstance: Ajv2020 | undefined;
const loadedSchemaIds = new Map<string, string>();
const compiledValidators = new Map<TurnWriteMethod, ValidateFn>();

function ensureSchemaLoaded(schemaPath: string): string {
  const existingId = loadedSchemaIds.get(schemaPath);
  if (existingId) return existingId;
  const schemaRoot = new URL("../../protocol/remote/v1/", import.meta.url);
  const schema = JSON.parse(readFileSync(new URL(schemaPath, schemaRoot), "utf8"));
  ajvInstance ??= new Ajv2020({ ownProperties: true, logger: false });
  ajvInstance.addSchema(schema);
  loadedSchemaIds.set(schemaPath, schema.$id);
  return schema.$id;
}

export function validateTurnWriteParams(method: TurnWriteMethod, params: unknown): boolean {
  let validate = compiledValidators.get(method);
  if (!validate) {
    ensureSchemaLoaded("common.schema.json");
    const schemaId = ensureSchemaLoaded(METHOD_SCHEMA_PATH[method]);
    validate = ajvInstance!.compile({ $ref: `${schemaId}#/$defs/${method}.params` });
    compiledValidators.set(method, validate);
  }
  return validate(params) === true;
}
