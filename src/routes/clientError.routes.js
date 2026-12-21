import express, { Router } from "express";
import { verifyAdminJWT, requirePermission } from "../middlewares/adminAuth.middleware.js";
import { clientErrorRateLimit } from "../middlewares/rateLimiter.middleware.js";
import { reportClientError, listClientErrors } from "../controllers/clientError.controllers.js";

// Website error reports (device audit, 21 Dec 2026).
const router = Router();

// From the website, signed in or not.
// The website sends text/plain (no CORS pre-check); small bodies only.
router.post("/", express.text({ type: "text/plain", limit: "16kb" }), clientErrorRateLimit, reportClientError);

// For admins who can see analytics.
router.get("/admin", verifyAdminJWT, requirePermission("viewAnalytics"), listClientErrors);

export default router;
