export const money = (n: number): string =>
  n >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`;

export function minutes(m: number): string {
  if (m < 60) return `${Math.round(m)}m`;
  const h = Math.floor(m / 60);
  const rest = Math.round(m % 60);
  if (h < 24) return rest ? `${h}h ${rest}m` : `${h}h`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "2h ago" for the past, "in 22h" for the future */
export function relative(at: number, now: number): string {
  const d = at - now;
  const m = Math.round(Math.abs(d) / 60_000);
  const text = m < 1 ? "now" : minutes(m);
  if (text === "now") return "just now";
  return d < 0 ? `${text} ago` : `in ${text}`;
}

export const clock = (at: number): string =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
