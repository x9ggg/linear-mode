import { createHerdrTransportWithRunner } from "./internal/herdr-driver.ts";
import type { HerdrPatmatTransport } from "./types.ts";

export interface HerdrPatmatTransportOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultTimeoutMs?: number;
}

export function createHerdrPatmatTransport(
  options: HerdrPatmatTransportOptions = {},
): HerdrPatmatTransport {
  return createHerdrTransportWithRunner(options);
}
