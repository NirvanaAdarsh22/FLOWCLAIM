import mongoose from "mongoose";
import pool from "../config/postgresql.js";
import redis from "../config/redis.js";

async function probe(fn) {
    let timer;
    try {
        return await Promise.race([
            Promise.resolve().then(fn).then(() => "connected"),
            new Promise(resolve => { timer = setTimeout(() => resolve("disconnected"), 2500); })
        ]);
    } catch { return "disconnected"; }
    finally { clearTimeout(timer); }
}

export const checkDatabaseHealth = async (req, res) => {
    const [mongodb, postgresql, redisStatus] = await Promise.all([
        probe(async () => {
            if (mongoose.connection.readyState !== 1) throw new Error("Mongo unavailable");
            await mongoose.connection.db.command({ ping: 1 });
        }),
        probe(() => pool.query({ text: "SELECT 1", query_timeout: 2000 })),
        probe(async () => { if (await redis.ping() !== "PONG") throw new Error("Redis unavailable"); })
    ]);
    const databases = { mongodb, postgresql, redis: redisStatus };
    const success = Object.values(databases).every(value => value === "connected");
    return res.status(success ? 200 : 503).json({ success, message: success ? "All databases are healthy" : "One or more databases are unavailable", databases });
};

export const checkPipelineHealth = async (req,res) => {
  const worker = await probe(async () => { if (!await redis.get("flowclaim:worker:heartbeat")) throw new Error("Worker unavailable"); });
  const geminiConfigured = Boolean((process.env.GEMINI_API_KEY || "").trim());
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  return res.status(worker === "connected" ? 200 : 503).json({success:worker === "connected",worker,geminiConfigured,geminiModel});
};
