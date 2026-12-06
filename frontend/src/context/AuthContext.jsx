/**
 * @file frontend/src/context/AuthContext.jsx
 * Unified Authentication State Provider and Hook for FlowClaim.
 * Supports backend API authentication as well as demo persona switching (demo mode only).
 */

/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState } from 'react';
import { authApi, tokenStorage, userStorage } from '../services/api.js';

const AuthContext = createContext(null);

export function normalizeRole(rawRole) {
  const val = (rawRole || '').trim().toLowerCase();
  if (val === 'admin' || val === 'system_admin') return 'admin';
  if (val === 'finance_manager' || val === 'finance_admin' || val === 'finance') return 'finance_manager';
  if (val === 'manager') return 'manager';
  return 'employee';
}

export function isDemoToken(tokenVal) {
  return typeof tokenVal === 'string' && /^jwt-.*-token$/.test(tokenVal);
}

const ROLE_PROFILES = {
  employee: {
    id: 'usr-101',
    name: 'Alex Vance',
    email: 'alex.vance@flowclaim.internal',
    role: 'employee',
    employeeId: 'EMP-7489',
    department: 'Engineering',
    isDemo: true,
  },
  manager: {
    id: 'usr-202',
    name: 'Sarah Connor',
    email: 'sarah.connor@flowclaim.internal',
    role: 'manager',
    employeeId: 'MGR-3310',
    department: 'Engineering Leadership',
    isDemo: true,
  },
  finance_manager: {
    id: 'user-fin-1',
    name: 'Finance Officer',
    email: 'finance@flowclaim.internal',
    role: 'finance_manager',
    employeeId: 'FIN-1002',
    department: 'Treasury & Accounting',
    isDemo: true,
  },
  admin: {
    id: 'user-admin-1',
    name: 'Chief SysAdmin',
    email: 'admin@flowclaim.internal',
    role: 'admin',
    employeeId: 'ADM-0001',
    department: 'Infrastructure Operations',
    isDemo: true,
  },
};

const DEMO_TOKEN_KEYS = {
  employee: 'jwt-employee-token',
  manager: 'jwt-manager-token',
  finance_manager: 'jwt-finance_admin-token',
  admin: 'jwt-system_admin-token',
};

export function AuthProvider({ children }) {
  const [token, setTokenState] = useState(() => { const t = tokenStorage.get(); return import.meta.env.PROD && isDemoToken(t) ? null : t; });
  const [user, setUserState] = useState(() => userStorage.get());
  const [loading] = useState(false);

  const isDemo = Boolean(user?.isDemo || isDemoToken(token));
  const role = normalizeRole(user?.role);

  const login = async (userDataOrEmail, tokenOrPassword) => {
    // If called with (email, password) - authenticates with real backend API
    if (typeof userDataOrEmail === 'string' && typeof tokenOrPassword === 'string') {
      const data = await authApi.login({ email: userDataOrEmail, password: tokenOrPassword });
      const cleanUser = { ...userStorage.get(), isDemo: false };
      userStorage.set(cleanUser);
      setTokenState(data.token);
      setUserState(cleanUser);
      return data;
    }

    // If called with (userObject, tokenString) - e.g. one-click demo persona login
    const userData = {
      ...userDataOrEmail,
      role: normalizeRole(userDataOrEmail?.role),
      isDemo: Boolean(userDataOrEmail?.isDemo || isDemoToken(tokenOrPassword)),
    };
    const tokenVal = tokenOrPassword;
    if (import.meta.env.PROD && isDemoToken(tokenVal)) throw new Error('Demo authentication disabled');
    tokenStorage.set(tokenVal);
    userStorage.set(userData);
    setTokenState(tokenVal);
    setUserState(userData);
    return { user: userData, token: tokenVal };
  };

  const register = async (formData) => {
    const data = await authApi.register(formData);
    if (data?.token && data?.user) {
      const cleanUser = { ...userStorage.get(), isDemo: false };
      userStorage.set(cleanUser);
      setTokenState(data.token);
      setUserState(cleanUser);
    }
    return data;
  };

  const forgotPassword = async (email) => {
    return await authApi.forgotPassword(email);
  };

  const resetPassword = async (resetToken, newPassword) => {
    return await authApi.resetPassword(resetToken, newPassword);
  };

  const logout = () => {
    authApi.logout();
    tokenStorage.remove();
    userStorage.remove();
    setTokenState(null);
    setUserState(null);
  };

  const switchRole = (newRole) => {
    // Only allow role switching when signed into a demo session
    if (!isDemo) {
      return;
    }

    const normalized = normalizeRole(newRole);
    const nextUser = ROLE_PROFILES[normalized] || {
      ...user,
      role: normalized,
      isDemo: true,
    };
    const nextToken = DEMO_TOKEN_KEYS[normalized] || 'jwt-employee-token';

    tokenStorage.set(nextToken);
    userStorage.set(nextUser);
    setUserState(nextUser);
    setTokenState(nextToken);
  };

  const value = {
    user,
    token,
    isAuthenticated: Boolean(token && user),
    isDemo,
    role,
    rawRole: user?.role || 'employee',
    loading,
    login,
    register,
    forgotPassword,
    resetPassword,
    logout,
    switchRole,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

export default AuthContext;
