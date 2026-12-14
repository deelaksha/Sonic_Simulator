/** Remove passwords, keys and community strings before a report leaves the browser or server. */
const SECRET =
  /\b((?:auth-|priv-|bind-|server-)?(?:password|passwd|passphrase|passkey|secret|community|auth-key|authentication-key|encryption-key|key-string|pre-shared-key|psk|md5|sha|aes|des)(?:\s*[:=]\s*|\s+)(?:(?:encrypted|sha|md5|aes|aes-128|des|[0-9])\s+)*)("[^"]*"|\S+)/gi;
/** `tacacs-server … key X`, `radius-server … key X`, `ntp authentication-key 1 md5 X`. */
const SERVER_KEY = /(\bkey(?:\s*[:=]\s*|\s+)(?:encrypted\s+)?)(\S+)/gi;
/** Net-SNMP style flags: -c community, -A / -X pass phrases. */
const SNMP_FLAG = /(\s-[cAX]\s*)(\S+)/g;

export function redactText(s: string): string {
  let t = s.replace(SECRET, "$1<hidden>");
  t = t.replace(/(\bsshpass\s+-p\s*)(\S+)/g, "$1<hidden>");
  if (/\b(tacacs|radius|ldap|tac_plus|freeradius)/i.test(t)) t = t.replace(SERVER_KEY, "$1<hidden>");
  return /\bsnmp/.test(t) ? t.replace(SNMP_FLAG, "$1<hidden>") : t;
}

export function redact<T>(value: T): T {
  if (typeof value === "string") return value.split("\n").map(redactText).join("\n") as T;
  if (Array.isArray(value)) return value.map(redact) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)])) as T;
  return value;
}
