/**
 * Checks firestore.rules in the Firestore emulator (needs Java), never against a real project:
 *   npm i --no-save firebase-tools @firebase/rules-unit-testing
 *   npx firebase emulators:exec --project demo-sonic --only firestore "node scripts/test-firestore-rules.mjs"
 */
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, deleteDoc, getDocs, collection } from "firebase/firestore";
import { readFileSync } from "node:fs";
const env = await initializeTestEnvironment({ projectId: "demo-sonic", firestore: { host: "127.0.0.1", port: 8080, rules: readFileSync("firestore.rules", "utf8") } });
const [a, b, none] = [env.authenticatedContext("alice").firestore(), env.authenticatedContext("bob").firestore(), env.unauthenticatedContext().firestore()];
const D = (db, id) => doc(db, "sonic_sessions", id);
const lab = (id, o = {}) => ({ id, name: "lab", ...o });
let n = 0, bad = 0;
const t = async (what, p) => { n++; try { await p; console.log("ok  ", what); } catch (e) { bad++; console.log("FAIL", what, e.message.slice(0, 200)); } };
const seed = (id, o) => env.withSecurityRulesDisabled((c) => setDoc(D(c.firestore(), id), lab(id, o)));
await seed("session_old", {});
await t("owner creates", assertSucceeds(setDoc(D(a, "session_p"), lab("session_p", { owner: "alice", shared: false }))));
await t("owner reads", assertSucceeds(getDoc(D(a, "session_p"))));
await t("other cannot read private", assertFails(getDoc(D(b, "session_p"))));
await t("nobody signed in cannot read private", assertFails(getDoc(D(none, "session_p"))));
await t("other cannot write", assertFails(setDoc(D(b, "session_p"), lab("session_p", { owner: "bob", shared: true }))));
await t("other cannot strip the owner", assertFails(setDoc(D(b, "session_p"), lab("session_p"))));
await t("other cannot delete", assertFails(deleteDoc(D(b, "session_p"))));
await t("owner cannot give the lab away by mistake", assertFails(setDoc(D(a, "session_p"), lab("session_p"))));
await t("owner shares", assertSucceeds(setDoc(D(a, "session_p"), lab("session_p", { owner: "alice", shared: true }))));
await t("anybody reads shared", assertSucceeds(getDoc(D(none, "session_p"))));
await t("other cannot write shared", assertFails(setDoc(D(b, "session_p"), lab("session_p", { owner: "bob", shared: true }))));
await t("other cannot delete shared", assertFails(deleteDoc(D(none, "session_p"))));
await t("cannot create in another name", assertFails(setDoc(D(b, "session_q"), lab("session_q", { owner: "alice" }))));
await t("cannot create without an account", assertFails(setDoc(D(none, "session_q"), lab("session_q", { shared: true }))));
await t("bad id refused", assertFails(setDoc(D(a, "x"), lab("x", { owner: "alice" }))));
await t("id must match", assertFails(setDoc(D(a, "session_r"), lab("session_z", { owner: "alice" }))));
await t("missing lab: not found, not refused", assertSucceeds(getDoc(D(none, "session_missing"))));
await t("old lab readable", assertSucceeds(getDoc(D(none, "session_old"))));
await t("old lab writable without owner", assertSucceeds(setDoc(D(b, "session_old"), lab("session_old", { shared: true }))));
await t("old lab can be claimed", assertSucceeds(setDoc(D(b, "session_old"), lab("session_old", { owner: "bob", shared: false }))));
await t("and is then private", assertFails(getDoc(D(a, "session_old"))));
await t("no listing", assertFails(getDocs(collection(a, "sonic_sessions"))));
await t("other collections closed", assertFails(getDoc(doc(a, "sonic_switch_configs", "x"))));
await t("owner deletes", assertSucceeds(deleteDoc(D(a, "session_p"))));
await env.cleanup();
console.log(`${n - bad}/${n}`);
process.exit(bad ? 1 : 0);
