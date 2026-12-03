import { z } from "zod";
import { WIRE_AGENT_KINDS } from "./agent-catalog.js";

/** Agent identities on the shared wire. Publishing feature-gated kinds is the Host's responsibility. */
export const AgentKindSchema = z.enum(WIRE_AGENT_KINDS);
export type AgentKind = z.infer<typeof AgentKindSchema>;
