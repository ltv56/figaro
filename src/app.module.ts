import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { FigaroController } from './api/figaro.controller.js';
import { ProblemDetailsFilter } from './api/problem-details.filter.js';
import { FIGARO_RUNTIME, ManagedFigaroRuntime } from './api/runtime.service.js';
import { HealthController } from './health.controller.js';

@Module({
  controllers: [HealthController, FigaroController],
  providers: [
    ManagedFigaroRuntime,
    {
      provide: FIGARO_RUNTIME,
      useValue: undefined,
    },
    {
      provide: APP_FILTER,
      useClass: ProblemDetailsFilter,
    },
  ],
})
export class AppModule {}
