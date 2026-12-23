export function buildOpenApiSpec(): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: {
      title: 'SIMITA v2 API — RSUD Undata Palu',
      version: '2.0.0',
      description:
        'Dokumentasi REST & RPC API Sistem Manajemen IT Terpadu RSUD Undata. Autentikasi menggunakan cookie `HttpOnly` (`simita_session`) atau header `X-Auth-Token`.',
    },
    servers: [{ url: '/', description: 'Server aktif saat ini' }],
    tags: [
      { name: 'Sistem', description: 'Health check & dokumentasi' },
      { name: 'Auth', description: 'Login, Logout, Sesi, Profil & 2FA TOTP' },
      { name: 'RPC', description: 'Dispatcher terpadu untuk seluruh modul SIMITA' },
      { name: 'Ekspor & Backup', description: 'ExcelJS multi-sheet & arsip backup penuh' },
      { name: 'Berkas', description: 'Lampiran bertanda tangan (signed URL)' },
    ],
    components: {
      securitySchemes: {
        cookieAuth: { type: 'apiKey', in: 'cookie', name: 'simita_session' },
        headerAuth: { type: 'apiKey', in: 'header', name: 'X-Auth-Token' },
      },
    },
    paths: {
      '/api/health': {
        get: {
          tags: ['Sistem'],
          summary: 'Health check mendalam (MySQL, disk, backup, Telegram, uptime)',
          responses: { '200': { description: 'Status kesehatan layanan' } },
        },
      },
      '/api/openapi.json': {
        get: {
          tags: ['Sistem'],
          summary: 'Spesifikasi OpenAPI 3.0.3 dalam format JSON',
          responses: { '200': { description: 'Dokumen OpenAPI JSON' } },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login user (bcrypt $2y$/$2b$, rate-limit HTTP 429, opsional 2FA TOTP)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['username', 'password'],
                  properties: {
                    username: { type: 'string', example: 'admin' },
                    password: { type: 'string' },
                    totpCode: { type: 'string', example: '123456', description: 'Wajib bila 2FA aktif' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Berhasil login (Set-Cookie simita_session HttpOnly)' },
            '400': { description: 'Kredensial atau kode 2FA salah' },
            '429': { description: 'Terlalu banyak percobaan login gagal' },
          },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          security: [{ cookieAuth: [] }, { headerAuth: [] }],
          summary: 'Mengambil profil & izin ACL user yang sedang login',
          responses: { '200': { description: 'Data SessionUserDto' }, '401': { description: 'Belum login' } },
        },
      },
      '/api/auth/logout': {
        post: {
          tags: ['Auth'],
          summary: 'Mengakhiri sesi dan menghapus cookie HttpOnly',
          responses: { '201': { description: 'Logout berhasil' } },
        },
      },
      '/api/rpc': {
        post: {
          tags: ['RPC'],
          security: [{ cookieAuth: [] }, { headerAuth: [] }],
          summary: 'Dispatcher fungsi API SIMITA (Tiket, Portal, KB, KPI, Logbook, Evaluasi, Inventaris 15 Tab, Ops/SLA, Audit, Telegram, Backup, Tanda Tangan Digital)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['fn'],
                  properties: {
                    fn: {
                      type: 'string',
                      example: 'portalSmartAssist',
                      description:
                        'Contoh publik: portalInit, portalCreate, portalTrack, portalReview, portalAssetByQr, portalSmartAssist, kbPublicList. Contoh terautentikasi: getBootstrap, saveTicket, kpiGetTicketMetrics, ticketCopyToLogbook, ticketLinkAsset, kbList, opsGetSlaShiftData, opsGetExecutiveDashboard, telegramGetConfig, auditListGlobal, fullBackupRun, fullBackupVerify, sigSave, sigList, inventoryGetData.',
                    },
                    args: { type: 'array', items: {} },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: '{ ok: true, data: ... }' },
            '401': { description: 'Sesi berakhir' },
            '403': { description: 'Akses ACL ditolak' },
          },
        },
      },
      '/api/tickets/evidence/upload': {
        post: {
          tags: ['Berkas'],
          security: [{ cookieAuth: [] }, { headerAuth: [] }],
          summary: 'Upload multipart bukti lampiran tiket (dikompres otomatis dengan sharp)',
          responses: { '201': { description: 'Bukti lampiran tersimpan' } },
        },
      },
      '/api/files/{fileId}': {
        get: {
          tags: ['Berkas'],
          summary: 'Akses berkas bertanda tangan (signed URL + validasi ACL)',
          parameters: [
            { name: 'fileId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'u', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'e', in: 'query', required: true, schema: { type: 'integer' } },
            { name: 's', in: 'query', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Stream berkas' }, '403': { description: 'Signature tidak valid / kedaluwarsa' }, '404': { description: 'File fisik tidak ditemukan' } },
        },
      },
      '/api/export/xlsx': {
        post: {
          tags: ['Ekspor & Backup'],
          security: [{ cookieAuth: [] }, { headerAuth: [] }],
          summary: 'Generate workbook Excel (.xlsx) bergaya dari lembar kerja kustom',
          responses: { '201': { description: 'File .xlsx' } },
        },
      },
      '/api/export/inventory-reports': {
        post: {
          tags: ['Ekspor & Backup'],
          security: [{ cookieAuth: [] }, { headerAuth: [] }],
          summary: 'Ekspor seluruh laporan inventaris menjadi workbook Excel multi-sheet',
          responses: { '201': { description: 'File .xlsx multi-sheet' } },
        },
      },
      '/api/backup/download/{filename}': {
        get: {
          tags: ['Ekspor & Backup'],
          security: [{ cookieAuth: [] }, { headerAuth: [] }],
          summary: 'Unduh arsip backup penuh (.json.gz atau .tar.gz) — khusus Admin',
          parameters: [{ name: 'filename', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'File arsip backup' }, '403': { description: 'Bukan Admin' } },
        },
      },
    },
  };
}

export function buildSwaggerHtml(): string {
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <title>SIMITA v2 — Dokumentasi API (Swagger)</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    body { margin: 0; background: #f1f7f5; }
    .topbar { background: #15514d !important; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({
      url: '/api/openapi.json',
      dom_id: '#swagger-ui',
      presets: [SwaggerUIBundle.presets.apis],
      layout: 'BaseLayout',
      withCredentials: true,
    });
  </script>
</body>
</html>`;
}
