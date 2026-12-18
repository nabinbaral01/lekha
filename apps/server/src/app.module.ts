import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { PrismaService } from './prisma.service';
import { AuditService } from './audit/audit.service';
import { AuthService } from './auth/auth.service';
import { AuthGuard } from './auth/auth.guard';
import { AuthController } from './auth/auth.controller';
import { MasterController } from './master/master.controller';
import { RecycleController } from './master/recycle.controller';
import { VouchersService } from './vouchers/vouchers.service';
import { CorrectionService } from './vouchers/correction.service';
import { VouchersController } from './vouchers/vouchers.controller';
import { SalaryController } from './salary/salary.controller';
import { RenumberController } from './vouchers/renumber.controller';
import { ReportsService } from './reports/reports.service';
import { ReportsController } from './reports/reports.controller';
import { AllExceptionsFilter } from './common/exception.filter';

@Module({
  controllers: [AuthController, MasterController, RecycleController, VouchersController, RenumberController, ReportsController, SalaryController],
  providers: [
    PrismaService,
    AuditService,
    AuthService,
    VouchersService,
    CorrectionService,
    ReportsService,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
