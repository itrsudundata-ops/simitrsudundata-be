import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { AuthService } from './auth/auth.service';
import { StorageService } from './storage/storage.service';
import { TicketsService } from './modules/tickets/tickets.service';
import { PortalService } from './modules/portal/portal.service';
import { PicService } from './modules/pic/pic.service';
import { MasterService } from './modules/master/master.service';
import { KpiService } from './modules/kpi/kpi.service';
import { LogbookService } from './modules/logbook/logbook.service';
import { EvalService } from './modules/eval/eval.service';
import { InventoryCoreService } from './modules/inventory/inventory-core.service';
import { InventoryNetworkService } from './modules/inventory/inventory-network.service';
import { InventoryService } from './modules/inventory/inventory.service';
import { KbService } from './modules/kb/kb.service';
import { OpsService } from './modules/ops/ops.service';
import { AuditService } from './security/audit.service';
import { TelegramService } from './security/telegram.service';
import * as fs from 'node:fs';
import { FullBackupService } from './security/full-backup.service';
import { SignatureService } from './security/signature.service';
import { PrismaService } from './prisma/prisma.service';
import { buildOpenApiSpec, buildSwaggerHtml } from './security/openapi';
import { clearSessionCookie, extractAuthToken, setSessionCookie } from './security/cookies';
import { AppError, fail } from './common/app-error';
import { s } from './common/helpers';
import { requestContextStorage } from './common/request-context';

