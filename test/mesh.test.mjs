import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mesh, isoFromUnix } from "../src/mesh.mjs";

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), "mesh-test-"));
  let clock = 1_000_000;
  const mesh = new Mesh(join(tmp, ".mesh"), () => clock);
  return {
    mesh,
    tmp,
    advance: (s) => (clock += s),
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

test("register / roster liveness state machine", () => {
  const f = fixture();
  try {
    const r = f.mesh.register({ agent_id: "a", branch: "gitfs/a", prompt_ptr: "p", ttl_seconds: 60 });
    assert.equal(r.epoch, 1);
    assert.equal(f.mesh.roster({ agent_id: "a" }).agents[0].liveness, "alive");

    f.advance(75); // past ttl into grace
    assert.equal(f.mesh.roster({ agent_id: "a", include_stale: true }).agents[0].liveness, "stale");

    f.advance(30); // past grace -> dead
    assert.equal(f.mesh.roster({ agent_id: "a" }).agents.length, 0, "dead hidden");
    assert.equal(f.mesh.roster({ agent_id: "a", include_stale: true }).agents[0].liveness, "dead");

    const r2 = f.mesh.register({ agent_id: "a", branch: "gitfs/a", prompt_ptr: "p" });
    assert.equal(r2.epoch, 2, "re-register after death bumps epoch");
  } finally {
    f.cleanup();
  }
});

test("exclusive grant / deny / queue / promote / fence", () => {
  const f = fixture();
  try {
    const g = f.mesh.claim({ agent_id: "a", resource: "R" });
    assert.equal(g.status, "granted");
    assert.equal(g.fence, 1);
    const d = f.mesh.claim({ agent_id: "b", resource: "R" });
    assert.equal(d.status, "denied");
    assert.equal(d.holder, "a");
    const q = f.mesh.claim({ agent_id: "c", resource: "R", wait: "queue" });
    assert.equal(q.status, "queued");
    assert.equal(q.queue_position, 1);
    const rel = f.mesh.release({ agent_id: "a", claim_id: g.claim_id, resource: "R" });
    assert.equal(rel.status, "released");
    assert.equal(rel.next_holder, "c");
    const view = f.mesh.claims({ agent_id: "x" });
    assert.deepEqual(view.claims[0].holder, ["c"]);
    assert.equal(view.claims[0].fence, 2);
  } finally {
    f.cleanup();
  }
});

test("idempotent renewal keeps claim_id and fence", () => {
  const f = fixture();
  try {
    const g = f.mesh.claim({ agent_id: "a", resource: "R", lease_seconds: 100 });
    f.advance(50);
    const g2 = f.mesh.claim({ agent_id: "a", resource: "R", lease_seconds: 100 });
    assert.equal(g2.claim_id, g.claim_id);
    assert.equal(g2.fence, g.fence);
  } finally {
    f.cleanup();
  }
});

test("shared co-holders, exclusive blocked", () => {
  const f = fixture();
  try {
    assert.equal(f.mesh.claim({ agent_id: "a", resource: "S", mode: "shared" }).status, "granted");
    assert.equal(f.mesh.claim({ agent_id: "b", resource: "S", mode: "shared" }).status, "granted");
    assert.equal(f.mesh.claim({ agent_id: "c", resource: "S", mode: "exclusive" }).status, "denied");
    const holders = f.mesh.claims({ agent_id: "x" }).claims[0].holder.slice().sort();
    assert.deepEqual(holders, ["a", "b"]);
  } finally {
    f.cleanup();
  }
});

test("lease expiry frees lock", () => {
  const f = fixture();
  try {
    const g = f.mesh.claim({ agent_id: "a", resource: "R", lease_seconds: 10 });
    f.advance(20);
    const g2 = f.mesh.claim({ agent_id: "b", resource: "R" });
    assert.equal(g2.status, "granted");
    assert.ok(g2.fence > g.fence);
  } finally {
    f.cleanup();
  }
});

test("dead agent claim self-heal", () => {
  const f = fixture();
  try {
    f.mesh.register({ agent_id: "a", branch: "gitfs/a", prompt_ptr: "p", ttl_seconds: 60 });
    f.mesh.claim({ agent_id: "a", resource: "R", lease_seconds: 10000 });
    f.advance(200); // a is dead (60 + 30 grace)
    assert.equal(f.mesh.claim({ agent_id: "b", resource: "R" }).status, "granted");
  } finally {
    f.cleanup();
  }
});

test("not_holder vs unknown on release", () => {
  const f = fixture();
  try {
    const g = f.mesh.claim({ agent_id: "a", resource: "R" });
    assert.equal(f.mesh.release({ agent_id: "b", claim_id: g.claim_id, resource: "R" }).status, "not_holder");
    assert.equal(f.mesh.release({ agent_id: "a", claim_id: "ZZZ", resource: "R" }).status, "unknown");
    assert.equal(f.mesh.release({ agent_id: "a", claim_id: "ZZZ", resource: "NOPE" }).status, "unknown");
  } finally {
    f.cleanup();
  }
});

test("post / inbox / read cursor advance", () => {
  const f = fixture();
  try {
    const p = f.mesh.post({ agent_id: "a", to: "b", body: "hi" });
    assert.equal(p.fanout, 1);
    assert.equal(f.mesh.inbox({ agent_id: "c" }).messages.length, 0, "privacy: c does not see a->b");
    const ib = f.mesh.inbox({ agent_id: "b" });
    assert.equal(ib.messages.length, 1);
    assert.equal(ib.messages[0].body, "hi");
    assert.equal(ib.unread, 0);
    f.mesh.read({ agent_id: "b", up_to: p.message_id });
    assert.equal(f.mesh.inbox({ agent_id: "b" }).messages.length, 0, "cursor consumes exactly once");
  } finally {
    f.cleanup();
  }
});

test("broadcast and topic addressing", () => {
  const f = fixture();
  try {
    f.mesh.register({ agent_id: "a", branch: "x", prompt_ptr: "p" });
    f.mesh.register({ agent_id: "b", branch: "x", prompt_ptr: "p" });
    const bc = f.mesh.post({ agent_id: "a", to: "*", body: "all" });
    assert.equal(bc.fanout, 2);
    assert.equal(f.mesh.inbox({ agent_id: "b" }).messages.length, 1);
    f.mesh.post({ agent_id: "a", to: "topic:build", body: "t" });
    const none = f.mesh.inbox({ agent_id: "b" }).messages.filter((m) => m.to === "topic:build");
    assert.equal(none.length, 0, "no topic without subscription");
    const sub = f.mesh.inbox({ agent_id: "b", topics: ["build"] }).messages.filter((m) => m.to === "topic:build");
    assert.equal(sub.length, 1, "topic delivered to subscriber");
  } finally {
    f.cleanup();
  }
});

test("gc reclaims expired messages", () => {
  const f = fixture();
  try {
    f.mesh.post({ agent_id: "a", to: "*", body: "early" });
    assert.equal(f.mesh.inbox({ agent_id: "late" }).messages.length, 1);
    f.mesh.post({ agent_id: "a", to: "late", body: "ttl", ttl_seconds: 10 });
    assert.equal(f.mesh.inbox({ agent_id: "late" }).messages.length, 2);
    f.advance(20);
    assert.equal(f.mesh.inbox({ agent_id: "late" }).messages.length, 1);
    assert.equal(f.mesh.gc().reclaimed, 1, "gc reclaims one expired message");
  } finally {
    f.cleanup();
  }
});

test("state persists across restart", () => {
  const f = fixture();
  try {
    const g = f.mesh.claim({ agent_id: "a", resource: "R" });
    const m2 = new Mesh(join(f.tmp, ".mesh"), () => 1_000_000);
    const v = m2.claims({ agent_id: "x" });
    assert.deepEqual(v.claims[0].holder, ["a"]);
    assert.equal(v.claims[0].claim_id, g.claim_id);
  } finally {
    f.cleanup();
  }
});

test("iso format has no millis", () => {
  assert.equal(isoFromUnix(1_760_000_000), "2025-10-09T08:53:20Z");
  assert.equal(isoFromUnix(0), "1970-01-01T00:00:00Z");
});
