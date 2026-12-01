import z from "zod";

export const brightspaceTokenClaims = z
  .object({
    tenantid: z.string().uuid(),
    sub: z.string().regex(/^\d+$/),
    exp: z.number(),
  })
  .transform(({ tenantid, sub, exp }) => ({
    tenantId: tenantid,
    userId: sub,
    expiry: Temporal.Instant.fromEpochMilliseconds(exp * 1000),
  }));
