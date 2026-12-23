import type { MiddlewareHandler } from "hono";

/**
 * For GET routes whose request itself starts something, like a QR sign-in. Hono runs the GET handler
 * for HEAD too and only drops the body: the sign-in would go on for minutes with nobody to scan the
 * code, hold one of the shared slots, and use up a single-use link.
 */
export const refuseHead: MiddlewareHandler = async (c, next) => {
  if (c.req.method === "HEAD") return c.body(null, 405, { Allow: "GET", "Cache-Control": "no-store" });
  return next();
};
