import { Router } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import authMiddleware from "../../middleware/authMiddleware.js";
import { generateUploadCredentials } from "../../integrations/s3/storage.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadDir = path.join(__dirname, "../../../uploads/receipts");

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "application/pdf"
]);

const ALLOWED_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".pdf"]);

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const timestamp = Date.now();
    const empTag = (req.user?.employeeId || "anon").replace(/[^a-zA-Z0-9_-]/g, "_");
    const sanitized = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, `${timestamp}_${empTag}_${sanitized}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const mimeOk = ALLOWED_MIME_TYPES.has((file.mimetype || "").toLowerCase());
    const extOk = ALLOWED_EXTENSIONS.has(ext);
    if (!mimeOk || !extOk) {
      return cb(new Error("Unsupported file type. Only JPEG, PNG, WEBP, and PDF receipts are allowed."));
    }
    cb(null, true);
  }
});

const router = Router();

// Allow authenticated users to upload or get upload URLs
router.use(authMiddleware);

router.post("/upload-url", async (req, res) => {
  try {
    const { fileName, contentType } = req.body;
    if (!fileName) {
      return res.status(400).json({
        success: false,
        message: "fileName is required"
      });
    }

    const credentials = await generateUploadCredentials(fileName, contentType);

    return res.status(200).json({
      success: true,
      data: credentials
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Unable to generate upload URL"
    });
  }
});

// Multipart file upload
router.post("/upload", (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message: err.message || "Invalid receipt file upload"
      });
    }
    next();
  });
}, (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "No file uploaded"
      });
    }

    const relativeUrl = `/uploads/receipts/${req.file.filename}`;
    const fullUrl = `${req.protocol}://${req.get("host")}${relativeUrl}`;

    return res.status(200).json({
      success: true,
      message: "Receipt uploaded successfully",
      fileKey: req.file.filename,
      receiptUrl: fullUrl,
      relativeUrl
    });
  } catch (error) {
    console.error("Receipt upload error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to upload receipt"
    });
  }
});

// Raw upload endpoint for signed upload URL fallback
router.put("/upload/:fileKey", (req, res) => {
  try {
    const { fileKey } = req.params;
    const sanitizedKey = path.basename(decodeURIComponent(fileKey));
    const ext = path.extname(sanitizedKey).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return res.status(400).json({
        success: false,
        message: "Unsupported file extension. Only JPEG, PNG, WEBP, and PDF are allowed."
      });
    }

    const empTag = (req.user?.employeeId || "anon").replace(/[^a-zA-Z0-9_-]/g, "_");
    const scopedKey = sanitizedKey.includes(`_${empTag}_`) ? sanitizedKey : `${empTag}_${sanitizedKey}`;
    const targetPath = path.join(uploadDir, scopedKey);

    if (fs.existsSync(targetPath)) {
      return res.status(409).json({
        success: false,
        message: "File key already exists"
      });
    }

    const writeStream = fs.createWriteStream(targetPath);
    req.pipe(writeStream);

    writeStream.on("finish", () => {
      const relativeUrl = `/uploads/receipts/${scopedKey}`;
      const fullUrl = `${req.protocol}://${req.get("host")}${relativeUrl}`;
      return res.status(200).json({
        success: true,
        message: "Receipt stored successfully",
        receiptUrl: fullUrl,
        relativeUrl
      });
    });

    writeStream.on("error", (err) => {
      console.error("Stream write error:", err);
      return res.status(500).json({
        success: false,
        message: "Failed to store file"
      });
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Upload handler error"
    });
  }
});

export default router;
