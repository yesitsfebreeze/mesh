// The mesh tool surface: the eight coordination verbs plus gc, with the exact
// schemas the hub daemon exposes. Each maps 1:1 to a method on `Mesh`.

export const TOOLS = [
  {
    name: "register",
    description: "Announce presence and refresh liveness (heartbeat).",
    inputSchema: {
      type: "object",
      required: ["agent_id", "branch", "prompt_ptr"],
      properties: {
        agent_id: { type: "string" },
        branch: { type: "string" },
        prompt_ptr: { type: "string" },
        role: { type: "string" },
        ttl_seconds: { type: "integer" },
      },
    },
  },
  {
    name: "roster",
    description: "List known agents and their liveness.",
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
        include_stale: { type: "boolean" },
      },
    },
  },
  {
    name: "claim",
    description: "Atomically acquire (or queue for) a resource lock.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "resource"],
      properties: {
        agent_id: { type: "string" },
        resource: { type: "string" },
        mode: { type: "string", enum: ["exclusive", "shared"] },
        lease_seconds: { type: "integer" },
        wait: { type: "string", enum: ["no_wait", "queue"] },
        note: { type: "string" },
      },
    },
  },
  {
    name: "release",
    description: "Relinquish a held claim or cancel a queued ticket.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "claim_id", "resource"],
      properties: {
        agent_id: { type: "string" },
        claim_id: { type: "string" },
        resource: { type: "string" },
      },
    },
  },
  {
    name: "claims",
    description: "Inspect current locks and queues.",
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
        resource: { type: "string" },
      },
    },
  },
  {
    name: "post",
    description: "Send a durable message (agent_id, * broadcast, or topic:<name>).",
    inputSchema: {
      type: "object",
      required: ["agent_id", "to", "body"],
      properties: {
        agent_id: { type: "string" },
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        reply_to: { type: "string" },
        ttl_seconds: { type: "integer" },
      },
    },
  },
  {
    name: "inbox",
    description: "Peek pending messages without advancing the cursor.",
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
        since: { type: "string" },
        topics: { type: "array", items: { type: "string" } },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "read",
    description: "Advance the read cursor (acknowledge consumption).",
    inputSchema: {
      type: "object",
      required: ["agent_id", "up_to"],
      properties: {
        agent_id: { type: "string" },
        up_to: { type: "string" },
      },
    },
  },
  {
    name: "gc",
    description: "Drop TTL-expired messages and sweep dead claims; returns reclaimed count.",
    inputSchema: { type: "object", properties: {} },
  },
];

export const VERBS = TOOLS.map((t) => t.name);
