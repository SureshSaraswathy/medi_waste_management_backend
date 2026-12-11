import { ArgumentsHost, BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CustomExceptionFilter } from './custom-exception.filter';
import { duplicateConflict, inProgressConflict, mapGenerationDbError } from '../../modules/barcode-label/application/services/bag-range.util';

function run(exception: unknown) {
  const captured: { status?: number; body?: any } = {};
  const res: any = { status(c: number) { captured.status = c; return res; }, json(b: any) { captured.body = b; return res; } };
  const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ url: '/api/v1/x' }) }) } as unknown as ArgumentsHost;
  new CustomExceptionFilter().catch(exception, host);
  return captured;
}

describe('CustomExceptionFilter', () => {
  const baseKeys = ['message', 'path', 'statusCode', 'success', 'timestamp'];

  it('existing responses keep exactly the same shape (plain, array message, string)', () => {
    const a = run(new NotFoundException('missing'));
    expect(Object.keys(a.body).sort()).toEqual(baseKeys);
    expect(a.body.message).toBe('missing');
    const v = run(new BadRequestException(['a must be a string', 'b must be a uuid']));
    expect(Object.keys(v.body).sort()).toEqual(baseKeys);
    expect(v.body.message).toEqual(['a must be a string', 'b must be a uuid']);
    expect(v.status).toBe(400);
  });

  it('an object response WITHOUT the opt-in marker is not widened (e.g. entitlement 403 with a code)', () => {
    const e = run(new ForbiddenException({ success: false, code: 'FEATURE_NOT_LICENSED', message: 'not in plan', feature: 'X' }));
    expect(Object.keys(e.body).sort()).toEqual(baseKeys);
    expect(e.body.code).toBeUndefined();
    expect(e.body.feature).toBeUndefined();
    expect(e.status).toBe(403);
  });

  it('Generate Bag duplicate conflict exposes code, firstConflict, duplicates, duplicateCount', () => {
    const dup = { barcodeValue: '0000009501010', sequenceNumber: 9501010, role: 'START' as const, isDeleted: false, status: 'Active', companyId: 'c', hcfCode: 'h' };
    const r = run(duplicateConflict([dup], 1));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('BARCODE_ALREADY_EXISTS');
    expect(r.body.firstConflict.barcodeValue).toBe('0000009501010');
    expect(r.body.duplicates).toHaveLength(1);
    expect(r.body.duplicateCount).toBe(1);
    expect(r.body.structuredError).toBeUndefined(); // the marker itself is never exposed
    expect(r.body.success).toBe(false);
    expect(r.body.message).toContain('Generation stopped');
    expect(Object.keys(r.body)).toEqual(expect.arrayContaining(baseKeys));
  });

  it('Bulk Collection refusals expose violations, violationCount, notPending and minimumTotalKg (opt-in only)', () => {
    const violations = [{ barcode: '0000015000001', code: 'ALREADY_COLLECTED', message: 'This barcode has already been collected and cannot be collected again.' }];
    const r = run(new ConflictException({ structuredError: true, success: false, code: 'BARCODE_ALREADY_COLLECTED', message: 'x', violationCount: 1, violations }));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('BARCODE_ALREADY_COLLECTED');
    expect(r.body.violationCount).toBe(1);
    expect(r.body.violations).toEqual(violations);
    expect(r.body.structuredError).toBeUndefined();
    const c = run(new ConflictException({ structuredError: true, success: false, code: 'BATCH_NOT_CANCELLABLE', message: 'x', notPending: [{ barcode: 'A0001', status: 'Collected' }] }));
    expect(c.body.notPending).toEqual([{ barcode: 'A0001', status: 'Collected' }]);
    const w = run(new BadRequestException({ structuredError: true, success: false, code: 'WEIGHT_TOO_SMALL_FOR_BARCODES', message: 'x', minimumTotalKg: '0.40' }));
    expect(w.body.minimumTotalKg).toBe('0.40');
    // without the opt-in marker nothing is added
    const plain = run(new ConflictException({ success: false, code: 'X', message: 'x', violations }));
    expect(Object.keys(plain.body).sort()).toEqual(baseKeys);
    expect(plain.body.violations).toBeUndefined();
  });

  it('every field a Bulk Collection error carries reaches the client (nothing is silently dropped)', async () => {
    // build the real errors and check that each of their machine-readable fields appears in the filtered body
    const { BarcodeReuseGuard } = await import('../../modules/waste-collection/application/services/barcode-reuse.guard');
    const real = BarcodeReuseGuard.toException({ ok: false, labels: [], wasteColor: null, violations: [{ barcode: 'A0001', code: 'ALREADY_COLLECTED', message: 'm' }] });
    const body = run(real).body;
    const sent = real.getResponse() as Record<string, unknown>;
    for (const key of Object.keys(sent)) {
      if (key === 'structuredError') continue;
      expect(body[key]).toBeDefined();
    }
  });

  it('lock busy exposes code and retryAfterSeconds', () => {
    const r = run(inProgressConflict());
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('GENERATION_IN_PROGRESS');
    expect(r.body.retryAfterSeconds).toBe(3);
  });

  it('timeout and unique-violation conflicts expose their code', () => {
    expect(run(mapGenerationDbError({ code: '57014' })).body.code).toBe('GENERATION_TIMEOUT');
    expect(run(mapGenerationDbError({ code: '57014' })).status).toBe(503);
    expect(run(mapGenerationDbError({ code: '23505' })).body.code).toBe('BARCODE_CONFLICT');
  });

  it('a plain ConflictException (other features) is unchanged', () => {
    const r = run(new ConflictException('Barcode already exists'));
    expect(Object.keys(r.body).sort()).toEqual(baseKeys);
  });
});
