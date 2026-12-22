import { FindOperator, Repository } from 'typeorm';
import { AuditService } from './audit.service';
import { ApiKey } from '../auth/entities/api-key.entity';
import { AuditAction, AuditLog, AuditSeverity } from './entities/audit-log.entity';

interface RepoMock {
  create: jest.Mock;
  save: jest.Mock;
  findAndCount: jest.Mock;
  find: jest.Mock;
  delete: jest.Mock;
}

function createRepo(): RepoMock {
  return {
    create: jest.fn((input: Record<string, unknown>) => input),
    save: jest.fn((input: Record<string, unknown>) => Promise.resolve(input)),
    findAndCount: jest.fn().mockResolvedValue([[], 0]),
    find: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
  };
}

function callArg(mock: jest.Mock, index = 0): unknown {
  const calls = (mock as unknown as { mock: { calls: unknown[][] } }).mock.calls;
  return calls[0]?.[index];
}

function firstQuery(mock: jest.Mock): {
  where: Record<string, unknown>;
  order: Record<string, string>;
  take: number;
  skip: number;
} {
  return callArg(mock) as {
    where: Record<string, unknown>;
    order: Record<string, string>;
    take: number;
    skip: number;
  };
}

describe('AuditService', () => {
  let repo: RepoMock;
  let service: AuditService;

  beforeEach(() => {
    repo = createRepo();
    service = new AuditService(repo as unknown as Repository<AuditLog>);
  });

  describe('log', () => {
    it('persists a record with the supplied action and context', async () => {
      const saved = await service.log(AuditAction.SESSION_STARTED, {
        apiKey: { id: 'key-1', name: 'Dashboard' } as ApiKey,
        sessionId: 'sess-1',
        sessionName: 'main',
        ipAddress: '1.2.3.4',
        userAgent: 'jest',
        method: 'POST',
        path: '/api/sessions',
        statusCode: 201,
        metadata: { note: 'ok' },
        errorMessage: 'boom',
      });

      expect(repo.create).toHaveBeenCalledTimes(1);
      expect(callArg(repo.create)).toEqual(
        expect.objectContaining({
          action: AuditAction.SESSION_STARTED,
          severity: AuditSeverity.INFO,
          apiKeyId: 'key-1',
          apiKeyName: 'Dashboard',
          sessionId: 'sess-1',
          sessionName: 'main',
          ipAddress: '1.2.3.4',
          userAgent: 'jest',
          method: 'POST',
          path: '/api/sessions',
          statusCode: 201,
          metadata: { note: 'ok' },
          errorMessage: 'boom',
        }),
      );
      expect(repo.save).toHaveBeenCalledTimes(1);
      expect(saved).toEqual(callArg(repo.create));
    });

    it('defaults missing context fields to null', async () => {
      await service.log(AuditAction.API_KEY_AUTH_FAILED);

      expect(callArg(repo.create)).toEqual({
        action: AuditAction.API_KEY_AUTH_FAILED,
        severity: AuditSeverity.INFO,
        apiKeyId: null,
        apiKeyName: null,
        sessionId: null,
        sessionName: null,
        ipAddress: null,
        userAgent: null,
        method: null,
        path: null,
        statusCode: null,
        metadata: null,
        errorMessage: null,
      });
    });

    it('allows an explicit severity override', async () => {
      await service.log(AuditAction.WEBHOOK_FAILED, {}, AuditSeverity.ERROR);

      expect(callArg(repo.create)).toEqual(expect.objectContaining({ severity: AuditSeverity.ERROR }));
    });

    it.each([
      ['logInfo', AuditSeverity.INFO],
      ['logWarn', AuditSeverity.WARN],
      ['logError', AuditSeverity.ERROR],
    ] as const)('%s writes with the %s severity', async (method, severity) => {
      await service[method](AuditAction.MESSAGE_SENT, { sessionId: 'sess-9' });

      expect(callArg(repo.create)).toEqual(expect.objectContaining({ severity, sessionId: 'sess-9' }));
    });
  });

  describe('findAll', () => {
    it('applies no filters and defaults to 50 rows newest first', async () => {
      await service.findAll();

      const query = firstQuery(repo.findAndCount);
      expect(query.where).toEqual({});
      expect(query.order).toEqual({ createdAt: 'DESC' });
      expect(query.take).toBe(50);
      expect(query.skip).toBe(0);
    });

    it('filters by action, api key, session and severity', async () => {
      await service.findAll({
        action: AuditAction.API_KEY_CREATED,
        apiKeyId: 'key-1',
        sessionId: 'sess-1',
        severity: AuditSeverity.WARN,
      });

      expect(firstQuery(repo.findAndCount).where).toEqual({
        action: AuditAction.API_KEY_CREATED,
        apiKeyId: 'key-1',
        sessionId: 'sess-1',
        severity: AuditSeverity.WARN,
      });
    });

    it('restricts to a date range when both bounds are given', async () => {
      const startDate = new Date('2026-01-01T00:00:00.000Z');
      const endDate = new Date('2026-01-31T00:00:00.000Z');

      await service.findAll({ startDate, endDate });

      const operator = firstQuery(repo.findAndCount).where.createdAt as FindOperator<Date>;
      expect(operator).toBeInstanceOf(FindOperator);
      expect(operator.type).toBe('between');
      expect(operator.value).toEqual([startDate, endDate]);
    });

    it('ignores a lone start date so an open-ended query is not silently bounded', async () => {
      await service.findAll({ startDate: new Date('2026-01-01T00:00:00.000Z') });

      expect('createdAt' in firstQuery(repo.findAndCount).where).toBe(false);
    });

    it('honours custom limit and offset', async () => {
      await service.findAll({ limit: 5, offset: 20 });

      const query = firstQuery(repo.findAndCount);
      expect(query.take).toBe(5);
      expect(query.skip).toBe(20);
    });

    it('returns the repository rows and total', async () => {
      const rows = [{ id: 'log-1' }] as AuditLog[];
      repo.findAndCount.mockResolvedValue([rows, 1]);

      await expect(service.findAll()).resolves.toEqual({ data: rows, total: 1 });
    });
  });

  describe('recent lookups', () => {
    it('loads the newest 10 entries for an api key by default', async () => {
      await service.getRecentByApiKey('key-1');

      expect(firstQuery(repo.find)).toEqual({
        where: { apiKeyId: 'key-1' },
        order: { createdAt: 'DESC' },
        take: 10,
      });
    });

    it('loads the newest entries for a session with a custom limit', async () => {
      await service.getRecentBySession('sess-2', 3);

      expect(firstQuery(repo.find)).toEqual({
        where: { sessionId: 'sess-2' },
        order: { createdAt: 'DESC' },
        take: 3,
      });
    });
  });

  describe('cleanup', () => {
    it('deletes entries older than the retention window', async () => {
      const before = Date.now();
      const deleted = await service.cleanup(30);
      const after = Date.now();

      const where = callArg(repo.delete) as { createdAt: FindOperator<Date> };
      const cutoff = where.createdAt.value;
      expect(where.createdAt.type).toBe('lessThan');
      expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 30 * 86400000 - 5);
      expect(cutoff.getTime()).toBeLessThanOrEqual(after - 30 * 86400000 + 5);
      expect(deleted).toBe(1);
    });

    it('returns 0 when the driver reports no affected rows', async () => {
      repo.delete.mockResolvedValue({ affected: undefined });

      await expect(service.cleanup()).resolves.toBe(0);
    });

    it('defaults to a 30 day retention window', async () => {
      await service.cleanup();

      const where = callArg(repo.delete) as { createdAt: FindOperator<Date> };
      const ageMs = Date.now() - where.createdAt.value.getTime();
      expect(ageMs).toBeGreaterThan(29 * 86400000);
      expect(ageMs).toBeLessThan(31 * 86400000);
    });
  });
});
