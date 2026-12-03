
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import router from "./routes/index.js";
import internalRouter from "./routes/internal.routes.js";
import authMiddleware from "./middleware/authMiddleware.js";
import Claim from "./modules/claims/claim.model.js";
import { checkDatabaseHealth } from "./controllers/healthController.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

app.use(cors({
  origin(origin, cb) {
    const allowed = [process.env.FRONTEND_URL, ...(process.env.CORS_ORIGINS || "").split(",")].filter(Boolean).map(v => v.trim().replace(/\/$/, ""));
    if (process.env.NODE_ENV !== "production") allowed.push("http://localhost:5173");
    cb(null, !origin || allowed.includes(origin));
  }
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Protect uploaded receipt files: require internal worker token or authenticated owner/reviewer
const uploadsGuard = async (req, res, next) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const expectedInternalToken = process.env.INTERNAL_API_TOKEN;
  if (expectedInternalToken && expectedInternalToken.length >= 32 && token === expectedInternalToken) {
    return next();
  }

  return authMiddleware(req, res, async () => {
    const role = (req.user?.role || "").toLowerCase();
    if (["manager", "finance_manager", "admin"].includes(role)) {
      return next();
    }

    const requestedFile = path.basename(req.path || "");
    if (!requestedFile) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    const empTag = (req.user?.employeeId || "").replace(/[^a-zA-Z0-9_-]/g, "_");
    if (empTag && requestedFile.includes(`_${empTag}_`)) {
      return next();
    }

    try {
      const escaped = requestedFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const ownsClaim = await Claim.exists({
        employeeId: req.user?.employeeId,
        receiptUrl: { $regex: escaped }
      });
      if (ownsClaim) {
        return next();
      }
    } catch {
      // fall through to deny
    }

    return res.status(403).json({
      success: false,
      message: "Access denied. You do not have permission to view this receipt."
    });
  });
};

// Serve uploaded receipts only to authorized parties
app.use("/uploads", uploadsGuard, express.static(path.join(__dirname, "../uploads")));

app.get("/health", (req, res) => {
    res.status(200).json({
        success: true,
        message: "FlowClaim backend is running"
    });
});

app.get("/ready", checkDatabaseHealth);
app.use("/api", router);
app.use("/internal", internalRouter);

export default app;
