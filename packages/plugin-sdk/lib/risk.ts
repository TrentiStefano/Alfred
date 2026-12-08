import { RiskLevelSchema } from "@alfred/protocol";

/** Declared consequence of running a Tool (see GLOSSARY.md: Risk level), least strict first. */
export const RISK_LEVELS = RiskLevelSchema.options;

export type RiskLevel = (typeof RISK_LEVELS)[number];

export function isRiskLevel(value: unknown): value is RiskLevel {
  return RiskLevelSchema.safeParse(value).success;
}

/** Every Tool that is not `read` must be parked as an Approval before it runs. */
export function requiresApproval(risk: RiskLevel): boolean {
  return risk !== "read";
}
