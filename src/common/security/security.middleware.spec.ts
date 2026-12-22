import {
  SecurityMiddleware,
  sanitizeString,
  isValidSessionName,
  isValidChatId,
  isValidPhoneNumber,
  maskSensitiveData,
  SecurityConfig,
} from './security.middleware';

type Headers = Record<string, unknown>;

function createRequest(headers: Headers = {}): { headers: Headers } {
  return { headers };
}

function createResponse() {
  return {
    setHeader: jest.fn(),
    removeHeader: jest.fn(),
  };
}

describe('SecurityMiddleware', () => {
  let middleware: SecurityMiddleware;

  beforeEach(() => {
    middleware = new SecurityMiddleware();
  });

  it('generates a request id when none is supplied', () => {
    const req = createRequest();
    const res = createResponse();
    const next = jest.fn();

    middleware.use(req as never, res as never, next);

    expect(typeof req.headers['x-request-id']).toBe('string');
    expect(req.headers['x-request-id']).toHaveLength(36);
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', req.headers['x-request-id']);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('preserves a caller-supplied request id for tracing', () => {
    const req = createRequest({ 'x-request-id': 'trace-123' });
    const res = createResponse();
    const next = jest.fn();

    middleware.use(req as never, res as never, next);

    expect(req.headers['x-request-id']).toBe('trace-123');
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', 'trace-123');
    expect(next).toHaveBeenCalled();
  });

  it('applies hardening headers and drops the server fingerprint', () => {
    const res = createResponse();

    middleware.use(createRequest() as never, res as never, jest.fn());

    expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(res.setHeader).toHaveBeenCalledWith('X-Frame-Options', 'DENY');
    expect(res.setHeader).toHaveBeenCalledWith('X-XSS-Protection', '1; mode=block');
    expect(res.removeHeader).toHaveBeenCalledWith('X-Powered-By');
  });
});

describe('sanitizeString', () => {
  it('escapes HTML metacharacters', () => {
    expect(sanitizeString(`<script>alert("x")</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;&#x2F;script&gt;',
    );
  });

  it('escapes quotes and backticks', () => {
    expect(sanitizeString(`it's a \`template\``)).toBe('it&#x27;s a &#x60;template&#x60;');
  });

  it('leaves non-string values untouched', () => {
    const obj = { a: 1 };
    expect(sanitizeString(obj as unknown as string)).toBe(obj);
    expect(sanitizeString(42 as unknown as string)).toBe(42);
  });

  it('escapes forward and back slashes', () => {
    expect(sanitizeString('a/b\\c')).toBe('a&#x2F;b&#x5C;c');
  });
});

describe('isValidSessionName', () => {
  it('accepts 3-50 char names with letters, digits, hyphen and underscore', () => {
    expect(isValidSessionName('abc')).toBe(true);
    expect(isValidSessionName('my-session_01')).toBe(true);
    expect(isValidSessionName('A'.repeat(50))).toBe(true);
  });

  it('rejects names that are too short, too long, or malformed', () => {
    expect(isValidSessionName('ab')).toBe(false);
    expect(isValidSessionName('A'.repeat(51))).toBe(false);
    expect(isValidSessionName('bad name')).toBe(false);
    expect(isValidSessionName('name/../etc')).toBe(false);
    expect(isValidSessionName('')).toBe(false);
  });
});

describe('isValidChatId', () => {
  it('accepts individual and group chat ids', () => {
    expect(isValidChatId('212782686776@c.us')).toBe(true);
    expect(isValidChatId('123456789@g.us')).toBe(true);
  });

  it('rejects malformed chat ids', () => {
    expect(isValidChatId('212782686776')).toBe(false);
    expect(isValidChatId('@c.us')).toBe(false);
    expect(isValidChatId('abc@c.us')).toBe(false);
    expect(isValidChatId('212782686776@p.us')).toBe(false);
    expect(isValidChatId('123-456@g.us')).toBe(false);
  });
});

describe('isValidPhoneNumber', () => {
  it('accepts 10-15 digit numbers', () => {
    expect(isValidPhoneNumber('2127826867')).toBe(true);
    expect(isValidPhoneNumber('212782686776')).toBe(true);
    expect(isValidPhoneNumber('123456789012345')).toBe(true);
  });

  it('rejects numbers with the wrong length or separators', () => {
    expect(isValidPhoneNumber('123456789')).toBe(false);
    expect(isValidPhoneNumber('1234567890123456')).toBe(false);
    expect(isValidPhoneNumber('+2127826867')).toBe(false);
    expect(isValidPhoneNumber('212-782-6867')).toBe(false);
  });
});

describe('maskSensitiveData', () => {
  it('keeps a visible prefix and masks the rest', () => {
    const masked = maskSensitiveData('owa_k1_deadbeefcafe');
    expect(masked.startsWith('owa_')).toBe(true);
    expect(masked).not.toContain('deadbeefcafe');
    expect(masked).toContain('*');
  });

  it('caps the masked run at 8 asterisks', () => {
    expect(maskSensitiveData('a'.repeat(50), 4)).toBe('aaaa' + '*'.repeat(8));
  });

  it('masks short or empty values entirely', () => {
    expect(maskSensitiveData('')).toBe('***');
    expect(maskSensitiveData('abc')).toBe('***');
    expect(maskSensitiveData('abcd')).toBe('***');
  });
});

describe('SecurityConfig', () => {
  it('exposes the API key format constants', () => {
    expect(SecurityConfig.apiKey.prefix).toBe('owa_k1_');
    expect(SecurityConfig.apiKey.hashAlgorithm).toBe('sha256');
    expect(SecurityConfig.apiKey.randomBytes).toBe(32);
  });

  it('keeps rate limits monotonic across windows', () => {
    const { short, medium, long } = SecurityConfig.rateLimit;
    expect(short.ttl).toBeLessThan(medium.ttl);
    expect(medium.ttl).toBeLessThan(long.ttl);
    expect(short.limit).toBeLessThan(medium.limit);
    expect(medium.limit).toBeLessThan(long.limit);
  });
});
