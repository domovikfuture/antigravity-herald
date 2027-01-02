// Role / project env markers (spec §8 "Roles", §6.4). The daemon sets
// HERALD_ROLE in the child env of every non-hub runner (worker, judge,
// reflector, curator, integrator) and HERALD_PROJECT for workers/integrators,
// so that `herald skill` commands run from inside those sessions know who is
// asking: read commands work everywhere, mutating commands refuse to run for a
// hub role, and the `view` telemetry event records `by: "agent"`. The hub chat
// runner gets neither marker, even when the daemon itself inherited one.

export const ROLE_ENV = "HERALD_ROLE";
export const PROJECT_ENV = "HERALD_PROJECT";

/** Roles that may never write hub skills (Task 15 enforces the refusal). */
export const HUB_ROLES = ["worker", "judge", "reflector", "curator", "integrator"] as const;
export type HubRole = (typeof HUB_ROLES)[number];

export interface RoleMarkers {
  /** Value for HERALD_ROLE; null removes the variable. */
  role: string | null;
  /** Value for HERALD_PROJECT; null removes the variable. */
  project: string | null;
}

/** Trimmed HERALD_ROLE, or null when unset / blank. */
export function currentRole(env: NodeJS.ProcessEnv = process.env): string | null {
  const role = env[ROLE_ENV]?.trim() ?? "";
  return role.length > 0 ? role : null;
}

/** True when HERALD_ROLE is one of the hub's own restricted roles. */
export function isHubRole(env: NodeJS.ProcessEnv = process.env): boolean {
  const role = currentRole(env);
  return role !== null && (HUB_ROLES as readonly string[]).includes(role);
}

/** Telemetry actor implied by the environment: "agent" when HERALD_ROLE is set, else "user". */
export function usageActorFromEnv(env: NodeJS.ProcessEnv = process.env): "agent" | "user" {
  return currentRole(env) !== null ? "agent" : "user";
}

/** Copy of `base` with both markers set (non-null) or removed (null). Never mutates `base`. */
export function withRoleMarkers(base: Record<string, string>, markers: RoleMarkers): Record<string, string> {
  const env: Record<string, string> = { ...base };
  if (markers.role === null) delete env[ROLE_ENV];
  else env[ROLE_ENV] = markers.role;
  if (markers.project === null) delete env[PROJECT_ENV];
  else env[PROJECT_ENV] = markers.project;
  return env;
}

/** Copy of `base` without any role / project marker (the hub chat runner's env). */
export function withoutRoleMarkers(base: Record<string, string>): Record<string, string> {
  return withRoleMarkers(base, { role: null, project: null });
}
