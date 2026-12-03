import jwt from "jsonwebtoken";
import pool from "../config/postgresql.js";
import env from "../config/env.js";

const DEMO_PERSONAS = {
  employee: {
    id: "usr-101",
    name: "Alex Vance",
    email: "alex.vance@flowclaim.internal",
    employeeId: "EMP-7489",
    role: "employee"
  },
  manager: {
    id: "usr-202",
    name: "Sarah Connor",
    email: "sarah.connor@flowclaim.internal",
    employeeId: "MGR-3310",
    role: "manager"
  },
  finance_admin: {
    id: "user-fin-1",
    name: "Finance Officer",
    email: "finance@flowclaim.internal",
    employeeId: "FIN-1002",
    role: "finance_manager"
  },
  finance_manager: {
    id: "user-fin-1",
    name: "Finance Officer",
    email: "finance@flowclaim.internal",
    employeeId: "FIN-1002",
    role: "finance_manager"
  },
  system_admin: {
    id: "user-admin-1",
    name: "Chief SysAdmin",
    email: "admin@flowclaim.internal",
    employeeId: "ADM-0001",
    role: "admin"
  }
};

const authMiddleware = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      message: "Access denied. No token provided."
    });
  }

  const token = authHeader.slice(7);

  // Fast-path support for demo persona switching (disabled in production unless explicitly enabled)
  const allowDemoAuth = process.env.NODE_ENV === "development" && process.env.ENABLE_DEMO_AUTH === "true";

  if (token.startsWith("jwt-") && token.endsWith("-token")) {
    if (!allowDemoAuth) {
      return res.status(401).json({
        success: false,
        message: "Demo authentication tokens are disabled in production."
      });
    }
    const roleKey = token.slice(4, -6).toLowerCase();
    const persona = DEMO_PERSONAS[roleKey] || DEMO_PERSONAS.employee;
    req.user = { ...persona };
    return next();
  }

  let decoded = null;
  try {
    decoded = jwt.verify(token, env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token"
    });
  }

  try {
    const result = await pool.query(
      "SELECT id, full_name, email, employee_id, role, is_active FROM users WHERE id = $1",
      [decoded.id]
    );
    const user = result.rows[0];
    if (!user || !user.is_active) return res.status(403).json({ success: false, message: "Account unavailable" });
    req.user = { id: user.id, name: user.full_name, email: user.email, employeeId: user.employee_id, role: user.role };
    return next();
  } catch {
    return res.status(503).json({ success: false, message: "Authentication temporarily unavailable" });
  }
};

export default authMiddleware;
