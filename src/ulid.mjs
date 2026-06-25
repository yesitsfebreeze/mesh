// Monotonic ULID generation — Crockford base32, uppercase, 26 chars.
// 48-bit time (10 chars) + 80-bit randomness (16 chars). Within a single
// millisecond the random component is incremented so the total order never
// ties — the message cursor relies on strictly increasing ids.

import { randomBytes } from "node:crypto";

const ENC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

let lastTime = -1;
let lastRand = null; // 16 ints in [0,31]

function freshRand() {
  return Array.from(randomBytes(16), (b) => b & 0x1f);
}

function encodeTime(ms) {
  let out = "";
  for (let i = 0; i < 10; i++) {
    out = ENC[ms % 32] + out;
    ms = Math.floor(ms / 32);
  }
  return out;
}

function bump(rand) {
  const out = rand.slice();
  for (let i = 15; i >= 0; i--) {
    if (out[i] < 31) {
      out[i] += 1;
      return out;
    }
    out[i] = 0;
  }
  return null; // overflow within the millisecond
}

export function ulid(now = Date.now()) {
  if (now <= lastTime && lastRand) {
    const inc = bump(lastRand);
    if (inc) {
      lastRand = inc;
      return encodeTime(lastTime) + inc.map((x) => ENC[x]).join("");
    }
    // 80-bit overflow in one ms — extremely unlikely; advance the clock.
    lastTime += 1;
    lastRand = freshRand();
    return encodeTime(lastTime) + lastRand.map((x) => ENC[x]).join("");
  }
  lastTime = now;
  lastRand = freshRand();
  return encodeTime(now) + lastRand.map((x) => ENC[x]).join("");
}
