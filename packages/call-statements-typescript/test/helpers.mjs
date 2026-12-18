// Shared by the tests: a server's observer key as a client gets it, through the published JWK Set.
import { jwkSet, keySetFromJwks, toJwk } from "../src/keys.mjs";

/** The key set a client would read from the server's JWK Set: the key published, then read back, observer role only. */
export function observerKeys(observerKey, validity) {
  const keys = keySetFromJwks(JSON.parse(JSON.stringify(jwkSet(toJwk(observerKey, validity)))));
  return Object.fromEntries(Object.entries(keys).map(([kid, k]) => [kid, { ...k, roles: ["observer"] }]));
}
