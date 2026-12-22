import { useEffect, useRef, useCallback, useState } from 'react';
import { io, Socket } from 'socket.io-client';

interface SessionStatusEvent {
  sessionId: string;
  status: string;
  timestamp: string;
}

interface QRCodeEvent {
  sessionId: string;
  qrCode: string;
  timestamp: string;
}

interface MessageEvent {
  sessionId: string;
  message: Record<string, unknown>;
  timestamp: string;
}

interface WebSocketEvents {
  onSessionStatus?: (event: SessionStatusEvent) => void;
  onQRCode?: (event: QRCodeEvent) => void;
  onMessage?: (event: MessageEvent) => void;
}

interface ServerEventMessage {
  type: string;
  payload?: {
    event?: string;
    sessionId?: string;
    data?: Record<string, unknown>;
  };
  timestamp?: string;
}

// Use current origin for WebSocket (goes through nginx proxy in Docker)
// Falls back to env var or localhost for development
const SOCKET_URL = import.meta.env.VITE_WS_URL || window.location.origin;

export function useWebSocket(events: WebSocketEvents = {}) {
  const socketRef = useRef<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  // Keep the latest callbacks without forcing the connection effect to re-run
  const eventsRef = useRef(events);
  useEffect(() => {
    eventsRef.current = events;
  });

  const connect = useCallback(() => {
    if (socketRef.current?.connected) return;

    // Get API key from sessionStorage (same as api.ts). Sent in the socket.io
    // auth payload so it never leaks into the WebSocket URL / server logs.
    const apiKey = sessionStorage.getItem('whatsapp_automation_api_key');

    if (!apiKey) {
      console.warn('[WebSocket] No API key found, skipping connection');
      return;
    }

    const socket = io(`${SOCKET_URL}/events`, {
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      auth: {
        apiKey,
      },
    });

    socketRef.current = socket;

    socket.on('connect', () => {
      console.log('[WebSocket] Connected');
      setIsConnected(true);
      // Join the wildcard room so the gateway forwards every session event.
      socket.emit('message', { type: 'subscribe', sessionId: '*', events: ['*'] });
    });

    socket.on('disconnect', () => {
      console.log('[WebSocket] Disconnected');
      setIsConnected(false);
    });

    socket.on('connect_error', error => {
      console.warn('[WebSocket] Connection error:', error.message);
    });

    socket.on('message', (raw: unknown) => {
      const msg = raw as ServerEventMessage;
      if (!msg || msg.type !== 'event' || !msg.payload?.event) return;

      const { event, sessionId = '', data } = msg.payload;
      const timestamp = msg.timestamp || new Date().toISOString();
      const payload = data && typeof data === 'object' ? data : {};

      switch (event) {
        case 'session.status':
          eventsRef.current.onSessionStatus?.({
            sessionId,
            status: String(payload.status ?? ''),
            timestamp,
          });
          break;
        case 'session.qr':
          eventsRef.current.onQRCode?.({
            sessionId,
            qrCode: String(payload.qrCode ?? ''),
            timestamp,
          });
          break;
        case 'message.received':
          eventsRef.current.onMessage?.({ sessionId, message: payload, timestamp });
          break;
      }
    });
  }, []);

  useEffect(() => {
    connect();

    return () => {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, [connect]);

  return { isConnected };
}
