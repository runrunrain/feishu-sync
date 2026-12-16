/**
 * Hook for managing Feishu authentication status
 * Provides ready state and error information
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { getAuthStatus, APIError } from '../api/client';
import type { AuthStatus } from '../types';

interface UseAuthStatusResult {
  authStatus: AuthStatus | null;
  loading: boolean;
  error: string | null;
  ready: boolean;
  refresh: () => Promise<void>;
  check: () => Promise<void>;
}

export function useAuthStatus(pollInterval: number = 30000): UseAuthStatusResult {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const pending = useRef(false);

  const check = useCallback(async () => {
    const id = ++requestId.current;
    pending.current = true;
    setLoading(true);
    setError(null);
    try {
      const status = await getAuthStatus();
      if (id !== requestId.current) return;
      setAuthStatus(status);
      if (!status.ready && status.error) {
        setError(status.error);
      }
    } catch (err) {
      if (id !== requestId.current) return;
      const message = err instanceof APIError ? err.message : 'Failed to check authentication status';
      setError(message);
      setAuthStatus({ ready: false, error: message });
    } finally {
      if (id === requestId.current) {
        pending.current = false;
        setLoading(false);
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    await check();
  }, [check]);

  useEffect(() => {
    check();

    if (pollInterval > 0) {
      // 手动检查可取代旧请求，定时轮询则不打断仍在排队的检测。
      const interval = setInterval(() => {
        if (!pending.current) void check();
      }, pollInterval);
      return () => clearInterval(interval);
    }
  }, [check, pollInterval]);

  return {
    authStatus,
    loading,
    error,
    ready: authStatus?.ready ?? false,
    refresh,
    check,
  };
}
