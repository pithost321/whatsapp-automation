import { EventsGateway } from './events.gateway';
import { AuthService } from '../auth/auth.service';

type TestSocket = Parameters<EventsGateway['handleConnection']>[0];
type ClientMessage = Parameters<EventsGateway['handleMessage']>[1];

function msg(value: unknown): ClientMessage {
  return value as ClientMessage;
}

interface HandshakeInput {
  headers?: Record<string, string>;
  auth?: Record<string, unknown>;
  query?: Record<string, unknown>;
}

function createClient(handshake: HandshakeInput = {}) {
  const rooms = new Set<string>();
  const client = {
    id: 'socket-1',
    data: {} as Record<string, unknown>,
    handshake: {
      headers: handshake.headers ?? {},
      auth: handshake.auth,
      query: handshake.query ?? {},
    },
    rooms,
    emit: jest.fn(),
    disconnect: jest.fn(),
    join: jest.fn((room: string) => {
      rooms.add(room);
      return Promise.resolve();
    }),
    leave: jest.fn((room: string) => {
      rooms.delete(room);
      return Promise.resolve();
    }),
  };
  return client;
}

function asSocket(client: ReturnType<typeof createClient>): TestSocket {
  return client as unknown as TestSocket;
}

function createServerMock() {
  const roomEmit = jest.fn();
  const server = {
    to: jest.fn(() => ({ emit: roomEmit })),
    emit: jest.fn(),
    roomEmit,
  };
  return server;
}

