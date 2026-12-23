import { logUser } from "./logger.js";

/** Who made a request, as log attributes: the hashed user and the MCP client name. */
export type CallerLogFields = { userId?: string; client?: string };

export function callerLogFields(caller: { userId?: string; clientName?: string } | null): CallerLogFields {
  return {
    ...(caller?.userId !== undefined && { userId: logUser(caller.userId) }),
    ...(caller?.clientName !== undefined && { client: caller.clientName }),
  };
}
