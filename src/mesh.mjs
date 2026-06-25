// The mesh: the eight cross-agent coordination verbs (register, roster, claim,
// release, claims, post, inbox, read) plus gc. A standalone port of the hub
// daemon core with full behavioral parity. An injectable clock makes
// lease/liveness deterministic in tests.

import { Store } from "./state.mjs";
import { ulid } from "./ulid.mjs";

export const DEFAULT_TTL_SECONDS = 60;
export const STALE_GRACE_SECONDS = 30;
export const DEFAULT_LEASE_SECONDS = 120;
export const ZERO_CURSOR = "00000000000000000000000000";

// RFC3339 UTC at second precision, e.g. `2026-06-14T12:00:00Z` (no millis).
export function isoFromUnix(unixSeconds) {
  return new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class MeshError extends Error {}

export class Mesh {
  // clock returns Unix seconds; defaults to the system clock.
  constructor(dir, clock = () => Math.floor(Date.now() / 1000)) {
    this.store = new Store(dir);
    this.now = clock;
  }

  // --- awareness: register / roster -----------------------------------------

  register(req) {
    requireFields(req, ["agent_id", "branch", "prompt_ptr"]);
    const now = this.now();
    const ttl = Math.max(1, optInt(req, "ttl_seconds") ?? DEFAULT_TTL_SECONDS);
    const agentId = strField(req, "agent_id");
    const branch = strField(req, "branch");
    const promptPtr = strField(req, "prompt_ptr");
    const role = optStr(req, "role");

    return this.store.txn((state) => {
      let registeredAt = now;
      let epoch = 1;
      const prev = state.roster[agentId];
      if (prev) {
        registeredAt = prev.registered_at;
        const wasDead = livenessAt(prev.expires_at, now) === "dead";
        epoch = wasDead ? prev.epoch + 1 : prev.epoch;
      }
      const rec = {
        agent_id: agentId,
        branch,
        prompt_ptr: promptPtr,
        role: role ?? null,
        registered_at: registeredAt,
        last_seen: now,
        expires_at: now + ttl,
        epoch,
      };
      state.roster[agentId] = rec;
      return [
        true,
        {
          agent_id: rec.agent_id,
          registered_at: isoFromUnix(rec.registered_at),
          expires_at: isoFromUnix(rec.expires_at),
          epoch: rec.epoch,
        },
      ];
    });
  }

  roster(req) {
    requireFields(req, ["agent_id"]);
    const now = this.now();
    const includeStale = req.include_stale === true;

    return this.store.txn((state) => {
      const changed = sweep(state, now);
      const held = heldClaimsIndex(state, now);
      const agents = [];
      for (const id of Object.keys(state.roster).sort()) {
        const rec = state.roster[id];
        const liveness = livenessAt(rec.expires_at, now);
        if (liveness === "dead" && !includeStale) continue;
        const claims = (held[rec.agent_id] ?? []).slice().sort();
        const entry = {
          agent_id: rec.agent_id,
          branch: rec.branch,
          prompt_ptr: rec.prompt_ptr,
          liveness,
          last_seen: isoFromUnix(rec.last_seen),
          expires_at: isoFromUnix(rec.expires_at),
          held_claims: claims,
        };
        if (rec.role != null) entry.role = rec.role;
        agents.push(entry);
      }
      agents.sort((a, b) => cmp(a.agent_id, b.agent_id));
      return [changed, { agents }];
    });
  }

  // --- claims: claim / release / claims -------------------------------------

  claim(req) {
    const agentId = optStr(req, "agent_id") ?? "";
    const resource = optStr(req, "resource") ?? "";
    if (!agentId || !resource) {
      throw new MeshError("agent_id and resource are required");
    }
    const now = this.now();
    const mode = optStr(req, "mode") ?? "exclusive";
    const lease = Math.max(1, optInt(req, "lease_seconds") ?? DEFAULT_LEASE_SECONDS);
    const wait = optStr(req, "wait") ?? "no_wait";
    const note = optStr(req, "note");

    return this.store.txn((state) => {
      let rec = state.claims[resource];
      delete state.claims[resource];
      if (!rec) {
        rec = {
          resource,
          mode,
          holders: [],
          queue: [],
          fence: state.fence_floor[resource] ?? 0,
        };
      }
      reapRecord(state.roster, rec, now);

      // Idempotent renewal by the current holder.
      const holder = rec.holders.find((h) => h.agent_id === agentId);
      if (holder) {
        holder.lease_expires_at = now + lease;
        if (note != null) holder.note = note;
        state.claims[resource] = rec;
        return [
          true,
          {
            status: "granted",
            resource,
            claim_id: holder.claim_id,
            holder: agentId,
            lease_expires_at: isoFromUnix(holder.lease_expires_at),
            fence: rec.fence,
          },
        ];
      }

      if (grantable(rec, mode)) {
        const claimId = ulid();
        rec.mode = mode;
        rec.fence += 1;
        rec.holders.push({
          agent_id: agentId,
          claim_id: claimId,
          lease_expires_at: now + lease,
          note: note ?? null,
        });
        state.events.push({
          resource,
          event: "grant",
          agent_id: agentId,
          fence: rec.fence,
          at: isoFromUnix(now),
        });
        state.claims[resource] = rec;
        return [
          true,
          {
            status: "granted",
            resource,
            claim_id: claimId,
            holder: agentId,
            lease_expires_at: isoFromUnix(now + lease),
            fence: rec.fence,
          },
        ];
      }

      // Held by someone else: queue or deny.
      const currentHolder = rec.holders[0]?.agent_id ?? null;
      if (wait === "queue") {
        const claimId = ulid();
        rec.queue.push({
          agent_id: agentId,
          claim_id: claimId,
          mode,
          lease_seconds: lease,
          note: note ?? null,
        });
        const value = {
          status: "queued",
          resource,
          claim_id: claimId,
          queue_position: rec.queue.length,
          fence: rec.fence,
        };
        if (currentHolder) value.holder = currentHolder;
        state.claims[resource] = rec;
        return [true, value];
      }
      // no_wait: persist any reaping, grant nothing.
      const value = { status: "denied", resource, claim_id: "", fence: rec.fence };
      if (currentHolder) value.holder = currentHolder;
      state.claims[resource] = rec;
      return [true, value];
    });
  }

  release(req) {
    requireFields(req, ["agent_id", "claim_id", "resource"]);
    const now = this.now();
    const agentId = strField(req, "agent_id");
    const claimId = strField(req, "claim_id");
    const resource = strField(req, "resource");

    return this.store.txn((state) => {
      const rec = state.claims[resource];
      if (!rec) return [false, { status: "unknown" }];
      delete state.claims[resource];

      const hi = rec.holders.findIndex(
        (h) => h.agent_id === agentId && h.claim_id === claimId
      );
      const qi = rec.queue.findIndex(
        (t) => t.agent_id === agentId && t.claim_id === claimId
      );

      if (hi === -1 && qi === -1) {
        const known =
          rec.holders.some((h) => h.claim_id === claimId) ||
          rec.queue.some((t) => t.claim_id === claimId);
        state.claims[resource] = rec;
        return [false, { status: known ? "not_holder" : "unknown" }];
      }

      if (qi !== -1) {
        rec.queue.splice(qi, 1); // cancel queued ticket, no promotion
        state.claims[resource] = rec;
        return [true, { status: "released", fence: rec.fence }];
      }

      rec.holders.splice(hi, 1);
      state.events.push({
        resource,
        event: "release",
        agent_id: agentId,
        fence: rec.fence,
        at: isoFromUnix(now),
      });
      const promoted = promoteQueue(rec, now);
      if (promoted) {
        state.events.push({
          resource,
          event: "promote",
          agent_id: promoted,
          fence: rec.fence,
          at: isoFromUnix(now),
        });
      }
      const fence = rec.fence;
      persistOrDelete(state, resource, rec);
      const value = { status: "released", fence };
      if (promoted) value.next_holder = promoted;
      return [true, value];
    });
  }

  claims(req) {
    requireFields(req, ["agent_id"]);
    const now = this.now();
    const filter = optStr(req, "resource");

    return this.store.txn((state) => {
      const changed = sweep(state, now);
      const out = [];
      for (const rec of Object.values(state.claims)) {
        if (rec.holders.length === 0) continue;
        if (filter != null && rec.resource !== filter) continue;
        out.push(claimView(rec));
      }
      out.sort((a, b) => cmp(a.resource, b.resource));
      return [changed, { claims: out }];
    });
  }

  // --- messaging: post / inbox / read ---------------------------------------

  post(req) {
    const agentId = optStr(req, "agent_id") ?? "";
    const to = optStr(req, "to") ?? "";
    const body = optStr(req, "body") ?? "";
    if (!agentId || !to || !body) {
      throw new MeshError("agent_id, to, and body are required");
    }
    const now = this.now();
    const messageId = ulid();
    const subject = optStr(req, "subject");
    const replyTo = optStr(req, "reply_to");
    const ttl = optInt(req, "ttl_seconds");
    const expiresUnix = ttl != null ? now + Math.max(1, ttl) : null;

    return this.store.txn((state) => {
      state.messages[messageId] = {
        message_id: messageId,
        from: agentId,
        to,
        subject: subject ?? null,
        body,
        reply_to: replyTo ?? null,
        posted_at: now,
        expires_at: expiresUnix,
      };
      state.log.push({
        message_id: messageId,
        sender: agentId,
        recipient: to,
        posted_at: isoFromUnix(now),
        expires_unix: expiresUnix,
      });
      let fanout;
      if (to === "*") fanout = Object.keys(state.roster).length;
      else if (to.startsWith("topic:")) fanout = 0;
      else fanout = 1;
      return [
        true,
        { message_id: messageId, posted_at: isoFromUnix(now), fanout },
      ];
    });
  }

  inbox(req) {
    requireFields(req, ["agent_id"]);
    const now = this.now();
    const agentId = strField(req, "agent_id");
    const limit = clamp(optInt(req, "limit") ?? 100, 1, 1000);
    const topics = strArray(req, "topics");
    const since = optStr(req, "since");

    return this.store.txn((state) => {
      const liveCursor = state.cursors[agentId] ?? ZERO_CURSOR;
      const cursor = since ?? liveCursor;
      const pending = pendingAfter(state, agentId, cursor, topics, now);
      const messages = [];
      for (const id of pending.slice(0, limit)) {
        const m = state.messages[id];
        if (m) messages.push(toInboxMessage(m));
      }
      const unread = Math.max(0, pending.length - messages.length);
      return [false, { messages, cursor: liveCursor, unread }];
    });
  }

  read(req) {
    requireFields(req, ["agent_id", "up_to"]);
    const now = this.now();
    const agentId = strField(req, "agent_id");
    const upTo = strField(req, "up_to");

    return this.store.txn((state) => {
      const current = state.cursors[agentId] ?? ZERO_CURSOR;
      const newCursor = upTo > current ? upTo : current;
      state.cursors[agentId] = newCursor;
      const remaining = pendingAfter(state, agentId, newCursor, [], now).length;
      return [true, { cursor: newCursor, remaining }];
    });
  }

  // --- maintenance: gc ------------------------------------------------------

  // Drop TTL-expired messages and sweep dead claims. Returns reclaimed count.
  gc() {
    const now = this.now();
    return this.store.txn((state) => {
      sweep(state, now);
      let reclaimed = 0;
      const kept = [];
      for (const row of state.log) {
        const expired = row.expires_unix != null && row.expires_unix <= now;
        if (expired) {
          delete state.messages[row.message_id];
          reclaimed += 1;
        } else {
          kept.push(row);
        }
      }
      state.log = kept;
      return [true, { reclaimed }];
    });
  }
}

// --- pure helpers ----------------------------------------------------------

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function requireFields(req, fields) {
  for (const f of fields) {
    const v = req?.[f];
    const missing = v == null || (typeof v === "string" && v === "");
    if (missing) throw new MeshError(`${fields.join(", ")} are required`);
  }
}

function strField(req, key) {
  const v = req?.[key];
  return typeof v === "string" ? v : "";
}

function optStr(req, key) {
  const v = req?.[key];
  return typeof v === "string" ? v : undefined;
}

function optInt(req, key) {
  const v = req?.[key];
  return Number.isInteger(v) ? v : undefined;
}

function strArray(req, key) {
  const v = req?.[key];
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function livenessAt(expiresAt, now) {
  if (now <= expiresAt) return "alive";
  if (now <= expiresAt + STALE_GRACE_SECONDS) return "stale";
  return "dead";
}

function agentIsDead(roster, agentId, now) {
  const rec = roster[agentId];
  return rec ? livenessAt(rec.expires_at, now) === "dead" : false;
}

function grantable(rec, mode) {
  if (rec.holders.length === 0) return true;
  return rec.mode === "shared" && mode === "shared";
}

function holderFromTicket(ticket, now) {
  return {
    agent_id: ticket.agent_id,
    claim_id: ticket.claim_id,
    lease_expires_at: now + ticket.lease_seconds,
    note: ticket.note ?? null,
  };
}

function promoteQueue(rec, now) {
  if (rec.holders.length !== 0 || rec.queue.length === 0) return null;
  const ticket = rec.queue.shift();
  rec.mode = ticket.mode;
  rec.fence += 1;
  const first = ticket.agent_id;
  rec.holders.push(holderFromTicket(ticket, now));
  if (rec.mode === "shared") {
    while (rec.queue[0] && rec.queue[0].mode === "shared") {
      rec.holders.push(holderFromTicket(rec.queue.shift(), now));
    }
  }
  return first;
}

// Reap one record in place: drop expired/dead holders and dead-agent queue
// tickets, then promote a waiter if the resource went free.
function reapRecord(roster, rec, now) {
  const beforeH = rec.holders.length;
  const beforeQ = rec.queue.length;
  rec.holders = rec.holders.filter(
    (h) => h.lease_expires_at > now && !agentIsDead(roster, h.agent_id, now)
  );
  rec.queue = rec.queue.filter((t) => !agentIsDead(roster, t.agent_id, now));
  let changed = rec.holders.length !== beforeH || rec.queue.length !== beforeQ;
  if (rec.holders.length === 0 && rec.queue.length !== 0 && promoteQueue(rec, now)) {
    changed = true;
  }
  return changed;
}

// Sweep every claim record; delete fully idle ones (stamping the fence floor).
function sweep(state, now) {
  let changed = false;
  for (const resource of Object.keys(state.claims)) {
    const rec = state.claims[resource];
    delete state.claims[resource];
    if (reapRecord(state.roster, rec, now)) {
      changed = true;
      persistOrDelete(state, resource, rec);
    } else {
      state.claims[resource] = rec;
    }
  }
  return changed;
}

function persistOrDelete(state, resource, rec) {
  if (rec.holders.length === 0 && rec.queue.length === 0) {
    state.fence_floor[resource] = rec.fence;
    delete state.claims[resource];
  } else {
    state.claims[resource] = rec;
  }
}

function heldClaimsIndex(state, now) {
  const index = {};
  for (const rec of Object.values(state.claims)) {
    for (const h of rec.holders) {
      if (h.lease_expires_at > now) {
        (index[h.agent_id] ??= []).push(rec.resource);
      }
    }
  }
  return index;
}

function claimView(rec) {
  const holders = rec.holders.map((h) => h.agent_id);
  const claimId = rec.holders[0]?.claim_id ?? "";
  const minLease =
    rec.holders.length > 0
      ? Math.min(...rec.holders.map((h) => h.lease_expires_at))
      : 0;
  const queue = rec.queue.map((t, i) => ({
    agent_id: t.agent_id,
    claim_id: t.claim_id,
    position: i + 1,
  }));
  const view = {
    resource: rec.resource,
    mode: rec.mode,
    holder: holders,
    claim_id: claimId,
    fence: rec.fence,
    lease_expires_at: isoFromUnix(minLease),
    queue,
  };
  const note = rec.holders[0]?.note;
  if (note != null) view.note = note;
  return view;
}

function addressedTo(recipient, agentId, topics) {
  if (recipient === agentId || recipient === "*") return true;
  if (recipient.startsWith("topic:")) {
    const name = recipient.slice("topic:".length);
    return topics.some((t) => (t.startsWith("topic:") ? t.slice("topic:".length) : t) === name);
  }
  return false;
}

// Ordered message_ids addressed to `agentId`, id strictly above `cursor`, unexpired.
function pendingAfter(state, agentId, cursor, topics, now) {
  return state.log
    .filter((row) => row.message_id > cursor)
    .filter((row) => !(row.expires_unix != null && row.expires_unix <= now))
    .filter((row) => addressedTo(row.recipient, agentId, topics))
    .sort((a, b) => cmp(a.message_id, b.message_id))
    .map((r) => r.message_id);
}

function toInboxMessage(rec) {
  const m = {
    message_id: rec.message_id,
    from: rec.from,
    to: rec.to,
    body: rec.body,
    posted_at: isoFromUnix(rec.posted_at),
  };
  if (rec.subject != null) m.subject = rec.subject;
  if (rec.reply_to != null) m.reply_to = rec.reply_to;
  return m;
}