describe('EventsGateway', () => {
  let gateway: EventsGateway;
  let authService: { validateApiKey: jest.Mock };
  let server: ReturnType<typeof createServerMock>;

  beforeEach(() => {
    authService = { validateApiKey: jest.fn() };
    gateway = new EventsGateway(authService as unknown as AuthService);
    server = createServerMock();
    (gateway as unknown as { server: unknown }).server = server;

    // Silence gateway logging during tests
    const logger = (gateway as unknown as { logger: { log: jest.Mock; warn: jest.Mock; debug: jest.Mock } }).logger;
    logger.log = jest.fn();
    logger.warn = jest.fn();
    logger.debug = jest.fn();
  });

  describe('connection authentication', () => {
    it('rejects a client that provides no API key', async () => {
      const client = createClient();

      await gateway.handleConnection(asSocket(client));

      expect(authService.validateApiKey).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({ type: 'error', code: 'UNAUTHORIZED' }),
      );
      expect(client.disconnect).toHaveBeenCalled();
    });

    it('prefers the socket.io auth payload over header and query', async () => {
      authService.validateApiKey.mockResolvedValue({ name: 'Key' });
      const client = createClient({
        headers: { 'x-api-key': 'header-key' },
        auth: { apiKey: 'auth-key' },
        query: { apiKey: 'query-key' },
      });

      await gateway.handleConnection(asSocket(client));

      expect(authService.validateApiKey).toHaveBeenCalledWith('auth-key');
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('falls back to the X-API-Key header when no auth payload is sent', async () => {
      authService.validateApiKey.mockResolvedValue({ name: 'Key' });
      const client = createClient({
        headers: { 'x-api-key': 'header-key' },
        query: { apiKey: 'query-key' },
      });

      await gateway.handleConnection(asSocket(client));

      expect(authService.validateApiKey).toHaveBeenCalledWith('header-key');
    });

    it('falls back to the legacy query param as a last resort', async () => {
      authService.validateApiKey.mockResolvedValue({ name: 'Key' });
      const client = createClient({ query: { apiKey: 'query-key' } });

      await gateway.handleConnection(asSocket(client));

      expect(authService.validateApiKey).toHaveBeenCalledWith('query-key');
    });

    it('rejects an invalid API key', async () => {
      authService.validateApiKey.mockResolvedValue(null);
      const client = createClient({ auth: { apiKey: 'bad-key' } });

      await gateway.handleConnection(asSocket(client));

      expect(client.emit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({ type: 'error', code: 'UNAUTHORIZED' }),
      );
      expect(client.disconnect).toHaveBeenCalled();
      expect(client.data.apiKey).toBeUndefined();
    });

    it('rejects the connection when validation throws', async () => {
      authService.validateApiKey.mockRejectedValue(new Error('boom'));
      const client = createClient({ auth: { apiKey: 'key' } });

      await gateway.handleConnection(asSocket(client));

      expect(client.emit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({ type: 'error', code: 'UNAUTHORIZED' }),
      );
      expect(client.disconnect).toHaveBeenCalled();
    });

    it('stores the validated key info on the socket on success', async () => {
      const key = { name: 'Dashboard', role: 'admin' };
      authService.validateApiKey.mockResolvedValue(key);
      const client = createClient({ auth: { apiKey: 'good-key' } });

      await gateway.handleConnection(asSocket(client));

      expect(client.data.apiKey).toBe(key);
      expect(client.emit).not.toHaveBeenCalled();
      expect(client.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('message protocol', () => {
    it('returns INVALID_MESSAGE for an unknown message type', () => {
      const client = createClient();

      const response = gateway.handleMessage(asSocket(client), msg({ type: 'nope' }));

      expect(response).toEqual(expect.objectContaining({ type: 'error', code: 'INVALID_MESSAGE' }));
    });

    it('rejects subscribe without a sessionId', () => {
      const client = createClient();

      const response = gateway.handleMessage(
        asSocket(client),
        msg({
          type: 'subscribe',
          events: ['*'],
        }),
      );

      expect(response).toEqual(expect.objectContaining({ type: 'error', code: 'INVALID_SESSION' }));
    });

    it('rejects subscribe with an empty events array', () => {
      const client = createClient();

      const response = gateway.handleMessage(asSocket(client), {
        type: 'subscribe',
        sessionId: 'sess-1',
        events: [],
      });

      expect(response).toEqual(expect.objectContaining({ type: 'error', code: 'INVALID_EVENTS' }));
    });

    it('rejects subscribe when no event is subscribable', () => {
      const client = createClient();

      const response = gateway.handleMessage(asSocket(client), {
        type: 'subscribe',
        sessionId: 'sess-1',
        events: ['not.a.real.event'],
      });

      expect(response).toEqual(expect.objectContaining({ type: 'error', code: 'INVALID_EVENTS' }));
      expect(client.join).not.toHaveBeenCalled();
    });

    it('joins the wildcard room for a valid wildcard subscribe', () => {
      const client = createClient();

      const response = gateway.handleMessage(asSocket(client), {
        type: 'subscribe',
        sessionId: 'sess-1',
        events: ['*'],
        requestId: 'req-1',
      });

      expect(response).toEqual(expect.objectContaining({ type: 'subscribed', sessionId: 'sess-1', events: ['*'] }));
      expect(client.join).toHaveBeenCalledWith('session:sess-1:*');
    });

    it('keeps only valid events from a mixed subscribe list', () => {
      const client = createClient();

      const response = gateway.handleMessage(asSocket(client), {
        type: 'subscribe',
        sessionId: 'sess-2',
        events: ['session.status', 'bogus.event'],
      });

      expect(response).toEqual(expect.objectContaining({ type: 'subscribed', events: ['session.status'] }));
      expect(client.join).toHaveBeenCalledWith('session:sess-2:session.status');
      expect(client.join).not.toHaveBeenCalledWith('session:sess-2:bogus.event');
    });

    it('leaves every room belonging to a session on unsubscribe', () => {
      const client = createClient();

      gateway.handleMessage(asSocket(client), {
        type: 'subscribe',
        sessionId: 'sess-1',
        events: ['session.status', 'message.received'],
      });

      const response = gateway.handleMessage(asSocket(client), {
        type: 'unsubscribe',
        sessionId: 'sess-1',
      });

      expect(response).toEqual(expect.objectContaining({ type: 'unsubscribed', sessionId: 'sess-1' }));
      expect(client.leave).toHaveBeenCalledWith('session:sess-1:session.status');
      expect(client.leave).toHaveBeenCalledWith('session:sess-1:message.received');
      expect(client.rooms.size).toBe(0);
    });

    it('responds to ping with a pong carrying the requestId', () => {
      const client = createClient();

      const response = gateway.handleMessage(asSocket(client), { type: 'ping', requestId: 'req-9' });

      expect(response).toEqual(expect.objectContaining({ type: 'pong', requestId: 'req-9' }));
    });
  });

  describe('event emission', () => {
    it('emits session status to session and wildcard rooms', () => {
      gateway.emitSessionStatus('sess-1', 'ready', { phone: '2120000000' });

      expect(server.to).toHaveBeenCalledWith('session:sess-1:session.status');
      expect(server.to).toHaveBeenCalledWith('session:sess-1:*');
      expect(server.to).toHaveBeenCalledWith('session:*:session.status');
      expect(server.to).toHaveBeenCalledWith('session:*:*');
      expect(server.roomEmit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({
          type: 'event',
          payload: expect.objectContaining({
            event: 'session.status',
            sessionId: 'sess-1',
            data: expect.objectContaining({ status: 'ready', phone: '2120000000' }) as unknown,
          }) as unknown,
        }),
      );
    });

    it('emits a QR code update on the session.qr room', () => {
      gateway.emitQRCode('sess-1', 'data:image/png;base64,abc');

      expect(server.to).toHaveBeenCalledWith('session:sess-1:session.qr');
      expect(server.roomEmit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({
          payload: expect.objectContaining({ event: 'session.qr', sessionId: 'sess-1' }) as unknown,
        }),
      );
    });

    it('emits message acknowledgements with ack details', () => {
      gateway.emitMessageAck('sess-1', { messageId: 'm-1', ack: 3, ackName: 'delivered' });

      expect(server.to).toHaveBeenCalledWith('session:sess-1:message.ack');
      expect(server.roomEmit).toHaveBeenCalledWith(
        'message',
        expect.objectContaining({
          payload: expect.objectContaining({
            event: 'message.ack',
            sessionId: 'sess-1',
            data: { messageId: 'm-1', ack: 3, ackName: 'delivered' },
          }) as unknown,
        }),
      );
    });

    it('broadcasts webhook delivery status without session context', () => {
      gateway.emitWebhookStatus('wh-1', false, 'timeout');

      expect(server.emit).toHaveBeenCalledWith(
        'webhook:delivery',
        expect.objectContaining({ webhookId: 'wh-1', success: false, error: 'timeout' }),
      );
    });
  });
});
