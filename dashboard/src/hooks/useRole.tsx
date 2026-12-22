import { createContext, useContext, useState, useCallback, type ReactNode } from 'react';
import type { UserRole, RoleContextType } from '../types/role';

export type { UserRole, RoleContextType } from '../types/role';

const RoleContext = createContext<RoleContextType | undefined>(undefined);

export function RoleProvider({ children }: { children: ReactNode }) {
  // The role is always derived from the server (via /auth/validate) and never
  // persisted client-side, so it cannot be spoofed by editing localStorage.
  const [role, setRole] = useState<UserRole | null>(null);

  const updateRole = useCallback((newRole: UserRole | null) => {
    setRole(newRole);
  }, []);

  const value: RoleContextType = {
    role,
    setRole: updateRole,
    isAdmin: role === 'admin',
    isOperator: role === 'operator',
    isViewer: role === 'viewer',
    canWrite: role === 'admin' || role === 'operator',
  };

  return <RoleContext.Provider value={value}>{children}</RoleContext.Provider>;
}

export function useRole(): RoleContextType {
  const context = useContext(RoleContext);
  if (context === undefined) {
    throw new Error('useRole must be used within a RoleProvider');
  }
  return context;
}
