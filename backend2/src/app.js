
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import router from "./routes/index.js";
import internalRouter from "./routes/internal.routes.js";
import authMiddleware from "./middleware/authMiddleware.js";
import Claim from "./modules/claims/claim.model.js";
import Receipt from "./modules/receipts/receipt.model.js";
import { receiptKey } from "./modules/receipts/receipt.validation.js";
import { checkDatabaseHealth, checkPipelineHealth } from "./controllers/healthController.js";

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

// Private persistent receipt downloads with exact owner checks.
app.get("/uploads/receipts/:key", async (req,res,next) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const internal = process.env.INTERNAL_API_TOKEN;
  const worker = Boolean(internal && internal.length >= 32 && token === internal);
  const serve = async () => {
    try {
      const key = req.params.key;
      if (receiptKey("/uploads/receipts/" + key)) {
        const receipt = await Receipt.findOne({ key }).select("+bytes");
        if (!receipt) return res.sendStatus(404);
        if (!worker && receipt.employeeId !== req.user.employeeId && !["manager","finance_manager","admin"].includes(req.user.role)) return res.sendStatus(403);
        res.set({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});
        return res.type(receipt.contentType).send(receipt.bytes);
      }
      // Preserve existing local receipts only for claims with exact matching paths.
      if (!/^[a-zA-Z0-9._-]+$/.test(key) || key === "." || key === "..") return res.sendStatus(404);
      const relative = "/uploads/receipts/" + key;
      const escaped = relative.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const query = { receiptUrl: { $regex: escaped + "$" } };
      if (!worker && !["manager","finance_manager","admin"].includes(req.user.role)) query.employeeId = req.user.employeeId;
      if (!await Claim.exists(query)) return res.sendStatus(403);
      res.set({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});
      return res.sendFile(key,{root:path.join(__dirname,"../uploads/receipts")},err => { if(err && !res.headersSent) res.sendStatus(404); });
    } catch { return res.sendStatus(503); }
  };
  return worker ? serve() : authMiddleware(req,res,serve);
});

app.get("/health", (req, res) => {
    res.status(200).json({
        success: true,
        message: "FlowClaim backend is running"
    });
});

app.get("/ready", checkDatabaseHealth);
app.get("/ready/pipeline", checkPipelineHealth);
app.use("/api", router);
app.use("/internal", internalRouter);

export default app;
