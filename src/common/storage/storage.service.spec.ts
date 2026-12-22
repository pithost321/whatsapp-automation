import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { StorageService } from './storage.service';

// archiver/tar-stream ship ESM-only builds that Jest (CJS) cannot parse. They are
// only used by the export/import stream helpers, which these tests do not exercise.
jest.mock('archiver', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('tar-stream', () => ({ __esModule: true }));

function createConfigService(overrides: Record<string, unknown> = {}): ConfigService {
  return {
    get: jest.fn((key: string) => (key in overrides ? overrides[key] : undefined)),
  } as unknown as ConfigService;
}

describe('StorageService', () => {
  let localPath: string;
  let service: StorageService;

  beforeEach(() => {
    localPath = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-storage-'));
    service = new StorageService(createConfigService({ 'storage.type': 'local', 'storage.localPath': localPath }));
  });

  afterEach(() => {
    fs.rmSync(localPath, { recursive: true, force: true });
  });

  it('defaults to local storage when no type is configured', () => {
    const svc = new StorageService(
      createConfigService({ 'storage.localPath': fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-default-')) }),
    );
    expect(svc.getCurrentStorageType()).toBe('local');
    expect(svc.isS3Available()).toBe(false);
  });

  it('writes and reads a file inside the storage root', async () => {
    await service.putFile('nested/file.txt', Buffer.from('hello'));

    const content = await service.getFile('nested/file.txt');
    expect(content.toString()).toBe('hello');
  });

  it('rejects writes that escape the storage root (tar-slip)', async () => {
    await expect(service.putFile('../escape.txt', Buffer.from('x'))).rejects.toThrow(/outside storage root/);

    const escaped = path.join(path.dirname(localPath), 'escape.txt');
    expect(fs.existsSync(escaped)).toBe(false);
  });

  it('rejects absolute paths that escape the storage root', async () => {
    const outside = path.join(os.tmpdir(), 'openwa-abs-escape.txt');
    await expect(service.putFile(outside, Buffer.from('x'))).rejects.toThrow(/outside storage root/);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('rejects reads that escape the storage root', async () => {
    await expect(service.getFile('../../secret.txt')).rejects.toThrow(/outside storage root/);
  });

  it('rejects traversal hidden in a nested relative path', async () => {
    await expect(service.getFile('a/../../escape.txt')).rejects.toThrow(/outside storage root/);
  });

  it('rejects traversal across a sibling directory', async () => {
    await expect(service.putFile('sub/../../../outside.txt', Buffer.from('x'))).rejects.toThrow(/outside storage root/);
  });

  it('reports file counts for files inside the root', async () => {
    await service.putFile('one.txt', Buffer.from('12345'));
    await service.putFile('dir/two.txt', Buffer.from('67'));

    const counts = await service.getFileCount();
    expect(counts.count).toBe(2);
    expect(counts.sizeBytes).toBe(7);
  });
});
