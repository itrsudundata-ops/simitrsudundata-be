import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const shared = require('../../../packages/shared/dist/index.js');
const { normalizeBcryptHash, verifyPasswordHash, hashPassword } = require('../dist/auth/auth.service.js');
const { SimgosCryptoService } = require('../dist/common/simgos-crypto.service.js');
const { TotpService } = require('../dist/security/totp.service.js');
const { OpsService } = require('../dist/modules/ops/ops.service.js');
const { invStockMilli, invMilliToQty } = require('../dist/modules/inventory/inventory.helpers.js');
const { buildOpenApiSpec } = require('../dist/security/openapi.js');

describe('KPI Calculation Engine', () => {
  it('calculates higher_better accurately and applies cap', () => {
    const ok = shared.calcKpiAchievement('higher_better', 100, 90, 20, 120);
    assert.equal(ok.ach, 90);
    assert.equal(ok.score, 18);

    const capped = shared.calcKpiAchievement('higher_better', 100, 150, 20, 120);
    assert.equal(capped.ach, 120);
    assert.equal(capped.score, 24);
  });

  it('calculates lower_better accurately and handles zero actual safely', () => {
    const good = shared.calcKpiAchievement('lower_better', 4, 2, 25, 120);
    assert.equal(good.ach, 120); // 4/2 = 200% capped at 120%
    assert.equal(good.score, 30);

    const slow = shared.calcKpiAchievement('lower_better', 4, 8, 25, 120);
    assert.equal(slow.ach, 50);
    assert.equal(slow.score, 12.5);

    const zeroActual = shared.calcKpiAchievement('lower_better', 4, 0, 25, 120);
    assert.equal(zeroActual.ach, 120);
  });
});

describe('ACL Granular Guards', () => {
  it('grants full access to Admin regardless of explicit list', () => {
    assert.equal(shared.aclCanUser('Admin', [], 'tickets.delete'), true);
    assert.equal(shared.aclCanUser('Admin', [], 'inventory_audit.view'), true);
  });

  it('blocks Viewer from edit/delete and isolates inventory_reporter', () => {
    const viewerPerms = shared.aclDefaultPermissions('Viewer');
    assert.equal(shared.aclCanUser('Viewer', viewerPerms, 'tickets.view'), true);
    assert.equal(shared.aclCanUser('Viewer', viewerPerms, 'tickets.delete'), false);

    assert.equal(shared.aclCanUser('Petugas', ['inventory.view'], 'inventory_assets.view'), true);
    assert.equal(shared.aclCanUser('Petugas', ['inventory.view'], 'inventory_reporter.view'), false);
    assert.equal(shared.aclCanUser('Petugas', ['inventory_reporter.view'], 'inventory_reporter.view'), true);
  });

  it('validates permissions and auto-adds parent view permission', () => {
    const res = shared.aclValidatePermissions(['tickets.edit']);
    assert.ok(res.includes('tickets.edit'));
    assert.ok(res.includes('tickets.view'));
    assert.throws(() => shared.aclValidatePermissions(['nonexistent.perm']));
  });

  it('provides valid ACL presets for all 9 hospital IT & leadership roles', () => {
    const expected = [
      'Admin', 'IT Developer', 'IT Implementor', 'IT Support', 'IT Hardware',
      'IT Jaringan', 'Kepala Ruangan', 'Kepala Tim', 'Kepala Bidang',
    ];
    for (const r of expected) {
      const preset = shared.findRolePreset(r);
      assert.ok(preset, `Missing preset for ${r}`);
      const perms = shared.aclDefaultPermissions(r);
      assert.ok(perms.length > 0, `Empty perms for ${r}`);
      const validated = shared.aclValidatePermissions(perms);
      assert.ok(validated.length >= perms.length);
    }
  });
});

