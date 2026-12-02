import { Router } from "express";
import { randomBytes } from "node:crypto";
import pool from "../../config/postgresql.js";
import authMiddleware from "../../middleware/authMiddleware.js";
import roleMiddleware from "../../middleware/roleMiddleware.js";

const router = Router();

// Strictly enforce finance_manager or admin role for all finance operations
router.use(authMiddleware, roleMiddleware("finance_manager", "admin"));

router.get("/dashboard", (req, res) => {
  return res.status(200).json({
    success: true,
    message: "Welcome to Finance Dashboard"
  });
});

router.get("/budgets", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize || "20", 10)));
    const offset = (page - 1) * pageSize;

    const conditions = [];
    const params = [];

    if (req.query.period) {
      params.push(String(req.query.period).trim());
      conditions.push(`b.period = $${params.length}`);
    }
    if (req.query.employeeId) {
      params.push(String(req.query.employeeId).trim());
      conditions.push(`b.employee_id = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM budgets b ${whereClause}`, params);
    const total = countRes.rows[0]?.total || 0;

    params.push(pageSize, offset);
    const rowsRes = await pool.query(
      `SELECT
         b.budget_id AS "budgetId",
         b.employee_id AS "employeeId",
         COALESCE(u.full_name, b.employee_id) AS "employeeName",
         b.period,
         b.limit_minor::bigint AS "limitMinor",
         b.spent_minor::bigint AS "spentMinor",
         b.updated_at AS "updatedAt"
       FROM budgets b
       LEFT JOIN users u ON u.employee_id = b.employee_id
       ${whereClause}
       ORDER BY b.updated_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const items = rowsRes.rows.map((r) => ({
      ...r,
      limitMinor: Number(r.limitMinor),
      spentMinor: Number(r.spentMinor)
    }));

    return res.status(200).json({ items, page, pageSize, total });
  } catch (error) {
    console.error("Finance getBudgets error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to load budgets" });
  }
});

router.post("/budgets", async (req, res) => {
  try {
    const employeeId = String(req.body.employeeId || "").trim();
    const period = String(req.body.period || "").trim();
    const limitMinor = Number(req.body.limitMinor);

    if (!employeeId || !/^\d{4}-\d{2}$/.test(period) || !Number.isFinite(limitMinor) || limitMinor < 0) {
      return res.status(400).json({
        success: false,
        message: "Valid employeeId, period (YYYY-MM), and non-negative limitMinor are required."
      });
    }

    const budgetId = `b-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const upsertRes = await pool.query(
      `INSERT INTO budgets (budget_id, employee_id, period, limit_minor, spent_minor, updated_at)
       VALUES ($1, $2, $3, $4, 0, NOW())
       ON CONFLICT (employee_id, period)
       DO UPDATE SET limit_minor = GREATEST(EXCLUDED.limit_minor, budgets.spent_minor), updated_at = NOW()
       RETURNING
         budget_id AS "budgetId",
         employee_id AS "employeeId",
         period,
         limit_minor::bigint AS "limitMinor",
         spent_minor::bigint AS "spentMinor",
         updated_at AS "updatedAt"`,
      [budgetId, employeeId, period, Math.round(limitMinor)]
    );

    const row = upsertRes.rows[0];
    return res.status(200).json({
      ...row,
      limitMinor: Number(row.limitMinor),
      spentMinor: Number(row.spentMinor)
    });
  } catch (error) {
    console.error("Finance upsertBudget error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to save budget" });
  }
});

router.get("/ledger", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize || "20", 10)));
    const offset = (page - 1) * pageSize;

    const conditions = [];
    const params = [];

    if (req.query.claimId) {
      params.push(String(req.query.claimId).trim());
      conditions.push(`claim_id = $${params.length}`);
    }
    if (req.query.employeeId) {
      params.push(String(req.query.employeeId).trim());
      conditions.push(`employee_id = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM ledger_entries ${whereClause}`, params);
    const total = countRes.rows[0]?.total || 0;

    params.push(pageSize, offset);
    const rowsRes = await pool.query(
      `SELECT
         entry_id AS "entryId",
         claim_id AS "claimId",
         employee_id AS "employeeId",
         amount_minor::bigint AS "amountMinor",
         currency,
         category,
         balance_before_minor::bigint AS "balanceBeforeMinor",
         balance_after_minor::bigint AS "balanceAfterMinor",
         created_at AS "createdAt"
       FROM ledger_entries
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const items = rowsRes.rows.map((r) => ({
      ...r,
      amountMinor: Number(r.amountMinor),
      balanceBeforeMinor: Number(r.balanceBeforeMinor),
      balanceAfterMinor: Number(r.balanceAfterMinor)
    }));

    return res.status(200).json({ items, page, pageSize, total });
  } catch (error) {
    console.error("Finance getLedgerEntries error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to load ledger entries" });
  }
});

router.get("/audit", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize || "20", 10)));
    const offset = (page - 1) * pageSize;

    const conditions = [];
    const params = [];

    if (req.query.claimId) {
      params.push(String(req.query.claimId).trim());
      conditions.push(`claim_id = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM audit_events ${whereClause}`, params);
    const total = countRes.rows[0]?.total || 0;

    params.push(pageSize, offset);
    const rowsRes = await pool.query(
      `SELECT
         id,
         claim_id AS "claimId",
         actor,
         action,
         detail,
         at
       FROM audit_events
       ${whereClause}
       ORDER BY at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return res.status(200).json({ items: rowsRes.rows, page, pageSize, total });
  } catch (error) {
    console.error("Finance getAuditEvents error:", error.message);
    return res.status(500).json({ success: false, message: "Unable to load audit events" });
  }
});

export default router;