@Controller('api')
export class RpcController {
  constructor(
    private readonly auth: AuthService,
    private readonly storage: StorageService,
    private readonly tickets: TicketsService,
    private readonly portal: PortalService,
    private readonly pic: PicService,
    private readonly master: MasterService,
    private readonly kpi: KpiService,
    private readonly logbook: LogbookService,
    private readonly evalSvc: EvalService,
    private readonly invCore: InventoryCoreService,
    private readonly invNet: InventoryNetworkService,
    private readonly inv: InventoryService,
    private readonly kb: KbService,
    private readonly ops: OpsService,
    private readonly audit: AuditService,
    private readonly telegram: TelegramService,
    private readonly fullBackup: FullBackupService,
    private readonly signatures: SignatureService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('health')
  async health(): Promise<Record<string, unknown>> {
    const started = Date.now();
    let dbOk = false;
    let dbLatencyMs = -1;
    let dbError = '';
    try {
      await this.prisma.dbVal('SELECT 1');
      dbOk = true;
      dbLatencyMs = Date.now() - started;
    } catch (err) {
      dbError = (err as Error).message;
    }

    const uploadDir = this.fullBackup.getUploadDir();
    let diskFreeMB: number | null = null;
    try {
      if (typeof fs.statfsSync === 'function' && fs.existsSync(uploadDir)) {
        const st = fs.statfsSync(uploadDir);
        diskFreeMB = Math.round((Number(st.bavail) * Number(st.bsize)) / (1024 * 1024));
      }
    } catch {
      diskFreeMB = null;
    }

    let lastBackup: { at: string; status: string; ageHours: number | null } | null = null;
    try {
      const runs = await this.fullBackup.listRuns();
      const latest = runs.runs?.[0];
      if (latest) {
        const ms = Date.parse(String(latest.createdAt).replace(' ', 'T') + ':00+08:00');
        lastBackup = {
          at: latest.createdAt,
          status: latest.status,
          ageHours: Number.isFinite(ms) ? Math.round(((Date.now() - ms) / 3_600_000) * 10) / 10 : null,
        };
      }
    } catch {
      lastBackup = null;
    }

    let telegramStatus = { enabled: false, configured: false };
    try {
      const tg = await this.telegram.getConfig(true);
      telegramStatus = { enabled: tg.enabled, configured: tg.hasToken && Boolean(tg.chatId) };
    } catch {
      // ignore
    }

    return {
      ok: dbOk,
      service: 'simita-api',
      version: '2.0.0',
      uptimeSec: Math.round(process.uptime()),
      db: { ok: dbOk, latencyMs: dbLatencyMs, ...(dbError ? { error: dbError } : {}) },
      storage: { uploadDirExists: fs.existsSync(uploadDir), diskFreeMB },
      backup: lastBackup,
      telegram: telegramStatus,
    };
  }

  @Get('openapi.json')
  openApiJson(): Record<string, unknown> {
    return buildOpenApiSpec();
  }

  @Get('docs')
  docsHtml(@Res() res: Response): void {
    res.type('text/html').send(buildSwaggerHtml());
  }

  /** Download a full backup archive (.json.gz or .tar.gz) — Admin only */
  @Get('backup/download/:filename')
  async downloadFullBackup(
    @Param('filename') filename: string,
    @Headers('x-auth-token') rawHeaderToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const token = extractAuthToken(rawHeaderToken, authHeader, cookieHeader);
    await this.auth.requireAdmin(token);
    const fullPath = this.fullBackup.resolveDownloadPath(filename);
    res.download(fullPath);
  }

  /** Direct multipart upload for ticket evidence (multer + sharp) */
  @Post('tickets/evidence/upload')
  @UseInterceptors(FileInterceptor('file'))
  async uploadTicketEvidenceMultipart(
    @Headers('x-auth-token') rawHeaderToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { noTiket?: string; keterangan?: string },
  ): Promise<{ ok: true; data: unknown }> {
    const headerToken = extractAuthToken(rawHeaderToken, authHeader, cookieHeader);
    const me = await this.auth.aclRequire(headerToken, 'tickets.edit');
    if (!file || !file.buffer) fail('Berkas kosong.');
    const res = await this.tickets.uploadEvidenceBuffer(
      s(body?.noTiket),
      { name: file.originalname, mimeType: file.mimetype, bytes: file.buffer },
      s(body?.keterangan),
      me.nama,
    );
    return { ok: true, data: res };
  }

  @Post('rpc')
  async rpc(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-auth-token') rawHeaderToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Body() body: { fn?: string; args?: unknown[] },
  ): Promise<{ ok: true; data: unknown }> {
    const fn = s(body?.fn);
    if (!fn) fail('Permintaan API tidak valid.');
    const args = Array.isArray(body?.args) ? body.args : [];
    const headerToken = extractAuthToken(rawHeaderToken, authHeader, cookieHeader);

    const forwardedFor = s(req.headers['x-forwarded-for']).split(',')[0].trim();
    const clientIp = forwardedFor || req.socket?.remoteAddress || '127.0.0.1';

    return requestContextStorage.run({ clientIp, user: null }, async () => {
      const user = await this.auth.enforceRpcAcl(fn, args, headerToken);
      const effectiveToken = headerToken || s(args[0]);
      void user;

      const data = await this.dispatch(fn, args, headerToken, effectiveToken);
      if (fn === 'loginUser' && data && typeof data === 'object' && (data as any).ok && (data as any).token) {
        setSessionCookie(res, (data as any).token);
      }
      if (fn === 'logoutUser') {
        clearSessionCookie(res);
      }
      return { ok: true as const, data };
    });
  }

  private async dispatch(
    fn: string,
    args: unknown[],
    headerToken: string,
    token: string,
  ): Promise<unknown> {
    switch (fn) {
      // ==================== AUTH & PORTAL ====================
      case 'loginUser':
        return this.auth.loginUser(args[0], args[1], args[2]);
      case 'logoutUser':
        return this.auth.logoutUser(headerToken || args[0]);
      case 'totpStatus':
        return this.auth.totpGetStatus(token);
      case 'totpSetup':
        return this.auth.totpStartSetup(token);
      case 'totpEnable':
        return this.auth.totpConfirmEnable(token, args[0]);
      case 'totpDisable':
        return this.auth.totpDisableForUser(token, args[0]);
      case 'portalInit':
        return this.portal.portalInit();
      case 'portalPicForRoom':
        return this.portal.portalPicForRoom(args[0]);
      case 'portalAssetByQr':
        return this.portal.portalAssetByQr(args[0]);
      case 'portalSmartAssist':
        return this.portal.portalSmartAssist(args[0], args[1]);
      case 'portalCreate':
        return this.portal.portalCreate(args[0]);
      case 'portalTrack':
        return this.portal.portalTrack(args[0], args[1]);
      case 'portalReview':
        return this.portal.portalReview(args[0], args[1], args[2], args[3]);
      case 'picRoomLogin':
        return this.pic.picRoomLogin(args[0], args[1]);
      case 'picRoomLogout':
        return this.pic.picRoomLogout(args[0]);
      case 'picRoomCreateTicket':
        return this.pic.picRoomCreateTicket(args[0], args[1]);
      case 'picRoomInit':
        return this.pic.picRoomInit();

      // ==================== SESSION & USERS ====================
      case 'getBootstrap':
        return this.tickets.getBootstrap(token);
      case 'getLiveTickets':
        return this.tickets.getLiveTickets(token);
      case 'saveUser':
        return this.auth.saveUser(token, args[1]);
      case 'deleteUser':
        return this.auth.deleteUser(token, args[1]);
      case 'saveProfilePhoto':
        return this.auth.saveProfilePhoto(token, args[1]);
      case 'simGetThumbs': {
        await this.auth.getSessionUser(token);
        const t = await this.storage.simThumbs(Array.isArray(args[1]) ? args[1] : []);
        return { ok: true, thumbs: t, count: Object.keys(t).length };
      }

      // ==================== TICKETS ====================
      case 'saveTicket':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.saveTicket(args[0]);
      case 'quickStatus':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.quickStatus(args[0], args[1], args[2]);
      case 'deleteTicket':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.deleteTicket(args[0]);
      case 'getEvidence':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.getEvidence(args[0]);
      case 'uploadEvidence': {
        const me = await this.auth.getSessionUser(headerToken);
        return this.tickets.uploadEvidence(args[0], args[1], me.nama);
      }
      case 'updateEvidenceNote':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.updateEvidenceNote(args[0], args[1]);
      case 'deleteEvidence':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.deleteEvidence(args[0]);
      case 'getReportAttachments':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.getReportAttachments(args[0], Boolean(args[1]));
      case 'getPhotoData':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.getPhotoData(args[0]);
      case 'getPreview':
        await this.auth.getSessionUser(headerToken);
        return this.tickets.getPreview(args[0]);
      case 'ticketCopyToLogbook':
        return this.tickets.ticketCopyToLogbook(token, args[1], args[2]);
      case 'ticketGetLinkedAssets':
        return this.tickets.ticketGetLinkedAssets(token, args[1]);
      case 'ticketLinkAsset':
        return this.tickets.ticketLinkAsset(token, args[1], args[2], args[3]);
      case 'ticketUnlinkAsset':
        return this.tickets.ticketUnlinkAsset(token, args[1], args[2]);

      // ==================== KNOWLEDGE BASE / SOP ====================
      case 'kbPublicList':
        return this.kb.kbPublicList(args[0]);
      case 'kbMarkHelpful':
        return this.kb.kbMarkHelpful(args[0]);
      case 'kbList':
        return this.kb.kbList(token, args[1], args[2]);
      case 'kbSave':
        return this.kb.kbSave(token, args[1]);
      case 'kbDelete':
        return this.kb.kbDelete(token, args[1]);
      case 'kbPromoteFromTicket':
        return this.kb.kbPromoteFromTicket(token, args[1], args[2]);

      // ==================== OPS: SHIFT, SLA ESCALATION & EXECUTIVE ====================
      case 'opsGetSlaShiftData':
        return this.ops.getSlaAndShiftData(token, args[0], args[1]);
      case 'opsSaveSlaPolicy':
        return this.ops.saveSlaPolicy(token, args[0]);
      case 'opsSaveShift':
        return this.ops.saveShift(token, args[0]);
      case 'opsDeleteShift':
        return this.ops.deleteShift(token, args[0]);
      case 'opsRunSlaCheck': {
        const admin = await this.auth.requireAdmin(token);
        return this.ops.evaluateEscalations(admin.nama);
      }
      case 'opsGetExecutiveDashboard':
        return this.ops.getExecutiveDashboard(token, args[0]);

      // ==================== MASTER (ADMIN) ====================
      case 'masterGetData':
        return this.master.masterGetData(headerToken);
      case 'masterSaveRoom':
        return this.master.masterSaveRoom(headerToken, args[0]);
      case 'masterDeleteRoom':
        return this.master.masterDeleteRoom(headerToken, args[0]);
      case 'masterSaveRef':
        return this.master.masterSaveRef(headerToken, args[0], args[1]);
      case 'masterDeleteRef':
        return this.master.masterDeleteRef(headerToken, args[0], args[1]);
      case 'picGroupResetPassword':
        return this.pic.picGroupResetPassword(headerToken, args[0], args[1]);

      // ==================== TELEGRAM, AUDIT & FULL BACKUP (ADMIN) ====================
      case 'telegramGetConfig':
        await this.auth.requireAdmin(token);
        return this.telegram.getConfig(true);
      case 'telegramSaveConfig': {
        const admin = await this.auth.requireAdmin(token);
        const before = await this.telegram.getConfig(true);
        const after = await this.telegram.saveConfig((args[0] || {}) as Record<string, any>);
        await this.audit.log({
          actor: admin,
          action: 'update_telegram_settings',
          module: 'security',
          entityType: 'app_config',
          entityId: 'TELEGRAM',
          before: { ...before, botToken: before.hasToken ? '***' : '' },
          after: { ...after, botToken: after.hasToken ? '***' : '' },
        });
        return after;
      }
      case 'telegramTestSend': {
        await this.auth.requireAdmin(token);
        const cfg = (args[0] || {}) as Record<string, any>;
        const targetChat = s(cfg.chatId) || (await this.telegram.getConfig(false)).chatId;
        return this.telegram.sendMessage(
          targetChat,
          '✅ <b>Uji Kirim Notifikasi SIMITA RSUD Undata</b>\nKoneksi bot Telegram berhasil dan siap mengirim notifikasi otomatis!',
          s(cfg.botToken),
        );
      }
      case 'auditListGlobal': {
        await this.auth.requireAdmin(token);
        const f = (args[0] || {}) as Record<string, any>;
        return this.audit.list({
          module: s(f.module),
          action: s(f.action),
          query: s(f.query),
          limit: Number(f.limit || 200),
        });
      }
      case 'fullBackupList':
        await this.auth.requireAdmin(token);
        return this.fullBackup.listRuns();
      case 'fullBackupRun': {
        const admin = await this.auth.requireAdmin(token);
        const res = await this.fullBackup.runFullBackup(admin.nama);
        await this.audit.log({
          actor: admin,
          action: 'manual_full_backup',
          module: 'backup',
          entityType: 'full_backup',
          entityId: res.id,
          before: null,
          after: { dbFilename: res.dbFilename, uploadsFilename: res.uploadsFilename, rowCount: res.rowCount, uploadFileCount: res.uploadFileCount, totalSizeKb: res.totalSizeKb },
        });
        return res;
      }
      case 'fullBackupVerify':
        await this.auth.requireAdmin(token);
        return this.fullBackup.verifyArchive(s(args[0]));
      case 'sigList':
        await this.auth.getSessionUser(token);
        return this.signatures.list(s(args[0]), s(args[1]));
      case 'sigSave': {
        const me = await this.auth.getSessionUser(token);
        const d = (args[0] || {}) as Record<string, any>;
        const res = await this.signatures.save({
          entityType: s(d.entityType),
          entityId: s(d.entityId),
          signerName: s(d.signerName),
          signerRole: s(d.signerRole),
          signatureDataUrl: String(d.signatureDataUrl ?? ''),
          signedBy: me.nama,
        });
        await this.audit.log({
          actor: me,
          action: 'digital_signature',
          module: 'inventory',
          entityType: s(d.entityType),
          entityId: s(d.entityId),
          before: null,
          after: { signerName: res.signerName, signerRole: res.signerRole, signatureId: res.id },
        });
        return res;
      }

      // ==================== PIC / WORKSPACE IT ====================
      case 'picGetData':
        return this.pic.picGetData(headerToken);
      case 'picWorkspaceSummary':
        return this.pic.picWorkspaceSummary(headerToken);
      case 'picGroupSave':
        return this.pic.picGroupSave(headerToken, args[0]);
      case 'picGroupDelete':
        return this.pic.picGroupDelete(headerToken, args[0]);
      case 'picGroupData':
        return this.pic.picGroupData(headerToken, args[0], args[1]);
      case 'picRoomSave':
        return this.pic.picRoomSave(headerToken, args[0], args[1], args[2]);
      case 'picRoomDelete':
        return this.pic.picRoomDelete(headerToken, args[0], args[1], args[2]);
      case 'picAccountSave':
        return this.pic.picAccountSave(headerToken, args[0], args[1], args[2]);
      case 'picAccountDelete':
        return this.pic.picAccountDelete(headerToken, args[0], args[1], args[2]);
      case 'picSimgosAccountSave':
        return this.pic.picSimgosAccountSave(headerToken, args[0], args[1], args[2]);
      case 'picSimgosAccountDelete':
        return this.pic.picSimgosAccountDelete(headerToken, args[0], args[1], args[2]);
      case 'picSimgosAccountSecret':
        return this.pic.picSimgosAccountSecret(headerToken, args[0], args[1], args[2]);
      case 'picRemoteSave':
        return this.pic.picRemoteSave(headerToken, args[0], args[1], args[2]);
      case 'picRemoteDelete':
        return this.pic.picRemoteDelete(headerToken, args[0], args[1], args[2]);
      case 'picWorkspaceLogbookSave':
        return this.pic.picWorkspaceLogbookSave(headerToken, args[0], args[1], args[2]);
      case 'picWorkspaceLogbookDelete':
        return this.pic.picWorkspaceLogbookDelete(headerToken, args[0], args[1], args[2]);
      case 'picSaveTicket':
        return this.pic.picSaveTicket(headerToken, args[0], args[1], args[2]);

      // ==================== KPI ====================
      case 'kpiGetData':
        return this.kpi.kpiGetData(token);
      case 'kpiGetDashboard':
        return this.kpi.kpiGetDashboard(token, args[1]);
      case 'kpiGetTicketMetrics':
        return this.kpi.kpiGetTicketMetrics(token, args[1], args[2]);
      case 'kpiSavePeriod':
        return this.kpi.kpiSavePeriod(token, args[1]);
      case 'kpiSetPeriodStatus':
        return this.kpi.kpiSetPeriodStatus(token, args[1], args[2]);
      case 'kpiDeletePeriod':
        return this.kpi.kpiDeletePeriod(token, args[1]);
      case 'kpiSaveIndicator':
        return this.kpi.kpiSaveIndicator(token, args[1]);
      case 'kpiRecalcAll':
        return this.kpi.kpiRecalcAll(token);
      case 'kpiSaveTarget':
        return this.kpi.kpiSaveTarget(token, args[1]);
      case 'kpiDeleteTarget':
        return this.kpi.kpiDeleteTarget(token, args[1]);
      case 'kpiSaveRealization':
        return this.kpi.kpiSaveRealization(token, args[1]);
      case 'kpiSubmitRealization':
        return this.kpi.kpiSubmitRealization(token, args[1]);
      case 'kpiReviewRealization':
        return this.kpi.kpiReviewRealization(token, args[1], args[2], args[3]);
      case 'kpiDeleteRealization':
        return this.kpi.kpiDeleteRealization(token, args[1]);

      // ==================== LOGBOOK ====================
      case 'tlGetData':
        return this.logbook.tlGetData(token, args[1], args[2]);
      case 'tlSaveItem':
        return this.logbook.tlSaveItem(token, args[1]);
      case 'tlSetItemStatus':
        return this.logbook.tlSetItemStatus(token, args[1], args[2]);
      case 'tlDeleteItem':
        return this.logbook.tlDeleteItem(token, args[1]);
      case 'tlSaveDay':
        return this.logbook.tlSaveDay(token, args[1]);
      case 'tlCarryPreview':
        return this.logbook.tlCarryPreview(token, args[1], args[2]);
      case 'tlCarryOver':
        return this.logbook.tlCarryOver(token, args[1], args[2]);
      case 'tlUploadFiles':
        return this.logbook.tlUploadFiles(token, args[1], args[2], args[3]);
      case 'tlDeleteFile':
        return this.logbook.tlDeleteFile(token, args[1]);

      // ==================== EVALUASI MODUL ====================
      case 'evGetData':
        return this.evalSvc.evGetData(token);
      case 'evSaveModule':
        return this.evalSvc.evSaveModule(token, args[1]);
      case 'evDeleteModule':
        return this.evalSvc.evDeleteModule(token, args[1]);
      case 'evSaveFeature':
        return this.evalSvc.evSaveFeature(token, args[1]);
      case 'evDeleteFeature':
        return this.evalSvc.evDeleteFeature(token, args[1]);
      case 'evSaveUserMap':
        return this.evalSvc.evSaveUserMap(token, args[1]);
      case 'evDeleteUserMap':
        return this.evalSvc.evDeleteUserMap(token, args[1]);
      case 'evImportUsers':
        return this.evalSvc.evImportUsers(token);
      case 'evSaveChecklist':
        return this.evalSvc.evSaveChecklist(token, args[1]);
      case 'evSaveAssessment':
        return this.evalSvc.evSaveAssessment(token, args[1]);
      case 'evDeleteAssessment':
        return this.evalSvc.evDeleteAssessment(token, args[1]);
      case 'evUploadFiles':
        return this.evalSvc.evUploadFiles(token, args[1], args[2], args[3], args[4]);
      case 'evDeleteFile':
        return this.evalSvc.evDeleteFile(token, args[1]);

      // ==================== INVENTARIS (15 TAB) ====================
      case 'inventoryGetData':
        return this.inv.getData(token, args[1], s(args[2]) || 'summary');
      case 'inventorySearch':
        return this.inv.search(token, args[1]);
      case 'inventoryGetMasterData':
        return this.invCore.getMasterData(token, Boolean(args[1]));
      case 'inventorySaveMasterData':
        return this.invCore.saveMasterData(token, args[1]);
      case 'inventoryDeleteMasterData':
        return this.invCore.deleteMasterData(token, args[1]);
      case 'inventoryGetStockData':
        return this.invCore.getStockData(token);
      case 'inventorySaveStockItem':
        return this.invCore.saveStockItem(token, args[1]);
      case 'inventoryReceiveStock':
        return this.invCore.stockMove(token, args[1], 'receipt');
      case 'inventoryIssueStock':
        return this.invCore.stockMove(token, args[1], 'issue');
      case 'inventoryGetStockCard':
        return this.invCore.getStockCard(token, args[1]);
      case 'inventoryGetMaintenanceData':
        return this.invCore.getMaintenanceData(token);
      case 'inventorySaveMaintenanceSchedule':
        return this.invCore.saveMaintenanceSchedule(token, args[1]);
      case 'inventoryCompleteMaintenance':
        return this.invCore.completeMaintenance(token, args[1]);
      case 'inventoryCreateExternalService':
        return this.invCore.createExternalService(token, args[1]);
      case 'inventoryReturnExternalService':
        return this.invCore.returnExternalService(token, args[1]);
      case 'inventoryGetNetworkData':
        return this.invNet.getNetworkData(token);
      case 'inventorySaveNetworkPoint':
        return this.invNet.saveNetworkPoint(token, args[1]);
      case 'inventorySaveIpAllocation':
        return this.invNet.saveIpAllocation(token, args[1]);
      case 'inventorySaveNetworkIncident':
        return this.invNet.saveNetworkIncident(token, args[1]);
      case 'inventorySaveNetworkRequest':
        return this.invNet.saveNetworkRequest(token, args[1]);
      case 'inventoryUploadNetworkFiles':
        return this.invNet.uploadNetworkFiles(token, args[1], args[2], args[3], args[4], args[5]);
      case 'inventoryDeleteNetworkFile':
        return this.invNet.deleteNetworkFile(token, args[1]);
      case 'inventoryGetProcurementData':
        return this.invNet.getProcurementData(token);
      case 'inventorySaveProcurementRequest':
        return this.invNet.saveProcurementRequest(token, args[1]);
      case 'inventoryTransitionProcurementRequest':
        return this.invNet.transitionProcurementRequest(token, args[1], args[2], args[3]);
      case 'inventoryGetDisposalData':
        return this.invNet.getDisposalData(token);
      case 'inventorySaveDisposalRequest':
        return this.invNet.saveDisposalRequest(token, args[1]);
      case 'inventoryReviewDisposalRequest':
        return this.invNet.reviewDisposalRequest(token, args[1], args[2], args[3]);
      case 'inventoryUploadDisposalFiles':
        return this.invNet.uploadDisposalFiles(token, args[1], args[2], args[3]);
      case 'inventoryGetDashboard':
        return this.inv.getDashboard(token);
      case 'inventoryGetReports':
        return this.inv.getReports(token, args[1]);
      case 'inventoryGetReporterData':
        return this.invCore.getReporterData(token, args[1]);
      case 'inventorySubmitReporterTicket':
        return this.invCore.submitReporterTicket(token, args[1]);
      case 'inventoryCreateYear':
        return this.inv.createYear(token, args[1], args[2]);
      case 'inventoryPreviewSyncYearToAssets':
        return this.inv.previewSyncYearToAssets(token, args[1], args[2]);
      case 'inventorySyncYearToAssets':
        return this.inv.syncYearToAssets(token, args[1], args[2]);
      case 'inventorySaveRecord':
        return this.inv.saveRecord(token, args[1]);
      case 'inventoryDeleteRecord':
        return this.inv.requestArchive(token, 'room', args[1], 'Permintaan arsip data ruangan');
      case 'inventoryListAssets':
        return this.inv.listAssets(token, Boolean(args[1]));
      case 'inventoryGetAsset':
        return this.inv.getAsset(token, args[1]);
      case 'inventorySaveAsset':
        return this.inv.saveAsset(token, args[1]);
      case 'inventoryImportAssets':
        return this.inv.importAssets(token, args[1]);
      case 'inventorySaveAssetHistory':
        return this.inv.saveAssetHistory(token, args[1]);
      case 'inventoryRequestVerification':
        return this.inv.requestVerification(token, args[1]);
      case 'inventoryConfirmVerification':
        return this.inv.confirmVerification(token, args[1], args[2], args[3]);
      case 'inventoryRequestArchive':
        return this.inv.requestArchive(token, s(args[1]), args[2], args[3]);
      case 'inventoryReviewArchive':
        return this.inv.reviewArchive(token, args[1], args[2], args[3]);
      case 'inventoryGetGovernance':
        return this.inv.getGovernance(token);
      case 'inventorySaveProposal':
        return this.inv.saveProposal(token, args[1]);
      case 'inventoryReviewProposal':
        return this.inv.reviewProposal(token, args[1], args[2], args[3]);
      case 'inventoryGetSoftware':
        return this.inv.getSoftware(token);
      case 'inventorySaveSoftware':
        return this.inv.saveSoftware(token, args[1]);
      case 'inventoryGetRoles':
        return this.inv.getRoles(token);
      case 'inventorySaveRoleAssignment':
        return this.inv.saveRoleAssignment(token, args[1]);
      case 'inventoryGetAudit':
        return this.inv.getAudit(token);
      case 'inventoryBackup':
        return this.inv.manualBackup(token);
      case 'inventoryCreateDamageTicket':
        return this.invCore.createDamageTicket(token, args[1], args[2]);

      default:
        throw new AppError(`Fungsi API "${fn}" tidak ditemukan.`, 404);
    }
  }
}