describe('PHP bcrypt $2y$ Password Compatibility', () => {
  it('normalizes $2y$ hash to $2b$ and verifies plain password', () => {
    const hash = hashPassword('RahasiaRSUD2026!');
    const phpStyleHash = hash.replace(/^\$2[ab]\$/, '$2y$');
    assert.equal(normalizeBcryptHash(phpStyleHash).startsWith('$2b$'), true);
    assert.equal(verifyPasswordHash('RahasiaRSUD2026!', phpStyleHash), true);
    assert.equal(verifyPasswordHash('Salah!', phpStyleHash), false);
  });
});

describe('SIMGOS AES-256-GCM Format', () => {
  it('encrypts/decrypts using 12-byte IV + 16-byte tag + ciphertext and handles wrong key gracefully', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simita-test-'));
    const keyPath1 = path.join(tmpDir, 'k1.key');
    const keyPath2 = path.join(tmpDir, 'k2.key');
    fs.writeFileSync(keyPath1, crypto.randomBytes(32));
    fs.writeFileSync(keyPath2, crypto.randomBytes(32));

    const prev = process.env.SIMGOS_KEY_PATH;
    try {
      process.env.SIMGOS_KEY_PATH = keyPath1;
      const svc1 = new SimgosCryptoService();
      const enc = svc1.encryptPassword('SimgosPass#99');
      const decOk = svc1.decryptPassword(enc);
      assert.equal(decOk.ok, true);
      assert.equal(decOk.password, 'SimgosPass#99');

      process.env.SIMGOS_KEY_PATH = keyPath2;
      const svc2 = new SimgosCryptoService();
      const decBad = svc2.decryptPassword(enc);
      assert.equal(decBad.ok, false);
      assert.ok(decBad.warning && decBad.warning.length > 5);
    } finally {
      process.env.SIMGOS_KEY_PATH = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('TOTP 2FA (RFC 6238)', () => {
  it('generates valid secret, verifies current code, rejects invalid code', () => {
    const svc = new TotpService(null);
    const secret = svc.generateSecret();
    assert.ok(secret.length >= 24);
    const uri = svc.buildOtpAuthUri(secret, 'admin');
    assert.ok(uri.startsWith('otpauth://totp/'));
    const step = Math.floor(Date.now() / 1000 / 30);
    const currentCode = svc.hotp(secret, step);
    assert.equal(svc.verifyCode(secret, currentCode), true);
    assert.equal(svc.verifyCode(secret, '000000' === currentCode ? '999999' : '000000'), false);
    assert.equal(svc.verifyCode(secret, 'abc'), false);
  });
});

describe('SLA Elapsed Hours & Stock Milli-Unit Arithmetic', () => {
  it('distinguishes 24h vs office business hours', () => {
    const ops = new OpsService(null, null, null, null);
    // Saturday 08:00 to Sunday 08:00 WITA = 24h in 24h mode, 0h in office mode!
    const startMs = Date.parse('2026-12-19T08:00:00+08:00');
    const endMs = Date.parse('2026-12-20T08:00:00+08:00');
    assert.equal(ops.calcElapsedHours('2026-12-19', '08:00', '24h', endMs), 24);
    assert.equal(ops.calcElapsedHours('2026-12-19', '08:00', 'office', endMs), 0);
    assert.ok(startMs < endMs);
  });

  it('prevents floating-point drift on stock quantities', () => {
    const m = invStockMilli('0.1') + invStockMilli('0.2');
    assert.equal(m, 300);
    assert.equal(invMilliToQty(m), '0.300');
  });
});

describe('OpenAPI 3.0 Spec Integrity', () => {
  it('exports valid OpenAPI spec covering core endpoints', () => {
    const spec = buildOpenApiSpec();
    assert.equal(spec.openapi, '3.0.3');
    assert.ok('/api/health' in spec.paths);
    assert.ok('/api/auth/login' in spec.paths);
    assert.ok('/api/rpc' in spec.paths);
    assert.ok('/api/backup/download/{filename}' in spec.paths);
  });
});
