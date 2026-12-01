import { ContractError } from "../types.js";

export function validateWorkspaceId(value: string, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(value) || value === "." || value === "..") {
    throw new ContractError(`Invalid ${label}. Expected 1–64 letters, digits, dots, underscores or hyphens.`);
  }
  return value;
}
