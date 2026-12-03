
import pg from "pg";
import env from "./env.js";

const { Pool } = pg;

const databaseUrl = new URL(env.DATABASE_URL);
// Preserve certificate verification when the existing connection requests SSL.
if (["prefer", "require", "verify-ca"].includes(databaseUrl.searchParams.get("sslmode"))) databaseUrl.searchParams.set("sslmode", "verify-full");
const pool = new Pool({
    connectionString: databaseUrl.toString(),
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
});

pool.on("error", (error) => {
    console.error("PostgreSQL pool error:", error.message);
});

export default pool;
