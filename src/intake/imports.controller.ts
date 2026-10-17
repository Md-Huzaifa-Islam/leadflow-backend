import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { AppException } from '../common/app-exception';
import { CurrentUser, Roles } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES } from '../queues/queue-names';
import { QueueService } from '../queues/queue.service';
import { fieldMapSchema } from '../shared';
import { MAX_CSV_BYTES, parseCsv } from './csv';

@ApiTags('imports')
@Roles('ADMIN', 'MANAGER')
@Controller('imports')
export class ImportsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
  ) {}

  /** Step 1 in the UI: headers and a few rows so the user can map columns. */
  @Post('csv/preview')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_CSV_BYTES } }))
  preview(@UploadedFile() file?: Express.Multer.File) {
    if (!file) throw AppException.badRequest('Attach a CSV file in the "file" field');
    const { headers, rows } = parseCsv(file.buffer);
    return { headers, sample: rows.slice(0, 5), totalRows: rows.length };
  }

  /** Step 2: upload with a column → field mapping; the import runs as a background job. */
  @Post('csv')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_CSV_BYTES } }))
  async upload(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { mapping?: string; sourceKey?: string },
  ) {
    if (!file) throw AppException.badRequest('Attach a CSV file in the "file" field');
    const mapping = fieldMapSchema.safeParse(JSON.parse(body.mapping ?? '{}'));
    if (!mapping.success || !mapping.data.email) throw AppException.badRequest('Map at least the email column', { issues: mapping.error?.issues });
    const { rows } = parseCsv(file.buffer); // fail fast on malformed files
    const source = await this.prisma.intakeSource.findFirst({ where: { key: body.sourceKey ?? 'csv-import', type: 'CSV' } });
    if (!source) throw AppException.notFound('CSV intake source');

    const record = await this.prisma.csvImport.create({
      data: {
        sourceId: source.id,
        filename: file.originalname.slice(0, 200),
        content: new Uint8Array(file.buffer),
        mapping: mapping.data as Prisma.InputJsonValue,
        total: rows.length,
        createdById: user.id,
      },
    });
    await this.queues.add(QUEUES.IMPORT, 'csv', { importId: record.id }, { jobId: `import-${record.id}`, attempts: 2 });
    const { content: _content, ...rest } = record;
    return rest;
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.prisma.csvImport.findUniqueOrThrow({ where: { id }, omit: { content: true } });
  }

  @Get()
  list() {
    return this.prisma.csvImport.findMany({ orderBy: { createdAt: 'desc' }, take: 20, omit: { content: true } });
  }
}
