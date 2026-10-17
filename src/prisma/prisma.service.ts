import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  async onModuleInit() {
    await this.$connect();
  }

  /** After `onModuleDestroy`, so jobs still finishing during worker shutdown can use the database. */
  async onApplicationShutdown() {
    await this.$disconnect();
  }
}
