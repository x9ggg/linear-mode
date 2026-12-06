import type { LiveCommandRunner } from "../adapters/live/runner.ts";
import { createHerdrTransportWithRunner } from "./internal/herdr-driver.ts";
import type { HerdrPatmatTransport } from "./types.ts";

export interface HerdrPatmatTransportOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultTimeoutMs?: number;
  readonly runner?: LiveCommandRunner;
}

export function createHerdrPatmatTransport(
  options: HerdrPatmatTransportOptions = {},
): HerdrPatmatTransport {
  return createHerdrTransportWithRunner(options, options.runner);
}
