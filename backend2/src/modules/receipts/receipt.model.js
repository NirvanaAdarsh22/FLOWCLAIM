import mongoose from "mongoose";
const schema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  employeeId: { type: String, required: true, index: true },
  contentType: { type: String, required: true },
  bytes: { type: Buffer, required: true, select: false }
}, { timestamps: true });
export default mongoose.model("Receipt", schema);
