import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import pool from "../../config/postgresql.js";
import redis from "../../config/redis.js";
import Claim from "../claims/claim.model.js";
import { enqueueClaim, getClaimQueue, retryClaimJob } from "../../integrations/bullmq/queue.js";
import authMiddleware from "../../middleware/authMiddleware.js";
import roleMiddleware from "../../middleware/roleMiddleware.js";

const router = Router();

const VALID_ROLES = new Set(["employee", "manager", "finance_manager", "admin"]);

function normalizeBackendRole(rawRole) {
  const val = String(rawRole || "").trim().toLowerCase();
  if (val === "system_admin" || val === "admin") return "admin";
  if (val === "finance_admin" || val === "finance_manager" || val === "finance") return "finance_manager";
  if (val === "manager") return "manager";
  if (val === "employee") return "employee";
  return null;
}

// Strictly enforce admin role for all /api/admin/* endpoints
router.use(authMiddleware, roleMiddleware("admin"));

router.get("/users", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize || "20", 10)));
    const offset = (page - 1) * pageSize;

    const conditions = [];
    const params = [];
    if (req.query.role) {
      const normalized = normalizeBackendRole(req.query.role);
      if (normalized) {
        params.push(normalized);
        conditions.push(`role = $${params.length}`);
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM users ${whereClause}`, params);
    const total = countRes.rows[0]?.total || 0;

    params.push(pageSize, offset);
    const rowsRes = await pool.query(
      `SELECT
         id,
         email,
         full_name AS name,
         employee_id AS "employeeId",
         department,
         role,
         is_active AS active,
         created_at AS "createdAt"
       FROM users
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return res.status(200).json({ items: rowsRes.rows, page, pageSize, total });
  } catch (error) {
    console.error("Admin getUsers error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to load users" });
  }
});

router.patch("/users/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const updates = [];
    const params = [];

    if (typeof req.body.role !== "undefined") {
      const normalized = normalizeBackendRole(req.body.role);
      if (!normalized || !VALID_ROLES.has(normalized)) {
        return res.status(400).json({
          success: false,
          message: "Invalid role. Allowed roles: employee, manager, finance_manager, admin."
        });
      }
      if (id === req.user.id && normalized !== "admin") {
        return res.status(400).json({
          success: false,
          message: "You cannot demote your own administrator account."
        });
      }
      params.push(normalized);
      updates.push(`role = $${params.length}`);
    }

    if (typeof req.body.active === "boolean") {
      if (id === req.user.id && req.body.active === false) {
        return res.status(400).json({
          success: false,
          message: "You cannot deactivate your own administrator account."
        });
      }
      params.push(req.body.active);
      updates.push(`is_active = $${params.length}`);
    }

    if (updates.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid user updates provided."
      });
    }

    params.push(id);
    const result = await pool.query(
      `UPDATE users
       SET ${updates.join(", ")}, updated_at = CURRENT_TIMESTAMP
       WHERE id = $${params.length}
       RETURNING id, email, full_name AS name, employee_id AS "employeeId", role, is_active AS active, created_at AS "createdAt"`,
      params
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    return res.status(200).json(result.rows[0]);
  } catch (error) {
    console.error("Admin updateUser error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to update user" });
  }
});

router.get("/stats/processing", async (req, res) => {
  try {
    const statusAgg = await Claim.aggregate([
      { $group: { _id: "$status", count: { $sum: 1 } } }
    ]);

    const claimsByStatus = {};
    for (const row of statusAgg) {
      claimsByStatus[row._id || "UNKNOWN"] = row.count;
    }

    let queue = { waiting: 0, active: 0, failed: 0, delayed: 0, completed: 0 };
    try {
      const q = getClaimQueue();
      if (q) {
        const counts = await q.getJobCounts("waiting", "active", "failed", "delayed", "completed");
        queue = {
          waiting: counts.waiting || 0,
          active: counts.active || 0,
          failed: counts.failed || 0,
          delayed: counts.delayed || 0,
          completed: counts.completed || 0
        };
      }
    } catch {
      // Queue count fallback if Redis unavailable
    }

    const recentFailuresDocs = await Claim.find({ "failures.0": { $exists: true } })
      .sort({ updatedAt: -1 })
      .limit(10)
      .select("claimId failures")
      .lean();

    const recentFailures = recentFailuresDocs.map((c) => ({
      claimId: c.claimId,
      lastFailure: c.failures?.[c.failures.length - 1] || null
    }));

    return res.status(200).json({ queue, claimsByStatus, recentFailures });
  } catch (error) {
    console.error("Admin getProcessingStats error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to load processing stats" });
  }
});

router.post("/claims/:id/retry", async (req, res) => {
  try {
    const { id } = req.params;
    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    });

    if (!claim) {
      return res.status(404).json({ success: false, message: "Claim not found" });
    }

    if (!["QUEUED","SCREENING","PARSING","POLICY_CHECK","ANOMALY_CHECK","FINANCIAL_CHECK"].includes(claim.status)) return res.status(409).json({success:false,message:"Claim is not in a retryable processing state"});
    if (!await retryClaimJob(claim.claimId)) return res.status(503).json({success:false,message:"Queue unavailable"});
    return res.json({claimId:claim.claimId,status:claim.status});
  } catch (error) {
    console.error("Admin retryFailedClaim error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to retry claim" });
  }
});

router.get("/health", async (req, res) => {
  const checks = {
    mongo: mongoose.connection.readyState === 1,
    postgres: false,
    redis: false,
    s3: mongoose.connection.readyState === 1,
    worker: false
  };

  try {
    await pool.query("SELECT 1");
    checks.postgres = true;
  } catch {}

  try {
    const pong = await redis.ping();
    checks.redis = pong === "PONG";
    checks.worker = Boolean(await redis.get("flowclaim:worker:heartbeat"));
  } catch {}

  const allOk = checks.mongo && checks.postgres && checks.redis;
  return res.status(200).json({
    status: allOk ? "ok" : "degraded",
    checks,
    checkedAt: new Date().toISOString()
  });
});

export default router;
