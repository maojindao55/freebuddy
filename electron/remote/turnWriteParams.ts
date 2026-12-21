import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

export const TURN_WRITE_METHODS = [
  "conversation.create",
  "conversation.setModel",
  "conversation.send",
  "conversation.markRead",
  "run.stop",
  "permission.respond",
  "authentication.respond",
  "brief.generate",
  "butler.session.ensure",
  "butler.inbox.resolve",
  "butler.dispatch.cancel",
  "butler.worktree.apply",
  "butler.worktree.cleanup",
  "butler.memory.upsert",
  "butler.memory.delete",
  "butler.settings.set",
  "scheduledSend.set",
  "scheduledSend.cancel",
  "scheduledSend.sendNow"
] as const;

export type TurnWriteMethod = (typeof TURN_WRITE_METHODS)[number];

const TURN_WRITE_METHOD_SET = new Set<string>(TURN_WRITE_METHODS);

export function isTurnWriteMethod(method: unknown): method is TurnWriteMethod {
  return typeof method === "string" && TURN_WRITE_METHOD_SET.has(method);
}

let validators: ReturnType<typeof loadValidators> | undefined;

function loadValidators() {
  const schemaRoot = new URL("../../protocol/remote/v1/", import.meta.url);
  const ajv = new Ajv2020({ ownProperties: true, logger: false });

  function addSchema(path: string): string {
    const schema = JSON.parse(readFileSync(new URL(path, schemaRoot), "utf8"));
    ajv.addSchema(schema);
    return schema.$id;
  }

  addSchema("common.schema.json");
  const conversationSchema = addSchema("methods/conversation.schema.json");
  const runSchema = addSchema("methods/run.schema.json");
  const decisionSchema = addSchema("methods/decision.schema.json");
  const briefSchema = addSchema("methods/brief.schema.json");
  const butlerSchema = addSchema("methods/butler.schema.json");
  const scheduledSendSchema = addSchema("methods/scheduledSend.schema.json");
  return {
    "conversation.create": ajv.compile({ $ref: `${conversationSchema}#/$defs/conversation.create.params` }),
    "conversation.setModel": ajv.compile({ $ref: `${conversationSchema}#/$defs/conversation.setModel.params` }),
    "conversation.send": ajv.compile({ $ref: `${conversationSchema}#/$defs/conversation.send.params` }),
    "conversation.markRead": ajv.compile({ $ref: `${conversationSchema}#/$defs/conversation.markRead.params` }),
    "run.stop": ajv.compile({ $ref: `${runSchema}#/$defs/run.stop.params` }),
    "permission.respond": ajv.compile({ $ref: `${decisionSchema}#/$defs/permission.respond.params` }),
    "authentication.respond": ajv.compile({ $ref: `${decisionSchema}#/$defs/authentication.respond.params` }),
    "brief.generate": ajv.compile({ $ref: `${briefSchema}#/$defs/brief.generate.params` }),
    "butler.session.ensure": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.session.ensure.params` }),
    "butler.inbox.resolve": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.inbox.resolve.params` }),
    "butler.dispatch.cancel": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.dispatch.cancel.params` }),
    "butler.worktree.apply": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.worktree.apply.params` }),
    "butler.worktree.cleanup": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.worktree.cleanup.params` }),
    "butler.memory.upsert": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.memory.upsert.params` }),
    "butler.memory.delete": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.memory.delete.params` }),
    "butler.settings.set": ajv.compile({ $ref: `${butlerSchema}#/$defs/butler.settings.set.params` }),
    "scheduledSend.set": ajv.compile({ $ref: `${scheduledSendSchema}#/$defs/scheduledSend.set.params` }),
    "scheduledSend.cancel": ajv.compile({ $ref: `${scheduledSendSchema}#/$defs/scheduledSend.cancel.params` }),
    "scheduledSend.sendNow": ajv.compile({ $ref: `${scheduledSendSchema}#/$defs/scheduledSend.sendNow.params` })
  };
}

export function validateTurnWriteParams(method: TurnWriteMethod, params: unknown): boolean {
  validators ??= loadValidators();
  return validators[method](params);
}
