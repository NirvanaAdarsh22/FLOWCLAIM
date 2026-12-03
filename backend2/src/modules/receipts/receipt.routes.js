import { Router } from "express";
import multer from "multer";
import { randomBytes } from "node:crypto";
import authMiddleware from "../../middleware/authMiddleware.js";
import Receipt from "./receipt.model.js";
import { detectReceiptType, MAX_RECEIPT_BYTES } from "./receipt.validation.js";
const router = Router();
router.use(authMiddleware);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_RECEIPT_BYTES, files: 1, fields: 0 } });
router.post("/upload", (req,res,next) => upload.single("file")(req,res,err => err ? res.status(400).json({success:false,message:"Invalid or oversized receipt"}) : next()), async (req,res) => {
  try {
    const type = detectReceiptType(req.file?.buffer);
    if (!type || (req.file.mimetype !== type && !(type === "image/jpeg" && req.file.mimetype === "image/jpg"))) return res.status(400).json({success:false,message:"Invalid receipt content"});
    const ext = {"application/pdf":"pdf","image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[type];
    const key = randomBytes(16).toString("hex") + "." + ext;
    await Receipt.create({ key, employeeId: req.user.employeeId, contentType:type, bytes:req.file.buffer });
    const relativeUrl = "/uploads/receipts/" + key;
    return res.json({success:true, fileKey:key, receiptUrl:relativeUrl, relativeUrl});
  } catch { return res.status(503).json({success:false,message:"Receipt storage unavailable"}); }
});
// Multipart upload is the supported authenticated path; do not accept unbounded raw streams.
router.post("/upload-url", (req,res) => res.status(410).json({success:false,message:"Use multipart receipt upload"}));
router.put("/upload/:fileKey", (req,res) => res.status(410).json({success:false,message:"Use multipart receipt upload"}));
export default router;
