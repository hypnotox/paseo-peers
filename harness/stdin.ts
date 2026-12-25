export { isRecord } from "paseo-plugin-core";
export { readStdin } from "paseo-plugin-core/harness";

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
