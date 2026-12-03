
import app from "./app.js";
import { randomBytes } from "node:crypto";
import { Worker } from "bullmq";
import Redis from "ioredis";
import env from "./config/env.js";
import connectMongoDB from "./config/mongodb.js";
import pool from "./config/postgresql.js";
import redis from "./config/redis.js";

const startServer = async () => {
    // 1. Connect MongoDB
    try {
        await connectMongoDB();
    } catch (err) {
        console.warn("MongoDB connection warning:", err.message);
    }

    // 2. Test PostgreSQL
    try {
        await pool.query("SELECT NOW()");
        console.log("PostgreSQL connected successfully");
    } catch (err) {
        console.warn("PostgreSQL connection warning:", err.message);
    }

    // 3. Connect Redis
    try {
        await redis.connect();
        await redis.ping();
        console.log("Upstash Redis connected successfully");
    } catch (err) {
        console.warn("Redis connection warning:", err.message);
    }

    // 4. Start Express server
    try {
        app.listen(env.PORT, () => {
            console.log(`FlowClaim server running on port ${env.PORT}`);
            if (process.env.ENABLE_EMBEDDED_WORKER === "true" || (process.env.RENDER === "true" && process.env.ENABLE_EMBEDDED_WORKER !== "false")) {
                // An in-process token is sufficient when no external worker is configured.
                if (!process.env.INTERNAL_API_TOKEN) process.env.INTERNAL_API_TOKEN = randomBytes(32).toString("hex");
                process.env.INTERNAL_API_URL = `http://127.0.0.1:${env.PORT}/internal`;
                import("../../worker/src/worker.js").then(({ bootstrap }) => bootstrap({ Worker, Redis })).catch(() => console.error("Embedded worker failed to start"));
            }
        });
    } catch (error) {
        console.error("Server startup failed:", error.message);
        process.exit(1);
    }
};

startServer();
