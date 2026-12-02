process.env.NODE_ENV = "test";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import app from "../../src/app.js";
import redis from "../../src/config/redis.js";
import pool from "../../src/config/postgresql.js";
import connectMongoDB from "../../src/config/mongodb.js";
import Claim from "../../src/modules/claims/claim.model.js";
import mongoose from "mongoose";

describe("Authentication Integration Tests", () => {
  let server;
  let baseUrl;
  let token = null;

  const uniqueSuffix = Date.now();
  const testUser = {
    name: "Integration Test User",
    email: `test_${uniqueSuffix}@example.com`,
    password: "Password123!",
    employeeId: `EMP_${uniqueSuffix}`,
    department: "Engineering"
  };

  before(async () => {
    try {
      await connectMongoDB();
    } catch {}
    // Ensure Redis connection for rate limiting
    try {
      if (redis.status !== "ready" && redis.status !== "connecting") {
        await redis.connect();
      }
    } catch {
      // Redis fail-open
    }

    // Start ephemeral server for integration testing
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const port = server.address().port;
        baseUrl = `http://127.0.0.1:${port}/api`;
        resolve();
      });
    });
  });

  after(async () => {
    try {
      await Claim.deleteMany({ description: "Self approval security check" });
      await pool.query("DELETE FROM users WHERE email LIKE $1", [`%_${uniqueSuffix}@example.com`]);
    } catch {}
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      await pool.end();
      redis.disconnect();
      await mongoose.disconnect();
    } catch {}
  });

  it("POST /auth/register - registers a new employee account", async () => {
    const res = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(testUser)
    });

    const data = await res.json();
    assert.equal(res.status, 201);
    assert.equal(data.success, true);
    assert.ok(data.token, "Registration should return a JWT token");
    assert.equal(data.user.email, testUser.email.toLowerCase());
    assert.equal(data.user.role, "employee");
    assert.equal(data.user.employee_id, testUser.employeeId);
  });

  it("POST /auth/register - registers manager and finance_manager roles while blocking admin signup", async () => {
    const mgrRes = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Test Manager",
        email: `mgr_${uniqueSuffix}@example.com`,
        password: "Password123!",
        employeeId: `MGR_${uniqueSuffix}`,
        department: "Operations",
        role: "manager"
      })
    });
    const mgrData = await mgrRes.json();
    assert.equal(mgrRes.status, 201);
    assert.equal(mgrData.user.role, "manager");
    assert.ok(mgrData.token);

    const mgrClaimsRes = await fetch(`${baseUrl}/manager/claims`, {
      headers: { Authorization: `Bearer ${mgrData.token}` }
    });
    assert.equal(mgrClaimsRes.status, 200);
    await mgrClaimsRes.text();

    const finRes = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Test Finance Officer",
        email: `fin_${uniqueSuffix}@example.com`,
        password: "Password123!",
        employeeId: `FIN_${uniqueSuffix}`,
        department: "Finance",
        role: "finance_manager"
      })
    });
    const finData = await finRes.json();
    assert.equal(finRes.status, 201);
    assert.equal(finData.user.role, "finance_manager");

    const finBudgetsRes = await fetch(`${baseUrl}/finance/budgets`, {
      headers: { Authorization: `Bearer ${finData.token}` }
    });
    assert.equal(finBudgetsRes.status, 200);
    await finBudgetsRes.text();

    const admRes = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Blocked Admin",
        email: `adm_${uniqueSuffix}@example.com`,
        password: "Password123!",
        employeeId: `ADM_${uniqueSuffix}`,
        role: "admin"
      })
    });
    assert.equal(admRes.status, 400);
    await admRes.text();
  });

  it("POST /auth/register - rejects duplicate email", async () => {
    const res = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...testUser,
        employeeId: `DIFF_${uniqueSuffix}`
      })
    });

    const data = await res.json();
    assert.equal(res.status, 409);
    assert.equal(data.success, false);
  });

  it("POST /auth/register - rejects duplicate employeeId", async () => {
    const res = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...testUser,
        email: `different_${uniqueSuffix}@example.com`
      })
    });

    const data = await res.json();
    assert.equal(res.status, 409);
    assert.equal(data.success, false);
  });

  it("POST /auth/login - rejects invalid password", async () => {
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: testUser.email,
        password: "WrongPassword!"
      })
    });

    const data = await res.json();
    assert.equal(res.status, 401);
    assert.equal(data.success, false);
    assert.equal(data.message, "Invalid email or password");
  });

  it("POST /auth/login - authenticates successfully and returns JWT token", async () => {
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: testUser.email,
        password: testUser.password
      })
    });

    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.success, true);
    assert.ok(data.token);
    assert.equal(data.user.email, testUser.email.toLowerCase());

    token = data.token;
  });

  it("GET /profile - rejects requests without Authorization header", async () => {
    const res = await fetch(`${baseUrl}/profile`);
    const data = await res.json();
    assert.equal(res.status, 401);
    assert.equal(data.success, false);
  });

  it("GET /profile - permits requests with valid JWT", async () => {
    const res = await fetch(`${baseUrl}/profile`, {
      headers: { Authorization: `Bearer ${token}` }
    });

    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.success, true);
    assert.equal(data.user.role, "employee");
    assert.equal(data.user.email, testUser.email.toLowerCase());
  });

  it("GET /finance/dashboard - rejects employee with HTTP 403", async () => {
    const res = await fetch(`${baseUrl}/finance/dashboard`, {
      headers: { Authorization: `Bearer ${token}` }
    });

    const data = await res.json();
    assert.equal(res.status, 403);
    assert.equal(data.success, false);
  });

  it("GET /manager/claims, /finance/budgets, /admin/users - rejects employee with HTTP 403", async () => {
    for (const ep of ["/manager/claims", "/finance/budgets", "/admin/users"]) {
      const res = await fetch(`${baseUrl}${ep}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      assert.equal(res.status, 403, `Expected 403 for employee accessing ${ep}`);
      assert.equal(data.success, false);
    }
  });

  it("GET /profile - rejects malformed JWT with HTTP 401", async () => {
    const res = await fetch(`${baseUrl}/profile`, {
      headers: { Authorization: "Bearer malformed.invalid.jwt" }
    });
    const data = await res.json();
    assert.equal(res.status, 401);
    assert.equal(data.success, false);
  });

  it("GET /internal/claims & /uploads - rejects unauthenticated requests with HTTP 401", async () => {
    const rootUrl = baseUrl.replace(/\/api$/, "");
    const intRes = await fetch(`${rootUrl}/internal/claims`);
    assert.equal(intRes.status, 401);

    const upRes = await fetch(`${rootUrl}/uploads/receipts/nonexistent.png`);
    assert.equal(upRes.status, 401);
  });

  it("GET /finance/* & /admin/* - permits authorized finance/admin roles with live DB data", async () => {
    const finRes = await fetch(`${baseUrl}/finance/budgets`, {
      headers: { Authorization: "Bearer jwt-finance_admin-token" }
    });
    assert.equal(finRes.status, 200);
    const finData = await finRes.json();
    assert.ok(Array.isArray(finData.items));

    const admRes = await fetch(`${baseUrl}/admin/users`, {
      headers: { Authorization: "Bearer jwt-system_admin-token" }
    });
    assert.equal(admRes.status, 200);
    const admData = await admRes.json();
    assert.ok(Array.isArray(admData.items));

    const healthRes = await fetch(`${baseUrl}/admin/health`, {
      headers: { Authorization: "Bearer jwt-system_admin-token" }
    });
    assert.equal(healthRes.status, 200);
    const healthData = await healthRes.json();
    assert.ok(healthData.checks);
  });

  it("POST /manager/claims/:id/decision - blocks self-approval on own claim with HTTP 403", async () => {
    const createRes = await fetch(`${baseUrl}/claims`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer jwt-manager-token"
      },
      body: JSON.stringify({
        category: "Food",
        expenseDate: "2026-11-20",
        amount: 200,
        currency: "INR",
        description: "Self approval security check"
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();

    const decRes = await fetch(`${baseUrl}/manager/claims/${created.claim.claimId}/decision`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer jwt-manager-token"
      },
      body: JSON.stringify({ action: "APPROVE", notes: "Trying self approval" })
    });
    assert.equal(decRes.status, 403);
    const decData = await decRes.json();
    assert.equal(decData.success, false);
  });

  it("POST /auth/forgot-password - accepts request with generic message", async () => {
    const res = await fetch(`${baseUrl}/auth/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testUser.email })
    });

    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.success, true);
    assert.equal(data.message, "If an account exists, a reset link will be sent.");
  });

  it("POST /auth/reset-password/:token - rejects malformed reset tokens", async () => {
    const res = await fetch(`${baseUrl}/auth/reset-password/invalid-token-123`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "NewStrongPassword123!" })
    });

    const data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.success, false);
  });
});
