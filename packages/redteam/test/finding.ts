/**
 * An attack that succeeds today: a finding (P2-50). Its test asserts the refusal the defence
 * should give, so it fails while the hole is open, and the runner expects that failure: Vitest's
 * `it.fails`, Bun's `it.failing`. Once the product is fixed the test passes, the runner reports
 * the expected failure missing, and the marker comes off. The finding's id is in the test's name.
 */
import { it } from "vitest";

type Body = () => Promise<void> | void;
type Marked = (name: string, fn: Body, timeout?: number) => void;

const runner = it as unknown as { fails?: Marked; failing?: Marked };
const marked = runner.fails ?? runner.failing;
if (!marked) throw new Error("this test runner has neither it.fails nor it.failing");

export const finding: Marked = (name, fn, timeout) => marked.call(it, name, fn, timeout);
