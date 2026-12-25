import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { getJwtSecret } from './api/auth.js';
import { configureApp } from './api/configure-app.js';
import { AppModule } from './app.module.js';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

getJwtSecret();

const app = await NestFactory.create(AppModule, { rawBody: true });
configureApp(app);
app.enableShutdownHooks();
app.enableCors();
const port = Number(process.env['PORT'] ?? 3000);
await app.listen(port);
console.log(`Figaro listening on http://127.0.0.1:${port}`);
