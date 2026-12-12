const crypto = require("crypto");
const express = require("express");

const router = express.Router();

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 30;
const MAX_TRACKED_IPS = 1000;
const ipHits = new Map();

/** Extract the client IP behind Render's reverse proxy without mutating global app settings. */
function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return String(forwarded[0]).split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

/** Simple bounded in-memory rate limiter scoped strictly to the health route. */
function healthRateLimit(req, res, next) {
  const now = Date.now();
  const ip = getClientIp(req);

  if (ipHits.size >= MAX_TRACKED_IPS) {
    for (const [key, entry] of ipHits.entries()) {
      if (now > entry.resetAt) {
        ipHits.delete(key);
      }
    }
    if (ipHits.size >= MAX_TRACKED_IPS) {
      ipHits.clear();
    }
  }

  const record = ipHits.get(ip);
  if (!record || now > record.resetAt) {
    ipHits.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return next();
  }

  if (record.count >= RATE_LIMIT_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
    res.set("Retry-After", String(retryAfterSec));
    return res.status(429).json({ error: "Too many requests" });
  }

  record.count += 1;
  return next();
}

/** Constant-time token check when HEALTH_CHECK_TOKEN is configured. */
function verifyHealthToken(req, res, next) {
  const expectedToken = (process.env.HEALTH_CHECK_TOKEN || "").trim();
  if (!expectedToken) {
    return next();
  }

  const providedToken = req.get("x-health-token");
  if (typeof providedToken !== "string" || !providedToken) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const expectedDigest = crypto.createHash("sha256").update(expectedToken).digest();
  const providedDigest = crypto.createHash("sha256").update(providedToken).digest();

  if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  return next();
}

router.get("/", healthRateLimit, verifyHealthToken, (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.status(200).json({ status: "ok" });
});

module.exports = router;
